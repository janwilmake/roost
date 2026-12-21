// The server with the browser adapter, end to end: headless, on a spare port, with a temporary ROOST_HOME, a fake sessions
// folder and a fake browser (test/fixtures). The one local session is a `sleep` process that a fake session file names.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const LOCAL = '11111111-2222-4333-8444-555555555555';
const BRIDGE = 'session_01Bridge';
const CHAT = 'chat_0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
const CHAT_URL = 'https://claude.ai/chat/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
const BRIDGE_URL = `https://claude.ai/code/${BRIDGE}`;
const TABS = [
  { browser: 'Google Chrome', windowId: '7', index: 1, url: CHAT_URL, title: 'Plan - Claude' },
  { browser: 'Safari', windowId: 8, index: 2, url: BRIDGE_URL, title: 'Roost - Claude' },
];

let dir;
let port;
let server;
let sleeper;
let browserFile;

const setBrowser = (fake) => writeFileSync(browserFile, JSON.stringify(fake));
const calls = () => (existsSync(`${browserFile}.calls`) ? readFileSync(`${browserFile}.calls`, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);

async function api(path, body) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

/** The snapshot once `ready` holds for it. The browser list is served from the last read while a new one loads. */
async function snapshotWhen(ready) {
  let last;
  for (let tries = 0; tries < 100; tries += 1) {
    last = (await api('/api/sessions?fresh')).body;
    if (ready(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`The snapshot never got there: ${JSON.stringify(last)}`);
}

const tile = (snapshot, id) => snapshot.sessions.find((session) => session.id === id);

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'roost-test-'));
  mkdirSync(join(dir, 'sessions'));
  browserFile = join(dir, 'browser.json');
  setBrowser({ tabs: TABS, failed: [] });
  sleeper = spawn('sleep', ['300'], { stdio: 'ignore' });
  const file = { pid: sleeper.pid, sessionId: LOCAL, cwd: dir, status: 'idle', statusUpdatedAt: Date.now(), kind: 'interactive', entrypoint: 'cli', bridgeSessionId: BRIDGE };
  writeFileSync(join(dir, 'sessions', `${sleeper.pid}.json`), JSON.stringify(file));

  port = await new Promise((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address();
      probe.close(() => resolve(free));
    });
  });
  server = spawn(process.execPath, ['--import', new URL('./fixtures/fake-browser.js', import.meta.url).href, new URL('../src/server.js', import.meta.url).pathname], {
    env: {
      ...process.env,
      ROOST_HOME: join(dir, 'home'),
      ROOST_SESSIONS_DIR: join(dir, 'sessions'),
      ROOST_HISTORY_FILE: join(dir, 'history.jsonl'),
      ROOST_PORT: String(port),
      ROOST_HEADLESS: '1',
      ROOST_BROWSER: '1',
      ROOST_CLOUD: 'http://127.0.0.1:9',
      ROOST_TEST_BROWSER: browserFile,
    },
    stdio: 'ignore',
  });
  for (let tries = 0; tries < 100; tries += 1) {
    if (await api('/api/health').then(({ status }) => status === 200, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail('The server did not start.');
});

after(async () => {
  sleeper?.kill();
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill();
    await exited;
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('a chat tab is a tile without a session file; a Remote Control tab is a place of its local session', async () => {
  const snapshot = await snapshotWhen((body) => tile(body, CHAT));
  const chat = tile(snapshot, CHAT);
  assert.deepEqual(
    { via: chat.via, pid: chat.pid, cwd: chat.cwd, folder: chat.folder, status: chat.status, title: chat.title, parked: chat.parked, openable: chat.openable, alsoOpenIn: chat.alsoOpenIn },
    { via: 'browser', pid: null, cwd: null, folder: '', status: 'quiet', title: 'Plan', parked: false, openable: true, alsoOpenIn: [] },
  );
  assert.match(chat.photo, /^data:image\/png;base64,/);

  const local = tile(snapshot, LOCAL);
  assert.equal(local.via, 'screen');
  assert.deepEqual(local.alsoOpenIn, ['browser']);
  assert.equal(tile(snapshot, BRIDGE), undefined);

  assert.equal(snapshot.terminalFailed, false);
  assert.deepEqual(snapshot.adapters, [{ name: 'screen', failed: false, reason: null }, { name: 'browser', failed: false, reason: null }]);
  assert.deepEqual(snapshot.starts.map(({ via, id }) => [via, id]), [['browser', 'chat'], ['browser', 'code']]);
});

test('a browser tile opens its tab, takes a snooze and a wip mark, and is not quit or parked', async () => {
  assert.equal((await api(`/api/sessions/${CHAT}/open`, {})).status, 200);
  assert.equal((await api(`/api/sessions/${LOCAL}/open`, { via: 'browser' })).status, 200);
  assert.deepEqual(calls().slice(-2), [
    ['focusTab', { browser: 'Google Chrome', url: CHAT_URL }],
    ['focusTab', { browser: 'Safari', url: BRIDGE_URL }],
  ]);

  assert.equal((await api(`/api/sessions/${CHAT}/quit`, {})).status, 409);
  assert.equal((await api(`/api/sessions/${CHAT}`, { snoozeUntil: Date.now() + 3600_000 })).status, 200);
  assert.equal((await api(`/api/sessions/${CHAT}`, { wip: 'waiting on a reply' })).status, 200);
  const snapshot = await snapshotWhen((body) => tile(body, CHAT)?.status === 'snoozed');
  assert.deepEqual([tile(snapshot, CHAT).parked, tile(snapshot, CHAT).wip], [false, 'waiting on a reply']);

  assert.equal((await api('/api/start', { via: 'browser', id: 'chat' })).status, 200);
  assert.equal((await api('/api/start', { via: 'browser', id: 'nope' })).status, 404);
  assert.deepEqual(calls().at(-1), ['openUrl', 'https://claude.ai/new']);
});

test('a browser Roost may not read says why, without the Terminal banner and without hiding other sessions', async () => {
  setBrowser({ tabs: [], failed: [{ browser: 'Google Chrome', error: 'Not authorized to send Apple events to Google Chrome. (-1743)' }] });
  let snapshot = await snapshotWhen((body) => body.adapters.find(({ name }) => name === 'browser').failed);
  assert.equal(snapshot.terminalFailed, false);
  assert.match(snapshot.adapters.find(({ name }) => name === 'browser').reason, /Google Chrome.*Automation/);
  assert.ok(tile(snapshot, LOCAL));

  setBrowser({ throws: true });
  snapshot = await snapshotWhen((body) => /cannot read/.test(body.adapters.find(({ name }) => name === 'browser').reason));
  assert.equal(snapshot.terminalFailed, false);
  assert.ok(tile(snapshot, LOCAL));
});

test('a closed tab drops its tile; a parked session keeps its Remote Control tab out of the strip', async () => {
  setBrowser({ tabs: TABS, failed: [] });
  await snapshotWhen((body) => tile(body, CHAT) && !body.adapters.find(({ name }) => name === 'browser').failed);

  setBrowser({ tabs: TABS.slice(1), failed: [] });
  let snapshot = await snapshotWhen((body) => !tile(body, CHAT));
  assert.equal(tile(snapshot, LOCAL).parked, false);

  // The local session ends: its tile stays, parked, and its Remote Control tab is still no tile.
  sleeper.kill();
  snapshot = await snapshotWhen((body) => tile(body, LOCAL)?.parked);
  assert.equal(tile(snapshot, BRIDGE), undefined);
  assert.equal(tile(snapshot, CHAT), undefined);
});
