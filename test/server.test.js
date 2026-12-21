// The server with the browser adapter, end to end: headless, on a spare port, with a temporary ROOST_HOME, a fake sessions
// folder, a fake browser (test/fixtures) and a fake roostmac.com with one strip circle. The local sessions are `sleep`
// processes that fake session files name: one plain, one in a detached `screen`, one a background job. Each has Remote
// Control on, so each has a claude.ai/code tab.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { newKey } from '../src/seal.js';

const LOCAL = '11111111-2222-4333-8444-555555555555';
const SCREENED = '22222222-2222-4333-8444-555555555555';
const JOB = '33333333-2222-4333-8444-555555555555';
const CHAT = 'chat_0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
const CHAT_URL = 'https://claude.ai/chat/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
const bridgeOf = { [LOCAL]: 'session_01Local', [SCREENED]: 'session_01Screen', [JOB]: 'session_01Job' };
const codeTab = (id, title) => ({ browser: 'Safari', windowId: 8, index: 2, url: `https://claude.ai/code/${bridgeOf[id]}`, title: `${title} - Claude` });
const TABS = [{ browser: 'Google Chrome', windowId: '7', index: 1, url: CHAT_URL, title: 'Plan - Claude' }, codeTab(LOCAL, 'Local'), codeTab(SCREENED, 'Screen'), codeTab(JOB, 'Job')];
const SCREEN_NAME = `roost-test-${process.pid}`;
const SCREEN_SECONDS = String(3000 + (process.pid % 1000));

let dir;
let port;
let server;
let cloud;
let sleeper;
let job;
let browserFile;
// The URL of every PUT to the fake roostmac.com.
const puts = [];

const setBrowser = (fake) => writeFileSync(browserFile, JSON.stringify(fake));
const calls = () => (existsSync(`${browserFile}.calls`) ? readFileSync(`${browserFile}.calls`, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const freePort = () =>
  new Promise((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address();
      probe.close(() => resolve(free));
    });
  });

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
    await wait(100);
  }
  assert.fail(`The snapshot never got there: ${JSON.stringify(last)}`);
}

const tile = (snapshot, id) => snapshot.sessions.find((session) => session.id === id);
const browserState = (snapshot) => snapshot.adapters.find(({ name }) => name === 'browser');
const sessionFile = (pid, sessionId, extra = {}) =>
  writeFileSync(join(dir, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId, cwd: dir, status: 'idle', statusUpdatedAt: Date.now(), kind: 'interactive', entrypoint: 'cli', bridgeSessionId: bridgeOf[sessionId], ...extra }));

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'roost-test-'));
  mkdirSync(join(dir, 'sessions'));
  mkdirSync(join(dir, 'home'));
  browserFile = join(dir, 'browser.json');
  setBrowser({ tabs: TABS, failed: [] });

  sleeper = spawn('sleep', ['300'], { stdio: 'ignore' });
  sessionFile(sleeper.pid, LOCAL);
  job = spawn('sleep', ['301'], { stdio: 'ignore' });
  sessionFile(job.pid, JOB, { kind: 'bg', jobId: 'job1' });
  execFileSync('/usr/bin/screen', ['-dmS', SCREEN_NAME, '/bin/sleep', SCREEN_SECONDS]);
  let screened;
  for (let tries = 0; !screened && tries < 50; tries += 1) {
    await wait(100);
    // The sleep itself, not the screen or the login that runs it.
    const row = execFileSync('/bin/ps', ['-axo', 'pid=,command=']).toString().split('\n').find((line) => new RegExp(`^\\s*\\d+ (?:/bin/)?sleep ${SCREEN_SECONDS}$`).test(line));
    screened = row && Number(row.trim().split(/\s+/)[0]);
  }
  sessionFile(screened, SCREENED);

  // roostmac.com with one strip circle, which shows every session of the strip.
  const cloudPort = await freePort();
  cloud = createHttpServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    if (req.method === 'PUT') puts.push(req.url);
    const circle = { id: 'c1', name: 'strip', role: 'admin', permission: 'watch', members: [{ id: 'u1', name: 'Me' }], items: [], handoffs: [], snapshots: [], cursor: 1 };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url.startsWith('/api/cloud/sync') ? { circles: [circle], suggestions: [], user: { id: 'u1', name: 'Me' } } : { ok: true }));
  }).listen(cloudPort, '127.0.0.1');
  writeFileSync(join(dir, 'home', 'cloud.json'), JSON.stringify({ user: { id: 'u1', name: 'Me' }, token: 't', circles: { c1: { key: newKey(), name: 'strip', strip: true, transcripts: false } } }));

  port = await freePort();
  server = spawn(process.execPath, ['--import', new URL('./fixtures/fake-browser.js', import.meta.url).href, new URL('../src/server.js', import.meta.url).pathname], {
    env: {
      ...process.env,
      ROOST_HOME: join(dir, 'home'),
      ROOST_SESSIONS_DIR: join(dir, 'sessions'),
      ROOST_HISTORY_FILE: join(dir, 'history.jsonl'),
      ROOST_PORT: String(port),
      ROOST_HEADLESS: '1',
      // The user's setting decides, as in the app.
      ROOST_BROWSER: '',
      ROOST_CLOUD: `http://127.0.0.1:${cloudPort}`,
      ROOST_TEST_BROWSER: browserFile,
    },
    stdio: 'ignore',
  });
  for (let tries = 0; tries < 100; tries += 1) {
    if (await api('/api/health').then(({ status }) => status === 200, () => false)) return;
    await wait(100);
  }
  assert.fail('The server did not start.');
});

after(async () => {
  sleeper?.kill();
  job?.kill();
  try {
    execFileSync('/usr/bin/screen', ['-S', SCREEN_NAME, '-X', 'quit'], { stdio: 'ignore' });
  } catch {
    // The quit test already ended it.
  }
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill();
    await exited;
  }
  cloud?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('the browser is off until the user turns it on, and then reads no tab before', async () => {
  let snapshot = (await api('/api/sessions')).body;
  assert.equal(snapshot.browser, false);
  assert.deepEqual(snapshot.adapters.map(({ name }) => name), ['screen']);
  assert.deepEqual(snapshot.starts, []);
  assert.equal(tile(snapshot, CHAT), undefined);
  assert.ok(tile(snapshot, LOCAL));
  assert.deepEqual(calls(), []);

  assert.equal((await api('/api/browser', { on: 'yes' })).status, 400);
  assert.equal((await api('/api/browser', { on: true })).status, 200);
  snapshot = await snapshotWhen((body) => tile(body, CHAT));
  assert.equal(snapshot.browser, true);
});

test('a chat tab is a tile without a session file; a Remote Control tab is a place of its local session', async () => {
  const snapshot = await snapshotWhen((body) => tile(body, CHAT) && tile(body, LOCAL)?.alsoOpenIn.length);
  const chat = tile(snapshot, CHAT);
  assert.deepEqual(
    { via: chat.via, pid: chat.pid, cwd: chat.cwd, folder: chat.folder, status: chat.status, title: chat.title, parked: chat.parked, openable: chat.openable, alsoOpenIn: chat.alsoOpenIn, photo: chat.photo, icon: chat.icon },
    { via: 'browser', pid: null, cwd: null, folder: '', status: 'quiet', title: 'Plan', parked: false, openable: true, alsoOpenIn: [], photo: null, icon: 'claude' },
  );
  const icon = await fetch(`http://127.0.0.1:${port}/api/icons/claude`);
  assert.equal(icon.headers.get('content-type'), 'image/png');
  assert.deepEqual([...new Uint8Array(await icon.arrayBuffer()).slice(1, 4)], [...Buffer.from('PNG')]);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/icons/nope`)).status, 404);

  for (const id of [LOCAL, SCREENED, JOB]) {
    assert.deepEqual(tile(snapshot, id).alsoOpenIn, ['browser'], id);
    assert.equal(tile(snapshot, bridgeOf[id]), undefined, id);
  }
  assert.equal(snapshot.terminalFailed, false);
  assert.deepEqual(snapshot.adapters, [{ name: 'screen', failed: false, reason: null }, { name: 'browser', failed: false, reason: null }]);
  assert.deepEqual(snapshot.starts.map(({ via, id }) => [via, id]), [['browser', 'chat'], ['browser', 'code']]);
});

test('a browser tile opens its tab, takes a snooze and a wip mark, and is not quit or parked', async () => {
  assert.equal((await api(`/api/sessions/${CHAT}/open`, {})).status, 200);
  assert.equal((await api(`/api/sessions/${LOCAL}/open`, { via: 'browser' })).status, 200);
  assert.deepEqual(calls().filter(([name]) => name !== 'listTabs').slice(-2), [
    ['focusTab', { browser: 'Google Chrome', url: CHAT_URL }],
    ['focusTab', { browser: 'Safari', url: 'https://claude.ai/code/session_01Local' }],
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

test('a browser tile never goes to a circle, not even a strip circle', async () => {
  // Wait until a cloud tick published the strip's own sessions.
  for (let tries = 0; !puts.some((url) => url.includes(LOCAL)) && tries < 100; tries += 1) await wait(100);
  assert.ok(puts.some((url) => url.includes(LOCAL)), 'the local session is published');
  assert.deepEqual(puts.filter((url) => url.includes('chat_') || url.includes('session_01')), []);
  assert.deepEqual(tile((await api('/api/sessions')).body, CHAT).share, []);
});

test('a browser Roost may not read says why, without the Terminal banner and without hiding other sessions', async () => {
  setBrowser({ tabs: [], failed: [{ browser: 'Google Chrome', error: 'Not authorized to send Apple events to Google Chrome. (-1743)' }] });
  let snapshot = await snapshotWhen((body) => browserState(body).failed);
  assert.equal(snapshot.terminalFailed, false);
  assert.match(browserState(snapshot).reason, /Google Chrome.*Automation/);
  assert.ok(tile(snapshot, LOCAL));

  setBrowser({ throws: true });
  snapshot = await snapshotWhen((body) => /cannot read/.test(browserState(body).reason));
  assert.equal(snapshot.terminalFailed, false);
  assert.ok(tile(snapshot, LOCAL));
});

test('a closed tab drops its tile, and a click on it then opens its URL', async () => {
  setBrowser({ tabs: TABS, failed: [] });
  await snapshotWhen((body) => tile(body, CHAT) && !browserState(body).failed);

  setBrowser({ tabs: TABS.slice(1), failed: [] });
  const snapshot = await snapshotWhen((body) => !tile(body, CHAT));
  assert.equal(tile(snapshot, LOCAL).parked, false);
  assert.equal((await api(`/api/sessions/${CHAT}/open`, {})).status, 200);
  assert.deepEqual(calls().at(-1), ['openUrl', CHAT_URL]);
});

test('a Remote Control tab never becomes a tile: not after a quit, the end of a job, or a parked session', async () => {
  assert.equal((await api(`/api/sessions/${SCREENED}/quit`, {})).status, 200);
  job.kill();
  sleeper.kill();
  const snapshot = await snapshotWhen((body) => !tile(body, SCREENED) && !tile(body, JOB) && tile(body, LOCAL)?.parked);
  for (const id of [LOCAL, SCREENED, JOB]) assert.equal(tile(snapshot, bridgeOf[id]), undefined, id);
  // The tabs are still listed.
  assert.equal(JSON.parse(readFileSync(browserFile, 'utf8')).tabs.length, 3);
});
