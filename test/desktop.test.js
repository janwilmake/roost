// The Claude Desktop adapter: its parts, then the server end to end, headless, on a spare port, with a temporary
// HOME and ROOST_HOME, a fake sessions folder, a fake Desktop folder, a fake `open` and browser (test/fixtures), and a
// fake roostmac.com with one strip circle and a teammate who may take over. Desktop's running Claude Codes are `sleep`
// processes that fake session files name. One Desktop session is in a git repo with a transcript, which a Terminal
// session there could be taken over from.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { mergeLists } from '../src/adapters/index.js';
import { screen } from '../src/adapters/screen.js';
import { continueUrl, createDesktop, desktopEntry, desktopStatus, newSessionUrl, parseSession, RECENT_MS } from '../src/adapters/desktop.js';
import { parseProcesses } from '../src/sessions.js';
import { newKey, seal, unseal } from '../src/seal.js';

const local = (digit) => `local_${digit.repeat(8)}-1111-4111-8111-111111111111`;
const cli = (digit) => `${digit.repeat(8)}-2222-4222-8222-222222222222`;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A Desktop session file as Desktop writes it, with the fields Roost reads and a few it does not. */
function desktopFile(digit, extra = {}) {
  const now = Date.now();
  return {
    recordKind: 'ccd',
    sessionId: local(digit),
    cliSessionId: cli(digit),
    cwd: '/tmp',
    title: `Session ${digit}`,
    isArchived: false,
    createdAt: now - 3600_000,
    lastActivityAt: now - 60_000,
    lastTurnEdgeAt: now - 60_000,
    lastFocusedAt: now - 120_000,
    completedTurns: 2,
    interruptedAwaitingPerson: null,
    model: 'claude-opus-5-5',
    ...extra,
  };
}

// --- parts ---

test('parseSession reads what Roost needs from a Desktop Code session file', () => {
  const file = desktopFile('a', { bridgeSessionIds: ['session_01Desk', 'session_01/../evil', 7], lastFocusedAt: 5, lastTurnEdgeAt: 3, lastActivityAt: 4, createdAt: 1 });
  assert.deepEqual(parseSession(file), {
    localId: local('a'),
    cliSessionId: cli('a'),
    cwd: '/tmp',
    title: 'Session a',
    archived: false,
    createdAt: 1,
    usedAt: 5,
    turnAt: 3,
    seenAt: 5,
    bridges: ['session_01Desk'],
  });
  assert.equal(parseSession({ ...file, sessionId: 'cse_01Chp4h8' }), null);
  assert.equal(parseSession({ ...file, sessionId: undefined }), null);
  assert.equal(parseSession(null), null);
  assert.deepEqual(
    (({ cliSessionId, cwd, bridges }) => ({ cliSessionId, cwd, bridges }))(parseSession({ ...file, cliSessionId: '../x', cwd: 'relative', bridgeSessionIds: 'session_01Desk' })),
    { cliSessionId: null, cwd: null, bridges: [] },
  );
  // A turn Desktop cut short when it quit ended then.
  assert.equal(parseSession({ ...file, interruptedAwaitingPerson: true, interruptedByQuitAt: 9 }).turnAt, 9);
});

test('only a local_<uuid> id makes a link to open; a new session takes its folder', () => {
  assert.equal(continueUrl(local('a')), `claude://code/continue?session=${local('a')}`);
  for (const bad of ['local_abc', `${local('a')}&q=rm`, `local_../${cli('a')}`, cli('a'), 'session_01Desk', 'cse_01Desk', local('A'), null, 7]) assert.equal(continueUrl(bad), null, String(bad));
  assert.equal(newSessionUrl(null), 'claude://code/new');
  assert.equal(newSessionUrl('/Users/me/my work&x'), 'claude://code/new?folder=%2FUsers%2Fme%2Fmy%20work%26x');
});

test('status: the running session file says; else idle since the last turn, also one Desktop cut short', () => {
  const session = parseSession(desktopFile('a', { lastTurnEdgeAt: 50 }));
  assert.deepEqual(desktopStatus(session, { status: 'busy', statusUpdatedAt: 99 }), { status: 'busy', statusUpdatedAt: 99, waitingFor: null });
  assert.deepEqual(desktopStatus(session, { status: 'waiting', statusUpdatedAt: 99, waitingFor: 'permission' }), { status: 'waiting', statusUpdatedAt: 99, waitingFor: 'permission' });
  assert.deepEqual(desktopStatus(session, null), { status: 'idle', statusUpdatedAt: 50, waitingFor: null });
});

test('a session in Desktop\'s scratch folder has no folder; one in a real folder keeps it', () => {
  const scratch = '/x/Claude/scratch-workspaces';
  const inScratch = desktopEntry(parseSession(desktopFile('a', { cwd: `${scratch}/org/scratch-1` })), null, scratch);
  const inProject = desktopEntry(parseSession(desktopFile('b', { cwd: '/Users/me/project' })), null, scratch);
  assert.equal(inScratch.file.cwd, null);
  assert.equal(inProject.file.cwd, '/Users/me/project');
  assert.deepEqual(
    { id: inProject.id, adapter: inProject.adapter, pid: inProject.file.pid, handle: inProject.handle, icon: inProject.icon, openable: inProject.openable, ownWindow: inProject.ownWindow, parkable: inProject.parkable, quittable: inProject.quittable },
    { id: cli('b'), adapter: 'desktop', pid: null, handle: { localId: local('b') }, icon: 'claude-desktop', openable: true, ownWindow: false, parkable: false, quittable: false },
  );
});

/** A fake Desktop folder with these session files, as <account>/<org>/local_<uuid>.json. */
function fakeDesktop(files) {
  const root = mkdtempSync(join(tmpdir(), 'roost-desktop-'));
  const dir = join(root, 'Claude', 'claude-code-sessions');
  mkdirSync(join(dir, 'account', 'org', 'waiting-input'), { recursive: true });
  writeFileSync(join(dir, 'account', 'org', 'scheduled-tasks.json'), '{"scheduledTasks":[]}');
  for (const file of files) writeFileSync(join(dir, 'account', 'org', `${file.sessionId}.json`), JSON.stringify(file));
  return { root, dir };
}

test('desktop list: running sessions, then the recent ones that are not archived; a running one is one tile, not a second Terminal one', async () => {
  const now = Date.now();
  const { root, dir } = fakeDesktop([
    desktopFile('a'),
    desktopFile('b', { lastActivityAt: now - RECENT_MS - 1000, lastTurnEdgeAt: now - RECENT_MS - 1000, lastFocusedAt: null, createdAt: now - RECENT_MS - 2000 }),
    desktopFile('c', { isArchived: true }),
    // Old, but running now.
    desktopFile('d', { lastActivityAt: 1, lastTurnEdgeAt: 1, lastFocusedAt: 1, createdAt: 1 }),
  ]);
  writeFileSync(join(dir, 'account', 'org', 'local_broken.json'), '{');
  try {
    const running = { pid: 4242, sessionId: cli('d'), cwd: '/tmp', status: 'busy', statusUpdatedAt: now, kind: 'interactive', entrypoint: 'claude-desktop', hostSessionId: local('d'), name: 'Running' };
    const cliSession = { pid: 4343, sessionId: cli('e'), cwd: '/tmp', status: 'idle', statusUpdatedAt: now, kind: 'interactive', entrypoint: 'cli' };
    const shared = Promise.resolve({ claude: [running, cliSession], processes: parseProcesses('') });
    const desktop = createDesktop({ dir, app: { openUrl: async () => {} } });
    const { entries } = await desktop.list(shared);
    assert.deepEqual(entries.map(({ id }) => id), [cli('d'), cli('a')]);
    assert.deepEqual([entries[0].file.pid, entries[0].file.status, entries[0].title], [4242, 'busy', 'Session d']);

    const merged = mergeLists([await screen.list(shared), await desktop.list(shared)]);
    assert.deepEqual(merged.map(({ id, adapter }) => [id, adapter]), [[cli('e'), 'screen'], [cli('d'), 'desktop'], [cli('a'), 'desktop']]);

    // Running without a saved file Roost can read: still Desktop's, by its session file alone.
    const { entries: alone } = await desktop.list(Promise.resolve({ claude: [{ ...running, hostSessionId: local('f'), sessionId: cli('f') }], processes: new Map() }));
    assert.deepEqual(alone.find(({ id }) => id === cli('f')).handle, { localId: local('f') });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('desktop list: a Desktop conversation resumed in a Terminal is the Terminal\'s tile', async () => {
  const { root, dir } = fakeDesktop([desktopFile('a', { cwd: '/tmp' })]);
  try {
    const terminal = { pid: 4343, sessionId: cli('a'), cwd: '/tmp', status: 'busy', statusUpdatedAt: Date.now(), kind: 'interactive', entrypoint: 'cli' };
    const shared = Promise.resolve({ claude: [terminal], processes: parseProcesses('') });
    const desktop = createDesktop({ dir, app: { openUrl: async () => {} } });
    assert.deepEqual((await desktop.list(shared)).entries, []);
    const merged = mergeLists([await screen.list(shared), await desktop.list(shared)]);
    assert.deepEqual(merged.map(({ id, adapter, file: { pid, status } }) => [id, adapter, pid, status]), [[cli('a'), 'screen', 4343, 'busy']]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('desktop list: no Desktop folder lists nothing', async () => {
  const desktop = createDesktop({ dir: join(tmpdir(), 'roost-no-desktop', 'claude-code-sessions'), app: {} });
  assert.deepEqual((await desktop.list(Promise.resolve({ claude: [], processes: new Map() }))).entries, []);
});

test('desktop open: opens the session\'s link; quick and a bad id open nothing', async () => {
  const opened = [];
  const desktop = createDesktop({ dir: '/nowhere', app: { openUrl: async (url) => opened.push(url) } });
  assert.equal(await desktop.open({ handle: { localId: local('a') } }, { quick: true }), null);
  assert.deepEqual(opened, []);
  assert.equal(await desktop.open({ handle: { localId: local('a') } }), null);
  await assert.rejects(desktop.open({ handle: { localId: 'local_x"; rm -rf ~' } }), { status: 409 });
  await desktop.starts[0].run('/Users/me/project');
  await desktop.starts[0].run(null);
  assert.deepEqual(opened, [`claude://code/continue?session=${local('a')}`, 'claude://code/new?folder=%2FUsers%2Fme%2Fproject', 'claude://code/new']);
});

test('a claude.ai tab that a Desktop session names in `bridges` is a place of its tile', () => {
  const desktop = { id: cli('a'), adapter: 'desktop', bridges: ['session_01Desk'] };
  const tab = { id: 'session_01Desk', adapter: 'browser', bridge: null };
  const other = { id: 'session_01Other', adapter: 'browser', bridge: null };
  const merged = mergeLists([{ entries: [desktop] }, { entries: [tab, other] }]);
  assert.deepEqual(merged.map(({ id, alsoOpenIn = [] }) => [id, alsoOpenIn.map(({ adapter }) => adapter)]), [[cli('a'), ['browser']], ['session_01Other', []]]);
});

// --- the server ---

let dir;
let port;
let server;
let cloud;
let sleeper;
// Desktop's Claude Code for the session in the project folder.
let projectSleeper;
let opened;
let browserFile;
let project;
let scratch;
const puts = [];
const sent = [];
const key = newKey();
let syncs = 0;
// Set when the circle shows the project session as the teammate's, as after a take-over while this Mac slept.
let takenOver = false;
const RUNNING = cli('1');
const PROJECT = cli('2');
const INTERRUPTED = cli('3');
const SEEN = cli('4');
const OLD = cli('5');
const ARCHIVED = cli('6');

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
const links = () => (existsSync(opened) ? readFileSync(opened, 'utf8').trim().split('\n') : []);

before(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'roost-desktop-test-')));
  mkdirSync(join(dir, 'sessions'));
  mkdirSync(join(dir, 'home'));
  const support = join(dir, 'Claude');
  const org = join(support, 'claude-code-sessions', 'account', 'org');
  mkdirSync(join(org, 'waiting-input'), { recursive: true });
  scratch = join(support, 'scratch-workspaces', 'account', 'scratch-1');
  mkdirSync(scratch, { recursive: true });
  project = join(dir, 'project');
  mkdirSync(project);
  execFileSync('git', ['-C', project, 'init', '-q']);
  writeFileSync(join(project, 'a.txt'), 'a');
  execFileSync('git', ['-C', project, 'add', '.']);
  execFileSync('git', ['-C', project, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'a']);
  execFileSync('git', ['-C', project, 'remote', 'add', 'origin', 'https://github.com/example/repo.git']);
  const transcripts = join(dir, 'fakehome', '.claude', 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(transcripts, { recursive: true });
  writeFileSync(join(transcripts, `${PROJECT}.jsonl`), '{"type":"user","message":{"role":"user","content":"hi"}}\n');
  opened = join(dir, 'opened.txt');
  browserFile = join(dir, 'browser.json');
  writeFileSync(browserFile, JSON.stringify({ tabs: [{ browser: 'Safari', windowId: 1, index: 1, url: 'https://claude.ai/code/session_01Desk', title: 'Project work - Claude' }], failed: [] }));

  const now = Date.now();
  const saved = [
    desktopFile('1', { cwd: scratch, title: 'Running one' }),
    desktopFile('2', { cwd: project, title: 'Project work', bridgeSessionIds: ['session_01Desk'] }),
    // Its last turn edge comes before the interruption by a minute: desktopFile reads the clock again, so the same
    // offset from `now` could land a millisecond after it.
    desktopFile('3', { cwd: scratch, interruptedAwaitingPerson: true, interruptedByQuitAt: now - 60_000, lastTurnEdgeAt: now - 120_000 }),
    desktopFile('4', { cwd: scratch, lastFocusedAt: now - 1000 }),
    desktopFile('5', { cwd: scratch, lastActivityAt: now - RECENT_MS - 1000, lastTurnEdgeAt: now - RECENT_MS - 1000, lastFocusedAt: now - RECENT_MS - 1000, createdAt: now - RECENT_MS - 2000 }),
    desktopFile('6', { cwd: scratch, isArchived: true }),
  ];
  for (const file of saved) writeFileSync(join(org, `${file.sessionId}.json`), JSON.stringify(file));
  sleeper = spawn('sleep', ['300'], { stdio: 'ignore' });
  writeFileSync(
    join(dir, 'sessions', `${sleeper.pid}.json`),
    JSON.stringify({ pid: sleeper.pid, sessionId: RUNNING, cwd: scratch, status: 'busy', statusUpdatedAt: now, kind: 'interactive', entrypoint: 'claude-desktop', hostSessionId: local('1'), name: 'Running one' }),
  );
  projectSleeper = spawn('sleep', ['301'], { stdio: 'ignore' });
  writeFileSync(
    join(dir, 'sessions', `${projectSleeper.pid}.json`),
    JSON.stringify({ pid: projectSleeper.pid, sessionId: PROJECT, cwd: project, status: 'idle', statusUpdatedAt: now - 60_000, kind: 'interactive', entrypoint: 'claude-desktop', hostSessionId: local('2') }),
  );

  // roostmac.com with a strip circle, which would show every session of the strip that has a folder.
  const me = { id: 'u1', name: 'Me' };
  const mate = { id: 'u3', name: 'Mate', permission: 'takeover' };
  const cloudPort = await freePort();
  const theirs = { kind: 'session', id: PROJECT, owner: 'u3', seq: 2, data: await seal(key, { v: 1, id: PROJECT, title: 'taken', live: true }) };
  cloud = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method === 'PUT') {
      puts.push(req.url);
      const body = Buffer.concat(chunks).toString('utf8');
      sent.push({ url: req.url, data: body.startsWith('{') ? (JSON.parse(body).data ?? null) : null });
    }
    const sync = req.url.startsWith('/api/cloud/sync');
    if (sync) syncs += 1;
    const circles = [{ id: 'c1', name: 'c1', role: 'admin', permission: 'takeover', members: [me, mate], items: takenOver ? [theirs] : [], handoffs: [], snapshots: [], cursor: takenOver ? 2 : 1 }];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(sync ? { circles, suggestions: [], user: me } : { ok: true }));
  }).listen(cloudPort, '127.0.0.1');
  writeFileSync(join(dir, 'home', 'cloud.json'), JSON.stringify({ user: me, token: 't', circles: { c1: { key, name: 'c1', strip: true, transcripts: false } }, rules: [] }));

  port = await freePort();
  server = spawn(process.execPath, ['--import', new URL('./fixtures/fake-browser.js', import.meta.url).href, new URL('../src/server.js', import.meta.url).pathname], {
    env: {
      ...process.env,
      HOME: join(dir, 'fakehome'),
      ROOST_HOME: join(dir, 'home'),
      ROOST_SESSIONS_DIR: join(dir, 'sessions'),
      ROOST_HISTORY_FILE: join(dir, 'history.jsonl'),
      ROOST_PORT: String(port),
      ROOST_HEADLESS: '1',
      ROOST_BROWSER: '1',
      ROOST_DESKTOP: '',
      ROOST_DESKTOP_DIR: join(support, 'claude-code-sessions'),
      ROOST_CLOUD: `http://127.0.0.1:${cloudPort}`,
      ROOST_TEST_BROWSER: browserFile,
      ROOST_TEST_DESKTOP: opened,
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
  projectSleeper?.kill();
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill();
    await exited;
  }
  cloud?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('server: Desktop sessions are tiles with their title, folder, status and the Desktop icon; a running one is one tile', async () => {
  const snapshot = await snapshotWhen((body) => tile(body, RUNNING) && tile(body, PROJECT)?.alsoOpenIn.length);
  assert.deepEqual(snapshot.adapters.map(({ name }) => name), ['screen', 'desktop', 'browser']);
  assert.equal(snapshot.sessions.filter(({ id }) => id === PROJECT).length, 1);
  assert.equal(snapshot.sessions.filter(({ id }) => id === RUNNING).length, 1);
  const pick = ({ via, pid, title, cwd, folder, status, waitingFor, icon, openable, alsoOpenIn }) => ({ via, pid, title, cwd, folder, status, waitingFor, icon, openable, alsoOpenIn });
  assert.deepEqual(pick(tile(snapshot, RUNNING)), { via: 'desktop', pid: sleeper.pid, title: 'Running one', cwd: null, folder: '', status: 'working', waitingFor: null, icon: 'claude-desktop', openable: true, alsoOpenIn: [] });
  assert.deepEqual(pick(tile(snapshot, PROJECT)), { via: 'desktop', pid: projectSleeper.pid, title: 'Project work', cwd: project, folder: 'project', status: 'needs-me', waitingFor: null, icon: 'claude-desktop', openable: true, alsoOpenIn: ['browser'] });
  // A turn Desktop cut short needs you as any idle tile does, until you look.
  const interrupted = tile(snapshot, INTERRUPTED);
  assert.deepEqual([interrupted.status, interrupted.waitingFor], ['needs-me', null]);
  assert.equal(interrupted.since, JSON.parse(readFileSync(join(dir, 'Claude', 'claude-code-sessions', 'account', 'org', `${local('3')}.json`), 'utf8')).interruptedByQuitAt);
  assert.equal((await api(`/api/sessions/${INTERRUPTED}/seen`, {})).status, 200);
  assert.equal(tile((await api('/api/sessions?fresh')).body, INTERRUPTED).status, 'quiet');
  // Opened in Desktop after its last turn.
  assert.equal(tile(snapshot, SEEN).status, 'quiet');
  assert.equal(tile(snapshot, OLD), undefined);
  assert.equal(tile(snapshot, ARCHIVED), undefined);
  assert.equal(tile(snapshot, 'session_01Desk'), undefined);

  const icon = await fetch(`http://127.0.0.1:${port}/api/icons/claude-desktop`);
  assert.equal(icon.headers.get('content-type'), 'image/png');
  assert.deepEqual([...new Uint8Array(await icon.arrayBuffer()).slice(1, 4)], [...Buffer.from('PNG')]);
});

test('server: a click opens the session in Desktop; the + menu starts one, in the folder it picked or in none', async () => {
  assert.equal((await api(`/api/sessions/${PROJECT}/open`, {})).status, 200);
  assert.equal((await api(`/api/sessions/${RUNNING}/open`, {})).status, 200);
  assert.deepEqual(links(), [`claude://code/continue?session=${local('2')}`, `claude://code/continue?session=${local('1')}`]);

  const { starts } = (await api('/api/sessions')).body;
  // It takes a folder, so the + menu offers it with the locations and No folder.
  assert.deepEqual(starts.find(({ via }) => via === 'desktop'), { via: 'desktop', id: 'new', label: 'New Claude Desktop session', folder: true, app: 'Claude Desktop' });
  assert.equal((await api('/api/start', { via: 'desktop', id: 'new', cwd: project })).status, 200);
  assert.equal((await api('/api/start', { via: 'desktop', id: 'new' })).status, 200);
  assert.equal((await api('/api/start', { via: 'desktop', id: 'new', cwd: join(dir, 'nope') })).status, 400);
  assert.equal((await api('/api/start', { via: 'desktop', id: 'new', cwd: 'relative' })).status, 400);
  assert.deepEqual(links().slice(2), [`claude://code/new?folder=${encodeURIComponent(project)}`, 'claude://code/new']);
});

test('server: notes posted to the Claude session id land on the Desktop tile; it is not quit or parked when its process ends', async () => {
  assert.equal((await api(`/api/sessions/${RUNNING}`, { notes: 'About: a Desktop test' })).status, 200);
  assert.equal((await api(`/api/sessions/${RUNNING}/quit`, {})).status, 409);
  sleeper.kill();
  const snapshot = await snapshotWhen((body) => tile(body, RUNNING)?.pid === null);
  assert.deepEqual([tile(snapshot, RUNNING).via, tile(snapshot, RUNNING).parked, tile(snapshot, RUNNING).notes], ['desktop', false, 'About: a Desktop test']);
  assert.equal(snapshot.sessions.filter(({ id }) => id === RUNNING).length, 1);
});

test('server: a Desktop tile in a real folder goes to a circle; one in Desktop\'s scratch folder never; neither is handed over', async () => {
  for (let tries = 0; !puts.some((url) => url.includes(PROJECT)) && tries < 100; tries += 1) await wait(100);
  assert.ok(puts.some((url) => url.includes(PROJECT)), 'the Desktop session in a project folder is published');
  for (const id of [RUNNING, INTERRUPTED, SEEN, 'session_01Desk']) assert.deepEqual(puts.filter((url) => url.includes(id)), [], id);
  const { status, body } = await api(`/api/sessions/${PROJECT}/handto`, { userId: 'u3' });
  assert.deepEqual([status, body.error], [409, 'A Claude Desktop session cannot be handed over.']);
});

test('server: a teammate never gets Take Over or a backup of a Desktop session, and Roost never stops Desktop\'s process', async () => {
  const lastSent = () => sent.filter(({ url }) => url === `/api/cloud/circles/c1/items/session/${PROJECT}` && url).at(-1);
  for (let tries = 0; !lastSent() && tries < 100; tries += 1) await wait(100);
  assert.equal((await unseal(key, lastSent().data)).repo, null);
  // A full tick more, with its backups.
  const after = syncs;
  for (let tries = 0; syncs < after + 2 && tries < 100; tries += 1) await wait(100);
  assert.deepEqual(puts.filter((url) => url.includes('/snapshots/')), []);

  takenOver = true;
  const seen = syncs;
  for (let tries = 0; syncs < seen + 2 && tries < 100; tries += 1) await wait(100);
  await wait(500);
  assert.equal(projectSleeper.exitCode, null);
  assert.doesNotThrow(() => process.kill(projectSleeper.pid, 0));
});
