// The T3 Code adapter: its parts, then the server end to end, headless, on a spare port, with a temporary HOME and
// ROOST_HOME, a fake sessions folder, a fake T3 home with its database (built with the sqlite3 command), a fake `open`
// and `t3` (test/fixtures), and a fake roostmac.com with a strip circle and a teammate who may take over. T3's server is a
// shell that runs as T3's executable; the Claude Codes it runs are its `sleep` children, which fake session files name.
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
import { createT3, parseThread, readModes, runsInT3, t3Entry, t3Status, threadUrl } from '../src/adapters/t3.js';
import { newThread, newThreadCommand, openUrlCommand } from '../src/adapters/t3-app.js';
import { RECENT_MS } from '../src/adapters/desktop.js';
import { parseProcesses } from '../src/sessions.js';
import { newKey } from '../src/seal.js';

const ENVIRONMENT = '0f0e0d0c-1111-4111-8111-111111111111';
const claudeId = (digit) => `${digit.repeat(8)}-2222-4222-8222-222222222222`;
const threadId = (digit) => `${digit.repeat(8)}-3333-4333-8333-333333333333`;
const iso = (ms) => new Date(ms).toISOString();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const T3_SERVER = '/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta) /Applications/T3 Code (Beta).app/Contents/Resources/app.asar/apps/server/dist/bin.mjs';

// T3's tables that Roost reads, as T3 0.1.6 creates them.
const SCHEMA = `
PRAGMA journal_mode=WAL;
CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL,
  default_provider TEXT NOT NULL, runtime_mode TEXT NOT NULL, interaction_mode TEXT NOT NULL, active_provider_thread_id TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL, provider_instance_id TEXT);
CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_root TEXT NOT NULL, scripts_json TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT);
CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, owner_node_id TEXT,
  provider TEXT NOT NULL, provider_session_id TEXT, status TEXT NOT NULL, first_run_ordinal INTEGER, last_run_ordinal INTEGER,
  updated_at TEXT NOT NULL, payload_json TEXT NOT NULL, driver TEXT, provider_instance_id TEXT);
CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, provider TEXT NOT NULL,
  provider_thread_id TEXT, status TEXT NOT NULL, requested_at TEXT NOT NULL, completed_at TEXT, payload_json TEXT NOT NULL, provider_instance_id TEXT);
`;

const sql = (value) => (value === null || value === undefined ? 'NULL' : `'${String(value).replaceAll("'", "''")}'`);

/**
 * A thread as T3 stores it: its row, the provider thread that holds the model's own id, and its runs, oldest first.
 * `claude` is the Claude session id of a thread that Claude runs; another thread runs on Codex.
 */
function thread(id, { title = `Thread ${id.slice(0, 4)}`, project = 'p1', claude = null, usedAt = Date.now() - 60_000, visitedAt = null, archived = false, deleted = false, subagent = false, worktree = null, runs = [] } = {}) {
  const driver = claude ? 'claudeAgent' : 'codex';
  const providerThread = `provider-thread:${id}`;
  const payload = {
    id,
    title,
    worktreePath: worktree,
    lastVisitedAt: visitedAt === null ? null : iso(visitedAt),
    archivedAt: archived ? iso(usedAt) : null,
    lineage: { parentThreadId: subagent ? threadId('9') : null, relationshipToParent: subagent ? 'subagent' : null, rootThreadId: id },
  };
  return [
    `INSERT INTO orchestration_v2_projection_threads VALUES (${[id, project, title, driver, 'full-access', 'default', providerThread, iso(usedAt - 3600_000), iso(usedAt), archived ? iso(usedAt) : null, deleted ? iso(usedAt) : null, JSON.stringify(payload), driver].map(sql).join(', ')});`,
    `INSERT INTO orchestration_v2_projection_provider_threads VALUES (${[providerThread, id, null, driver, null, 'idle', null, null, iso(usedAt), JSON.stringify({ nativeThreadRef: { driver, nativeId: claude ?? `codex-${id}` } }), driver, driver].map(sql).join(', ')});`,
    ...runs.map(({ status, at = usedAt, done = null }, ordinal) => `INSERT INTO orchestration_v2_projection_runs VALUES (${[`run-${id}-${ordinal}`, id, ordinal, driver, providerThread, status, iso(at), done === null ? null : iso(done), '{}', driver].map(sql).join(', ')});`),
  ].join('\n');
}

/** A fake T3 home: its database with a project in `folder` and T3's scratch project, its environment id, and these threads. */
function fakeT3(folder, threads, root = mkdtempSync(join(tmpdir(), 'roost-t3-'))) {
  const dir = join(root, '.t3');
  mkdirSync(join(dir, 'userdata'), { recursive: true });
  mkdirSync(join(dir, 'scratch'), { recursive: true });
  writeFileSync(join(dir, 'userdata', 'environment-id'), `${ENVIRONMENT}\n`);
  const projects = [
    `INSERT INTO projection_projects VALUES ('p1', 'project', ${sql(folder)}, '[]', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL);`,
    `INSERT INTO projection_projects VALUES ('scratch', 'No project', ${sql(join(dir, 'scratch'))}, '[]', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL);`,
  ];
  execFileSync('sqlite3', [join(dir, 'userdata', 'statev2.sqlite')], { input: [SCHEMA, ...projects, ...threads].join('\n') });
  return { root, dir };
}

const ps = (rows) => parseProcesses(rows.map(([pid, ppid, command, tty = '??']) => `${pid} ${ppid} ${tty} Tue Nov 10 10:42:38 2026     ${command}`).join('\n'));
const sessionFile = (sessionId, pid, extra = {}) => ({ pid, sessionId, cwd: '/tmp', status: 'idle', statusUpdatedAt: Date.now(), kind: 'interactive', entrypoint: 'sdk-ts', ...extra });

// --- parts ---

test('parseThread reads what Roost needs from a row of T3\'s threads', () => {
  const row = {
    threadId: 'import:claudeAgent:abc',
    title: ' Fix the build ',
    driver: 'claudeAgent',
    nativeId: claudeId('a'),
    cwd: '/Users/me/project',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T11:00:00.000Z',
    visitedAt: '2026-12-01T12:00:00.000Z',
    runStatus: 'completed',
    runRequestedAt: '2026-12-01T10:30:00.000Z',
    runCompletedAt: '2026-12-01T10:45:00.000Z',
  };
  assert.deepEqual(parseThread(row), {
    threadId: 'import:claudeAgent:abc',
    title: 'Fix the build',
    driver: 'claudeAgent',
    claudeId: claudeId('a'),
    cwd: '/Users/me/project',
    createdAt: Date.parse(row.createdAt),
    usedAt: Date.parse(row.visitedAt),
    turnAt: Date.parse(row.runCompletedAt),
    seenAt: Date.parse(row.visitedAt),
    runStatus: 'completed',
    runAt: Date.parse(row.runRequestedAt),
  });
  // Only Claude's own id is a Claude session id; a relative folder is none.
  assert.equal(parseThread({ ...row, driver: 'codex' }).claudeId, null);
  assert.equal(parseThread({ ...row, nativeId: '../x' }).claudeId, null);
  assert.equal(parseThread({ ...row, cwd: 'relative' }).cwd, null);
  // Without a run, the thread is idle since its last change.
  assert.equal(parseThread({ ...row, runStatus: null, runRequestedAt: null, runCompletedAt: null }).turnAt, Date.parse(row.updatedAt));
  for (const bad of [null, {}, { ...row, threadId: '' }, { ...row, threadId: 7 }]) assert.equal(parseThread(bad), null);
});

test('only safe ids make a link to open a thread', () => {
  assert.equal(threadUrl(ENVIRONMENT, 'import:claudeAgent:abc'), `t3code://threads/${ENVIRONMENT}/import:claudeAgent:abc`);
  const url = new URL(threadUrl(ENVIRONMENT, threadId('a')));
  assert.deepEqual([url.protocol, url.host, url.pathname], ['t3code:', 'threads', `/${ENVIRONMENT}/${threadId('a')}`]);
  for (const bad of ['a/b', 'a?b', 'a b', '', 'x'.repeat(201), '../x', null]) assert.equal(threadUrl(ENVIRONMENT, bad), null, String(bad));
  for (const bad of ['a/b', 'a:b', '', null]) assert.equal(threadUrl(bad, threadId('a')), null, String(bad));
});

test('the commands that open a thread and start one', () => {
  assert.deepEqual(openUrlCommand(`t3code://threads/${ENVIRONMENT}/${threadId('a')}`), ['/usr/bin/open', [`t3code://threads/${ENVIRONMENT}/${threadId('a')}`]]);
  assert.deepEqual(newThreadCommand('/Users/me/.t3/bin/t3', '/Users/me/my project'), ['/Users/me/.t3/bin/t3', ['app', '/Users/me/my project']]);
});

test('newThread: runs `t3 app`; when T3 does not run, starts T3 and tries again, 10 times at most', async () => {
  const runner = (fails) => {
    const calls = [];
    const run = async (file, args) => {
      calls.push([file, ...args]);
      if (file !== '/usr/bin/open' && fails-- > 0) throw new Error('T3 does not run');
    };
    return { calls, run, pause: async () => {} };
  };
  const t3 = '/u/.t3/bin/t3';
  const app = [t3, 'app', '/u/project'];
  const first = runner(0);
  await newThread(t3, '/u/project', first);
  assert.deepEqual(first.calls, [app]);
  const late = runner(3);
  await newThread(t3, '/u/project', late);
  assert.deepEqual(late.calls, [app, ['/usr/bin/open', '-b', 'com.t3tools.t3code'], app, app, app]);
  const never = runner(Infinity);
  await assert.rejects(newThread(t3, '/u/project', never), /T3 does not run/);
  assert.equal(never.calls.length, 12);
});

test('status: a waiting run needs you; else the running session file says; else a run that has not ended works; else idle', () => {
  const at = (status) => ({ runStatus: status, runAt: 10, turnAt: 20 });
  const live = { status: 'idle', statusUpdatedAt: 99 };
  assert.deepEqual(t3Status(at('waiting'), live, true), { status: 'waiting', statusUpdatedAt: 10, waitingFor: null });
  assert.deepEqual(t3Status(at('running'), live, true), { status: 'idle', statusUpdatedAt: 99, waitingFor: null });
  for (const status of ['preparing', 'queued', 'starting', 'running']) assert.equal(t3Status(at(status), null, true).status, 'busy', status);
  for (const status of ['completed', 'interrupted', 'failed', 'cancelled', 'rolled_back', null]) assert.deepEqual(t3Status(at(status), null, true), { status: 'idle', statusUpdatedAt: 20, waitingFor: null });
  // A run that T3 left behind when it quit has ended.
  assert.equal(t3Status(at('running'), null, false).status, 'idle');
  assert.equal(t3Status(at('waiting'), null, false).status, 'idle');
});

test('an entry: a Claude thread is its Claude session with the Claude mark; another model\'s has its T3 id and T3\'s icon', () => {
  const options = { scratch: '/u/.t3/scratch', environmentId: ENVIRONMENT, t3Running: false };
  const base = parseThread({ threadId: 'import:codex:x.y', title: 'Codex work', driver: 'codex', nativeId: 'abc', cwd: '/u/project', updatedAt: '2026-12-01T11:00:00Z' });
  const codex = t3Entry(base, null, options);
  assert.deepEqual(
    { id: codex.id, adapter: codex.adapter, pid: codex.file.pid, cwd: codex.file.cwd, handle: codex.handle, icon: codex.icon, openable: codex.openable, ownWindow: codex.ownWindow, parkable: codex.parkable, quittable: codex.quittable },
    { id: 't3-import_codex_x_y', adapter: 't3', pid: null, cwd: '/u/project', handle: { threadId: 'import:codex:x.y' }, icon: 't3', openable: false, ownWindow: false, parkable: false, quittable: false },
  );
  const claude = t3Entry({ ...base, threadId: threadId('a'), driver: 'claudeAgent', claudeId: claudeId('a') }, null, options);
  assert.deepEqual([claude.id, claude.icon, claude.openable], [claudeId('a'), 'claude-mark', true]);
  // T3's scratch folder is no folder of the tile.
  assert.equal(t3Entry({ ...base, cwd: '/u/.t3/scratch' }, null, options).file.cwd, null);
  assert.equal(t3Entry({ ...base, cwd: '/u/.t3/scratch/sub' }, null, options).file.cwd, null);
  // An unknown environment makes no link.
  assert.equal(t3Entry(base, null, { ...options, environmentId: null }).openable, false);
});

test('runsInT3: a Claude Code that T3\'s server runs through the Agent SDK; not one in T3\'s terminal or elsewhere', () => {
  const processes = ps([
    [40, 1, T3_SERVER],
    [50, 40, '/Users/me/.local/bin/claude --output-format stream-json'],
    [60, 1, 'claude'],
    [70, 41, 'claude', 'ttys009'],
    [41, 40, '-zsh', 'ttys009'],
    [42, 41, 'node my-agent.js', 'ttys009'],
    [80, 42, 'claude --output-format stream-json', 'ttys009'],
  ]);
  assert.equal(runsInT3(sessionFile('a', 50), processes), true);
  assert.equal(runsInT3(sessionFile('b', 60), processes), false);
  // Claude started in a terminal inside T3 is a CLI session, and an Agent SDK program there is not T3's.
  assert.equal(runsInT3(sessionFile('c', 70, { entrypoint: 'cli' }), processes), false);
  assert.equal(runsInT3(sessionFile('e', 80), processes), false);
  assert.equal(runsInT3(sessionFile('d', 99), processes), false);
});

test('t3 list: running Claude threads, then the recent ones; one tile each, never a second Terminal one', async () => {
  const now = Date.now();
  const project = mkdtempSync(join(tmpdir(), 'roost-t3-project-'));
  const { root, dir } = fakeT3(project, [
    thread(threadId('a'), { claude: claudeId('a'), usedAt: now - 120_000, runs: [{ status: 'completed', done: now - 30_000 }] }),
    // Old, but running in T3 now.
    thread(threadId('b'), { claude: claudeId('b'), usedAt: now - RECENT_MS - 60_000 }),
    thread(threadId('c'), { usedAt: now - RECENT_MS - 60_000 }),
    thread(threadId('d'), { archived: true }),
    thread(threadId('e'), { deleted: true }),
    thread(threadId('f'), { subagent: true }),
    // Resumed in a Terminal.
    thread(threadId('9'), { claude: claudeId('9') }),
    // Old, with a run that has not ended.
    thread(threadId('h'), { usedAt: now - RECENT_MS - 60_000, runs: [{ status: 'running', at: now - RECENT_MS - 30_000 }] }),
  ]);
  try {
    const processes = ps([
      [40, 1, T3_SERVER],
      [50, 40, 'claude'],
      // A Claude Code that T3 runs for no thread of its list, such as a subagent's.
      [51, 40, 'claude'],
      [60, 1, 'claude'],
    ]);
    const claude = [sessionFile(claudeId('b'), 50, { status: 'busy' }), sessionFile(claudeId('x'), 51), sessionFile(claudeId('9'), 60, { entrypoint: 'cli' })];
    const shared = Promise.resolve({ claude, processes });
    const t3 = createT3({ dir, app: {} });
    const { entries } = await t3.list(shared);
    assert.deepEqual(entries.map(({ id }) => id), [claudeId('b'), `t3-${threadId('h')}`, claudeId('a')]);
    assert.deepEqual([entries[0].file.pid, entries[0].file.status, entries[0].title, entries[0].file.cwd], [50, 'busy', `Thread ${threadId('b').slice(0, 4)}`, project]);
    assert.equal(entries[1].file.status, 'busy');

    const merged = mergeLists([await screen.list(shared), await t3.list(shared)]);
    assert.deepEqual(merged.map(({ id, adapter }) => [id, adapter]), [[claudeId('9'), 'screen'], [claudeId('b'), 't3'], [`t3-${threadId('h')}`, 't3'], [claudeId('a'), 't3']]);

    // Without T3 running, its runs have ended, and an old thread is not shown.
    const { entries: quiet } = await t3.list(Promise.resolve({ claude: [], processes: new Map() }));
    assert.deepEqual(quiet.map(({ id, file: { status } }) => [id, status]), [[claudeId('a'), 'idle'], [claudeId('9'), 'idle']]);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test('t3 list: a database that T3 holds is read only through its WAL, never as it is', async () => {
  assert.deepEqual(readModes(true), ['mode=ro']);
  assert.deepEqual(readModes(false), ['mode=ro', 'immutable=1']);
  const { root, dir } = fakeT3('/tmp', [thread(threadId('a'), { title: 'Old' })]);
  const db = join(dir, 'userdata', 'statev2.sqlite');
  // T3 at work: it holds the database, and its change is only in the WAL.
  const holder = spawn('sqlite3', [db], { stdio: ['pipe', 'ignore', 'ignore'] });
  try {
    holder.stdin.write(`PRAGMA locking_mode=EXCLUSIVE;\nUPDATE orchestration_v2_projection_threads SET title = 'New';\n`);
    for (let tries = 0; !existsSync(`${db}-wal`) && tries < 50; tries += 1) await wait(100);
    await wait(300);
    const t3 = createT3({ dir, app: {} });
    const titles = async () => (await t3.list(Promise.resolve({ claude: [], processes: new Map() }))).entries.map(({ title }) => title);
    // The database file alone has the old title: nothing is better than that.
    assert.deepEqual(await titles(), []);
    const exited = new Promise((resolve) => holder.once('exit', resolve));
    holder.kill('SIGKILL');
    await exited;
    assert.deepEqual(await titles(), ['New']);
  } finally {
    holder.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  }
});

test('t3 list: no T3 home lists nothing', async () => {
  const t3 = createT3({ dir: join(tmpdir(), 'roost-no-t3', '.t3'), app: {} });
  assert.deepEqual((await t3.list(Promise.resolve({ claude: [], processes: new Map() }))).entries, []);
});

test('t3 open: opens the thread\'s link; quick and a bad id open nothing; + starts a thread in the folder or in "No project"', async () => {
  const { root, dir } = fakeT3('/tmp', []);
  try {
    const calls = [];
    const t3 = createT3({ dir, app: { openUrl: async (url) => calls.push(['open', url]), newThread: async (t3Path, folder) => calls.push(['new', t3Path, folder]) } });
    assert.equal(await t3.open({ handle: { threadId: threadId('a') } }, { quick: true }), null);
    assert.deepEqual(calls, []);
    assert.equal(await t3.open({ handle: { threadId: threadId('a') } }), null);
    await assert.rejects(t3.open({ handle: { threadId: 'x"; rm -rf ~' } }), { status: 409 });
    assert.deepEqual(t3.starts.map(({ id, label, folder }) => [id, label, folder]), [['new', 'New T3 Code session', true]]);
    await t3.starts[0].run('/Users/me/project');
    await t3.starts[0].run(null);
    assert.deepEqual(calls, [
      ['open', `t3code://threads/${ENVIRONMENT}/${threadId('a')}`],
      ['new', join(dir, 'bin', 't3'), '/Users/me/project'],
      ['new', join(dir, 'bin', 't3'), join(dir, 'scratch')],
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- the server ---

let dir;
let port;
let server;
let cloud;
let t3Server;
let t3Children = [];
let terminalSleeper;
let commands;
let project;
let t3Home;
const puts = [];
const key = newKey();
const RUNNING = claudeId('1');
const CODEX_RUNNING = threadId('2');
const CODEX_WAITING = threadId('3');
const SEEN = threadId('4');
const UNSEEN = claudeId('5');
const IN_SCRATCH = threadId('6');
const OLD = threadId('7');
const ARCHIVED = threadId('8');
const IN_TERMINAL = claudeId('9');
// A Claude Code that T3 runs for no listed thread.
const UNLISTED = claudeId('0');
const tileId = (id) => `t3-${id}`;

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
const ran = () => (existsSync(commands) ? readFileSync(commands, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);

/** T3's server: a shell that runs as T3's executable, with a `sleep` child per Claude Code. Resolves with their pids. */
function startT3Server(count) {
  return new Promise((resolve) => {
    const script = `${Array.from({ length: count }, (_, index) => `sleep ${300 + index} & echo $!`).join('; ')}; wait`;
    t3Server = spawn('/bin/sh', ['-c', script], { argv0: join(dir, 'T3 Code (Beta).app', 'Contents', 'MacOS', 'T3 Code (Beta)'), stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    t3Server.stdout.on('data', (chunk) => {
      output += chunk;
      const pids = output.trim().split('\n').filter(Boolean).map(Number);
      if (pids.length === count) resolve(pids);
    });
  });
}

before(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'roost-t3-test-')));
  mkdirSync(join(dir, 'sessions'));
  mkdirSync(join(dir, 'home'));
  mkdirSync(join(dir, 'fakehome'));
  project = join(dir, 'project');
  mkdirSync(project);
  commands = join(dir, 'commands.txt');

  const now = Date.now();
  ({ dir: t3Home } = fakeT3(project, [
    thread(threadId('1'), { claude: RUNNING, title: 'Claude in T3' }),
    thread(CODEX_RUNNING, { title: 'Codex at work', runs: [{ status: 'completed', done: now - 3600_000 }, { status: 'running', at: now - 10_000 }] }),
    thread(CODEX_WAITING, { runs: [{ status: 'waiting', at: now - 20_000 }] }),
    thread(SEEN, { visitedAt: now - 1000, runs: [{ status: 'completed', done: now - 60_000 }] }),
    thread(threadId('5'), { claude: UNSEEN, runs: [{ status: 'completed', done: now - 60_000 }] }),
    thread(IN_SCRATCH, { project: 'scratch' }),
    thread(OLD, { usedAt: now - RECENT_MS - 60_000 }),
    thread(ARCHIVED, { archived: true }),
    thread(threadId('9'), { claude: IN_TERMINAL }),
  ], dir));

  const [runningPid, unlistedPid] = await startT3Server(2);
  t3Children = [runningPid, unlistedPid];
  writeFileSync(join(dir, 'sessions', `${runningPid}.json`), JSON.stringify(sessionFile(RUNNING, runningPid, { cwd: project, status: 'busy', statusUpdatedAt: now })));
  writeFileSync(join(dir, 'sessions', `${unlistedPid}.json`), JSON.stringify(sessionFile(UNLISTED, unlistedPid, { cwd: project })));
  terminalSleeper = spawn('sleep', ['302'], { stdio: 'ignore' });
  writeFileSync(join(dir, 'sessions', `${terminalSleeper.pid}.json`), JSON.stringify(sessionFile(IN_TERMINAL, terminalSleeper.pid, { cwd: project, entrypoint: 'cli' })));

  // roostmac.com with a strip circle, which would show every session of the strip that has a folder.
  const me = { id: 'u1', name: 'Me' };
  const mate = { id: 'u3', name: 'Mate', permission: 'takeover' };
  const cloudPort = await freePort();
  cloud = createHttpServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    if (req.method === 'PUT') puts.push(req.url);
    const circles = [{ id: 'c1', name: 'c1', role: 'admin', permission: 'takeover', members: [me, mate], items: [], handoffs: [], snapshots: [], cursor: 1 }];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url.startsWith('/api/cloud/sync') ? { circles, suggestions: [], user: me } : { ok: true }));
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
      ROOST_BROWSER: '0',
      ROOST_DESKTOP_DIR: join(dir, 'no-desktop'),
      ROOST_T3: '',
      ROOST_T3_DIR: t3Home,
      ROOST_CLOUD: `http://127.0.0.1:${cloudPort}`,
      ROOST_TEST_T3: commands,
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
  for (const pid of t3Children) {
    try {
      process.kill(pid);
    } catch {}
  }
  t3Server?.kill();
  terminalSleeper?.kill();
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill();
    await exited;
  }
  cloud?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('server: T3 threads are tiles with their title, folder, status and icon; a running Claude thread is one tile', async () => {
  const snapshot = await snapshotWhen((body) => tile(body, RUNNING) && tile(body, IN_TERMINAL));
  assert.deepEqual(snapshot.adapters.map(({ name }) => name), ['screen', 't3']);
  assert.equal(snapshot.sessions.filter(({ id }) => id === RUNNING).length, 1);
  const pick = ({ via, pid, title, cwd, status, icon, openable }) => ({ via, pid, title, cwd, status, icon, openable });
  assert.deepEqual(pick(tile(snapshot, RUNNING)), { via: 't3', pid: t3Children[0], title: 'Claude in T3', cwd: project, status: 'working', icon: 'claude-mark', openable: true });
  assert.deepEqual(pick(tile(snapshot, tileId(CODEX_RUNNING))), { via: 't3', pid: null, title: 'Codex at work', cwd: project, status: 'working', icon: 't3', openable: true });
  assert.equal(tile(snapshot, tileId(CODEX_WAITING)).status, 'needs-me');
  // Opened in T3 after its last turn; one that was not needs you.
  assert.equal(tile(snapshot, tileId(SEEN)).status, 'quiet');
  assert.deepEqual([tile(snapshot, UNSEEN).status, tile(snapshot, UNSEEN).icon], ['needs-me', 'claude-mark']);
  assert.equal(tile(snapshot, tileId(IN_SCRATCH)).cwd, null);
  // Resumed in a Terminal: that process's tile, not T3's.
  assert.equal(tile(snapshot, IN_TERMINAL).via, 'screen');
  assert.equal(snapshot.sessions.filter(({ id }) => id === IN_TERMINAL).length, 1);
  for (const id of [tileId(OLD), tileId(ARCHIVED), UNLISTED]) assert.equal(tile(snapshot, id), undefined, id);

  const icon = await fetch(`http://127.0.0.1:${port}/api/icons/t3`);
  assert.equal(icon.headers.get('content-type'), 'image/png');
  assert.deepEqual([...new Uint8Array(await icon.arrayBuffer()).slice(1, 4)], [...Buffer.from('PNG')]);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/icons/claude-mark`)).headers.get('content-type'), 'image/png');
});

test('server: a click opens the thread in T3; the + menu starts one, in the folder it picked or in none', async () => {
  assert.equal((await api(`/api/sessions/${RUNNING}/open`, {})).status, 200);
  assert.equal((await api(`/api/sessions/${tileId(CODEX_RUNNING)}/open`, {})).status, 200);
  assert.deepEqual(ran(), [
    ['/usr/bin/open', `t3code://threads/${ENVIRONMENT}/${threadId('1')}`],
    ['/usr/bin/open', `t3code://threads/${ENVIRONMENT}/${CODEX_RUNNING}`],
  ]);

  const { starts } = (await api('/api/sessions')).body;
  // It takes a folder, so the + menu offers it with the locations and No folder.
  assert.deepEqual(starts.find(({ via }) => via === 't3'), { via: 't3', id: 'new', label: 'New T3 Code session', folder: true, app: 'T3 Code' });
  assert.equal((await api('/api/start', { via: 't3', id: 'new', cwd: project })).status, 200);
  assert.equal((await api('/api/start', { via: 't3', id: 'new' })).status, 200);
  assert.equal((await api('/api/start', { via: 't3', id: 'new', cwd: join(dir, 'nope') })).status, 400);
  assert.deepEqual(ran().slice(2), [
    [join(t3Home, 'bin', 't3'), 'app', project],
    [join(t3Home, 'bin', 't3'), 'app', join(t3Home, 'scratch')],
  ]);
  // A start that fails answers with an error, and the server goes on.
  const fails = join(dir, 't3-fails');
  mkdirSync(fails);
  const failed = await api('/api/start', { via: 't3', id: 'new', cwd: fails });
  assert.deepEqual([failed.status, failed.body], [500, { error: 'The request failed.' }]);
  assert.equal((await api('/api/health')).status, 200);
});

test('server: notes posted to the Claude session id land on the T3 tile; it is not quit, parked or handed over', async () => {
  assert.equal((await api(`/api/sessions/${RUNNING}`, { notes: 'About: a T3 test' })).status, 200);
  assert.equal((await api(`/api/sessions/${RUNNING}/quit`, {})).status, 409);
  for (let tries = 0; !puts.some((url) => url.includes(RUNNING)) && tries < 100; tries += 1) await wait(100);
  const { status, body } = await api(`/api/sessions/${RUNNING}/handto`, { userId: 'u3' });
  assert.deepEqual([status, body.error], [409, 'A T3 Code session cannot be handed over.']);
  process.kill(t3Children[0]);
  const snapshot = await snapshotWhen((body) => tile(body, RUNNING)?.pid === null);
  assert.deepEqual([tile(snapshot, RUNNING).via, tile(snapshot, RUNNING).parked, tile(snapshot, RUNNING).notes], ['t3', false, 'About: a T3 test']);
  assert.equal(snapshot.sessions.filter(({ id }) => id === RUNNING).length, 1);
  // T3's scratch folder is never shared.
  assert.deepEqual(puts.filter((url) => url.includes(tileId(IN_SCRATCH))), []);
});
