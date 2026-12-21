// The server with the browser adapter, end to end: headless, on a spare port, with a temporary ROOST_HOME, a fake sessions
// folder, a fake browser (test/fixtures) and a fake roostmac.com with one strip circle. The local sessions are `sleep`
// processes that fake session files name: one plain, one in a detached `screen`, one a background job. Each has Remote
// Control on, so each has a claude.ai/code tab. A fourth has Remote Control off. The strip circle holds your server
// ("Me's server", marked as yours) and a teammate who took your name, each with sessions of their own; a second circle
// holds only that teammate.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { newKey, seal, unseal } from '../src/seal.js';

const LOCAL = '11111111-2222-4333-8444-555555555555';
const SCREENED = '22222222-2222-4333-8444-555555555555';
const JOB = '33333333-2222-4333-8444-555555555555';
const PLAIN = '44444444-2222-4333-8444-555555555555';
// Sessions of others in the strip circle: on your server with Remote Control, on it without, with a bad id, a teammate's.
const REMOTE = 'aaaaaaaa-2222-4333-8444-555555555555';
const REMOTE_OFF = 'bbbbbbbb-2222-4333-8444-555555555555';
const REMOTE_BAD = 'cccccccc-2222-4333-8444-555555555555';
const MATE = 'dddddddd-2222-4333-8444-555555555555';
const REMOTE_URL = 'https://claude.ai/code/session_01Remote';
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
let plain;
let screened;
let browserFile;
let cloudPort;
const keys = { c1: newKey(), c2: newKey() };
// The URL of every PUT to the fake roostmac.com, and what each carried.
const puts = [];
const sent = [];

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
  plain = spawn('sleep', ['302'], { stdio: 'ignore' });
  sessionFile(plain.pid, PLAIN);
  job = spawn('sleep', ['301'], { stdio: 'ignore' });
  sessionFile(job.pid, JOB, { kind: 'bg', jobId: 'job1' });
  execFileSync('/usr/bin/screen', ['-dmS', SCREEN_NAME, '/bin/sleep', SCREEN_SECONDS]);
  for (let tries = 0; !screened && tries < 50; tries += 1) {
    await wait(100);
    // The sleep itself, not the screen or the login that runs it.
    const row = execFileSync('/bin/ps', ['-axo', 'pid=,command=']).toString().split('\n').find((line) => new RegExp(`^\\s*\\d+ (?:/bin/)?sleep ${SCREEN_SECONDS}$`).test(line));
    screened = row && Number(row.trim().split(/\s+/)[0]);
  }
  sessionFile(screened, SCREENED);

  // roostmac.com with a strip circle, which shows every session of the strip, and a circle that the folder rule picks.
  const remoteItem = async (id, owner, bridge) => ({ kind: 'session', id, owner, seq: 1, data: await seal(keys.c1, { v: 1, id, title: id.slice(0, 4), folder: 'work', status: 'idle', notes: null, waiting: 0, team: 0, live: true, bridge }) });
  const items = [await remoteItem(REMOTE, 'u2', 'session_01Remote'), await remoteItem(REMOTE_OFF, 'u2', null), await remoteItem(REMOTE_BAD, 'u2', 'session_01/../../evil'), await remoteItem(MATE, 'u3', 'session_01Mate')];
  const me = { id: 'u1', name: 'Me' };
  const server2 = { id: 'u2', name: "Me's server", bot: true };
  // A teammate who renamed themselves to your name: a name decides nothing.
  const mate = { id: 'u3', name: 'Me' };
  cloudPort = await freePort();
  cloud = createHttpServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.method === 'PUT') {
      puts.push(req.url);
      sent.push({ url: req.url, data: JSON.parse(body || '{}').data ?? null });
    }
    const circle = (id, members, rest = {}) => ({ id, name: id, role: 'admin', permission: 'takeover', members, items: [], handoffs: [], snapshots: [], cursor: 1, ...rest });
    const circles = [circle('c1', [me, server2, mate], { items }), circle('c2', [me, mate])];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url.startsWith('/api/cloud/sync') ? { circles, suggestions: [], user: me } : { ok: true }));
  }).listen(cloudPort, '127.0.0.1');
  writeFileSync(
    join(dir, 'home', 'cloud.json'),
    JSON.stringify({ user: me, token: 't', circles: { c1: { key: keys.c1, name: 'c1', strip: true, transcripts: false }, c2: { key: keys.c2, name: 'c2', transcripts: false } }, rules: [{ prefix: dir, circles: ['c2'] }], mine: ['u2'] }),
  );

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
      // No Claude Desktop or T3 Code here: test/desktop.test.js and test/t3.test.js have their own.
      ROOST_DESKTOP_DIR: join(dir, 'no-desktop'),
      ROOST_T3_DIR: join(dir, 'no-t3'),
      // No Codex here: test/codex.test.js has its own.
      ROOST_CODEX: '0',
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
  plain?.kill();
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
  // A claude.ai chat has no folder, so the + menu offers it as one item.
  assert.deepEqual(snapshot.starts, [
    { via: 'browser', id: 'chat', label: 'New chat', folder: false, app: null },
    { via: 'browser', id: 'code', label: 'New Claude Code on the web session', folder: false, app: null },
  ]);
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

  assert.equal((await api('/api/start', { via: 'browser', id: 'code' })).status, 200);
  assert.deepEqual(calls().at(-1), ['openUrl', 'https://claude.ai/code']);
  assert.equal((await api('/api/start', { via: 'browser', id: 'chat' })).status, 200);
  assert.equal((await api('/api/start', { via: 'browser', id: 'nope' })).status, 404);
  assert.equal((await api('/api/start', { via: 'nope', id: 'chat' })).status, 404);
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

/** What this Roost last sent for a session to a circle, opened with the circle's key. */
async function lastSent(circleId, id) {
  const last = sent.filter(({ url }) => url === `/api/cloud/circles/${circleId}/items/session/${id}`).at(-1);
  return last?.data ? unseal(keys[circleId], last.data) : null;
}

test('the Remote Control id goes only to a circle where you are on another machine too', async () => {
  for (let tries = 0; !((await lastSent('c1', LOCAL)) && (await lastSent('c2', LOCAL)) && (await lastSent('c1', PLAIN))) && tries < 100; tries += 1) await wait(100);
  assert.equal((await lastSent('c1', LOCAL)).bridge, 'session_01Local');
  assert.equal((await lastSent('c2', LOCAL)).bridge, null);
  assert.equal((await lastSent('c1', PLAIN)).bridge, null);
});

test('your session on another machine opens its Remote Control page; without Remote Control, or a teammate\'s, opens Watch', async () => {
  setBrowser({ tabs: [...TABS, { browser: 'Safari', windowId: 9, index: 1, url: REMOTE_URL, title: 'Remote - Claude' }], failed: [] });
  const snapshot = await snapshotWhen((body) => tile(body, REMOTE) && tile(body, CHAT));
  assert.deepEqual([tile(snapshot, REMOTE).rcUrl, tile(snapshot, REMOTE).rcOff], [REMOTE_URL, null]);
  assert.deepEqual([tile(snapshot, REMOTE_OFF).rcUrl, tile(snapshot, REMOTE_OFF).rcOff], [null, "Remote Control is off on Me's server."]);
  assert.deepEqual([tile(snapshot, REMOTE_BAD).rcUrl, tile(snapshot, REMOTE_BAD).rcOff], [null, "Remote Control is off on Me's server."]);
  assert.deepEqual([tile(snapshot, MATE).rcUrl, tile(snapshot, MATE).rcOff], [null, null]);
  // Only your server is yours; the teammate under your name is offered, not taken.
  assert.deepEqual([tile(snapshot, REMOTE).owner.mine, tile(snapshot, REMOTE).owner.maybeMine], [true, false]);
  assert.deepEqual([tile(snapshot, MATE).owner.mine, tile(snapshot, MATE).owner.maybeMine], [false, true]);
  const { bridges } = JSON.parse(readFileSync(join(dir, 'home', 'state.json'), 'utf8'));
  assert.equal(bridges.session_01Mate, undefined);
  assert.equal(bridges.session_01Remote.owner, REMOTE);
  // Its tab is a place of the remote tile, never a local tile.
  assert.equal(tile(snapshot, 'session_01Remote'), undefined);
  assert.equal(tile(snapshot, REMOTE).remote, true);

  assert.deepEqual((await api(`/api/sessions/${REMOTE}/open`, {})).body, { url: REMOTE_URL });
  assert.deepEqual(calls().at(-1), ['focusTab', { browser: 'Safari', url: REMOTE_URL }]);
  setBrowser({ tabs: TABS, failed: [] });
  assert.deepEqual((await api(`/api/sessions/${REMOTE}/open`, {})).body, { url: REMOTE_URL });
  assert.deepEqual(calls().at(-1), ['openUrl', REMOTE_URL]);

  const opened = calls().filter(([name]) => name !== 'listTabs').length;
  for (const id of [REMOTE_OFF, REMOTE_BAD, MATE]) {
    const { status, body } = await api(`/api/sessions/${id}/open`, {});
    assert.equal(status, 200, id);
    assert.ok(body.url.startsWith(`http://127.0.0.1:${cloudPort}/watch#`), id);
  }
  assert.equal(calls().filter(([name]) => name !== 'listTabs').length, opened);
  // A remote session never takes a note or a title from the cloud onto a local tile.
  assert.equal(tile(snapshot, LOCAL).notes, null);

  // Marked as you, by account, the teammate's machine opens in the browser; unmarked, it opens Watch again.
  assert.equal((await api('/api/cloud/settings', { mine: 'u3' })).status, 400);
  assert.equal((await api('/api/cloud/settings', { mine: ['u2', 'u3'] })).status, 200);
  assert.equal((await snapshotWhen((body) => tile(body, MATE)?.rcUrl)).cloud.mine.length, 2);
  assert.equal(tile((await api('/api/sessions')).body, MATE).rcUrl, 'https://claude.ai/code/session_01Mate');
  assert.equal((await api('/api/cloud/settings', { mine: ['u2'] })).status, 200);
  await snapshotWhen((body) => tile(body, MATE) && !tile(body, MATE).rcUrl);
});

test('Open in Browser without a tab opens the Remote Control page; a session without Remote Control has none', async () => {
  setBrowser({ tabs: TABS.filter(({ url }) => !url.endsWith('session_01Local')), failed: [] });
  const snapshot = await snapshotWhen((body) => tile(body, LOCAL)?.alsoOpenIn.length === 0);
  assert.deepEqual([tile(snapshot, LOCAL).rcUrl, tile(snapshot, LOCAL).rcCanStart], ['https://claude.ai/code/session_01Local', false]);
  assert.equal((await api(`/api/sessions/${LOCAL}/open`, { via: 'browser' })).status, 200);
  assert.deepEqual(calls().at(-1), ['openUrl', 'https://claude.ai/code/session_01Local']);

  // Without a Terminal tab or a screen, Roost has nowhere to type /remote-control.
  assert.deepEqual([tile(snapshot, PLAIN).rcUrl, tile(snapshot, PLAIN).rcCanStart], [null, false]);
  const opened = calls().filter(([name]) => name !== 'listTabs').length;
  assert.equal((await api(`/api/sessions/${PLAIN}/open`, { via: 'browser' })).status, 404);
  assert.equal(calls().filter(([name]) => name !== 'listTabs').length, opened);
});

test('Turn On Remote Control types /remote-control only into a waiting session without it', async () => {
  assert.match((await api(`/api/sessions/${LOCAL}/remote-control`, {})).body.error, /already on/);
  // Not in a screen or a Terminal tab: nothing to type into.
  assert.equal((await api(`/api/sessions/${PLAIN}/remote-control`, {})).status, 409);
  assert.equal((await api(`/api/sessions/${REMOTE}/remote-control`, {})).status, 409);

  sessionFile(screened, SCREENED, { bridgeSessionId: undefined, status: 'busy' });
  assert.match((await api(`/api/sessions/${SCREENED}/remote-control`, {})).body.error, /busy/);
  // A permission question: the text would answer it.
  sessionFile(screened, SCREENED, { bridgeSessionId: undefined, waitingFor: 'permission' });
  assert.match((await api(`/api/sessions/${SCREENED}/remote-control`, {})).body.error, /busy/);
  sessionFile(screened, SCREENED, { bridgeSessionId: undefined });
  assert.equal((await snapshotWhen((body) => tile(body, SCREENED)?.rcCanStart)).sessions.length > 0, true);
  assert.equal((await api(`/api/sessions/${SCREENED}/remote-control`, {})).status, 200);
  // Claude may be asking to confirm now: no second command until Remote Control shows or a minute passes.
  assert.match((await api(`/api/sessions/${SCREENED}/remote-control`, {})).body.error, /just asked/);
  assert.equal(tile((await api('/api/sessions?fresh')).body, SCREENED).rcCanStart, false);
  const copy = join(dir, 'screen.txt');
  for (let tries = 0; !(existsSync(copy) && readFileSync(copy, 'utf8').includes('/remote-control')) && tries < 50; tries += 1) {
    execFileSync('/usr/bin/screen', ['-S', SCREEN_NAME, '-p', '0', '-X', 'hardcopy', copy]);
    await wait(100);
  }
  assert.match(readFileSync(copy, 'utf8'), /\/remote-control/);
  sessionFile(screened, SCREENED);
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
