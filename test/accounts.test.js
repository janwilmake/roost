// Accounts: the Claude Code profiles in a temporary home, end to end through a headless server on a spare port. The
// home has personal (~/.claude, Max in its ~/.claude.json), a Team profile, a Max profile, a profile with only a sessions
// folder (Pro in its .claude.json), folders that are no profile, and an Enterprise profile for Continue On. The
// .claude.json files hold made-up secrets that no answer of Roost may show. Sessions are `sleep` processes that fake session files name,
// some with made-up transcripts. A fake `screen` first on PATH records what the server would start, so no Claude starts.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { loginCommand } from '../src/adapters/terminal-app.js';
import { claudeCommand, dpaMark, dpaMarkOf, installHooks, listProfiles, readOauthPlan, refusal, setDefaultLabel, uninstallHooks } from '../src/accounts.js';
import { copySession, findTranscript, limitHolds, limitMark, projectFolder, resetTime } from '../src/continue-on.js';

const MINE = '11111111-aaaa-4333-8444-555555555555';
const TEAM = '22222222-aaaa-4333-8444-555555555555';
const MAX = '33333333-aaaa-4333-8444-555555555555';
const PARKED_TEAM = '44444444-aaaa-4333-8444-555555555555';
const PARKED_MAX = '55555555-aaaa-4333-8444-555555555555';
const TEAM_ORG = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
const MAX_ORG = 'abcdef01-2345-6789-abcd-ef0123456789';
const PERSONAL_ORG = '9a8b7c6d-1111-4222-8333-944455556666';
const AGENTS_ORG = '5e5e5e5e-1111-4222-8333-944455556666';
// Made up: what a real .claude.json can hold besides the plan, which Roost must never pass on.
const SECRET_KEY = 'sk-ant-api03-made-up-secret-key';
const SECRET_EMAIL = 'made-up-person@example.com';
const claudeJson = (organizationType, organizationUuid) =>
  JSON.stringify({ primaryApiKey: SECRET_KEY, oauthAccount: { organizationType, organizationUuid, emailAddress: SECRET_EMAIL, displayName: 'Made Up' }, projects: { '/x': { history: [{ display: SECRET_KEY }] } } });
const ROOST_CLI = fileURLToPath(new URL('../bin/roost.js', import.meta.url));
const CLAUDE_ON = fileURLToPath(new URL('../bin/claude-on.sh', import.meta.url));
const HOOK = fileURLToPath(new URL('../bin/picture-hook.sh', import.meta.url));
// Continue On.
const MAX_LIVE = '11111111-cccc-4333-8444-555555555555';
const TEAM_LIVE = '22222222-cccc-4333-8444-555555555555';
const TEAM_TO_MAX = '33333333-cccc-4333-8444-555555555555';
const TEAM_IN_DPA = '44444444-cccc-4333-8444-555555555555';
const NO_TRANSCRIPT = '55555555-cccc-4333-8444-555555555555';
const PARKED = '66666666-cccc-4333-8444-555555555555';
const LIMITED = '77777777-cccc-4333-8444-555555555555';
const BUSY = 'aaaaaaaa-cccc-4333-8444-555555555555';
const TWICE = 'bbbbbbbb-cccc-4333-8444-555555555555';
const LINKED = 'cccccccc-cccc-4333-8444-555555555555';

let dir;
let home;
let work;
let dpa;
let port;
let server;
let screenLog;
const sleepers = [];
// Each session's sleep process, by session id.
const sleeperOf = new Map();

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
/** The commands the fake `screen` was asked to run, as `bash -lc` got them. */
const started = () => (existsSync(screenLog) ? readFileSync(screenLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).at(-1)) : []);

async function startedWhen(ready) {
  for (let tries = 0; tries < 50; tries += 1) {
    if (ready(started())) return started();
    await wait(100);
  }
  assert.fail(`Nothing like it started: ${JSON.stringify(started())}`);
}

function profile(name, pin) {
  const folder = join(home, `.claude-${name}`);
  mkdirSync(join(folder, 'sessions'), { recursive: true });
  if (pin) writeFileSync(join(folder, 'login-pin'), pin);
  return folder;
}

function session(folder, sessionId, cwd = work, status = 'idle') {
  const sleeper = spawn('sleep', ['300'], { stdio: 'ignore' });
  sleepers.push(sleeper);
  sleeperOf.set(sessionId, sleeper);
  writeFileSync(join(folder, 'sessions', `${sleeper.pid}.json`), JSON.stringify({ pid: sleeper.pid, sessionId, cwd, status, statusUpdatedAt: Date.now(), kind: 'interactive', entrypoint: 'cli' }));
}

const configOf = (name) => join(home, name === 'personal' ? '.claude' : `.claude-${name}`);
const transcriptOf = (name, id, cwd = work) => join(configOf(name), 'projects', projectFolder(cwd), `${id}.jsonl`);

/** A session with a made-up transcript, a subagent and a file history. */
function sessionWithTranscript(name, id, cwd = work, status = 'idle') {
  session(configOf(name), id, cwd, status);
  mkdirSync(join(configOf(name), 'projects', projectFolder(cwd), id, 'subagents'), { recursive: true });
  writeFileSync(transcriptOf(name, id, cwd), `{"type":"user","sessionId":"${id}","message":{"role":"user","content":"made up"}}\n`);
  writeFileSync(join(configOf(name), 'projects', projectFolder(cwd), id, 'subagents', 'agent-a1.jsonl'), '{"type":"user"}\n');
  mkdirSync(join(configOf(name), 'file-history', id), { recursive: true });
  writeFileSync(join(configOf(name), 'file-history', id, 'abc@v1'), 'before\n');
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'roost-accounts-'));
  home = join(dir, 'home');
  work = join(dir, 'work');
  dpa = join(dir, 'customer');
  for (const folder of [join(home, '.claude', 'sessions'), work, join(dpa, 'repo'), join(dir, 'roost'), join(dir, 'bin')]) mkdirSync(folder, { recursive: true });
  profile('team', `${TEAM_ORG} team\n`);
  profile('max', `${MAX_ORG} max\n`);
  writeFileSync(join(profile('agents'), '.claude.json'), claudeJson('claude_pro', AGENTS_ORG));
  profile('ent', 'org-ent enterprise\n');
  // No pin and no sessions folder, a file, and Claude's own .claude.json: none is a profile. The last says personal's plan.
  mkdirSync(join(home, '.claude-empty'));
  writeFileSync(join(home, '.claude-file'), '');
  writeFileSync(join(home, '.claude.json'), claudeJson('claude_max', PERSONAL_ORG));
  // A name claude-team-proxy would not take is no profile either.
  mkdirSync(join(home, '.claude-Odd_Name', 'sessions'), { recursive: true });

  session(join(home, '.claude'), MINE);
  session(join(home, '.claude-team'), TEAM);
  session(join(home, '.claude-max'), MAX);
  sessionWithTranscript('max', MAX_LIVE);
  sessionWithTranscript('team', TEAM_LIVE);
  sessionWithTranscript('team', TEAM_TO_MAX);
  sessionWithTranscript('team', TEAM_IN_DPA, join(dpa, 'repo'));
  session(configOf('max'), NO_TRANSCRIPT);
  sessionWithTranscript('max', BUSY, work, 'busy');
  sessionWithTranscript('max', TWICE);
  // A session whose subagent folder holds a link: Roost does not copy it.
  sessionWithTranscript('max', LINKED);
  symlinkSync(join(dir, 'outside'), join(configOf('max'), 'projects', projectFolder(work), LINKED, 'subagents', 'agent-link.jsonl'));
  session(configOf('max'), LIMITED);
  // A personal session that Roost parked, snoozed until it is opened.
  mkdirSync(join(configOf('personal'), 'projects', projectFolder(work)), { recursive: true });
  writeFileSync(transcriptOf('personal', PARKED), '{"type":"user","message":{"role":"user","content":"parked"}}\n');

  // A Team session and a Max one that Roost parked; the Max one is in a folder that requires a DPA.
  const parked = (cwd, account) => ({ parked: { cwd, account, args: [], rearm: false, since: Date.now(), at: Date.now() }, seenTitle: account });
  const snoozed = { ...parked(work, 'personal'), snoozeUntil: 8_640_000_000_000_000 };
  writeFileSync(join(dir, 'roost', 'state.json'), JSON.stringify({ order: [], topics: [], sessions: { [PARKED_TEAM]: parked(work, 'team'), [PARKED_MAX]: parked(join(dpa, 'repo'), 'max'), [PARKED]: snoozed }, dpaFolders: [dpa] }));

  screenLog = join(dir, 'screen.log');
  writeFileSync(join(dir, 'bin', 'screen'), `#!/bin/sh\n'${process.execPath}' -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@" >> '${screenLog}'\n`);
  chmodSync(join(dir, 'bin', 'screen'), 0o755);

  port = await freePort();
  server = spawn(process.execPath, [new URL('../src/server.js', import.meta.url).pathname], {
    env: {
      ...process.env,
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      HOME: home,
      ROOST_PROFILES_DIR: home,
      ROOST_SESSIONS_DIR: '',
      // The flags of a new session are the tests' own, not those of the shell that runs them.
      ROOST_CLAUDE_ARGS: '',
      ROOST_HOME: join(dir, 'roost'),
      ROOST_HISTORY_FILE: join(dir, 'history.jsonl'),
      ROOST_PORT: String(port),
      ROOST_HEADLESS: '1',
      ROOST_BROWSER: '0',
      ROOST_CLOUD: 'http://127.0.0.1:9',
      ROOST_DESKTOP_DIR: join(dir, 'no-desktop'),
      ROOST_T3_DIR: join(dir, 'no-t3'),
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
  for (const sleeper of sleepers) sleeper.kill();
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill();
    await exited;
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('the profiles are personal and every ~/.claude-<name> with a login-pin or a sessions folder', async () => {
  const profiles = await listProfiles({ home });
  assert.deepEqual(
    profiles.map(({ name, label, dir: folder, org, plan, dpa: hasDpa }) => ({ name, label, folder, org, plan, dpa: hasDpa })),
    [
      { name: 'personal', label: 'personal', folder: null, org: PERSONAL_ORG, plan: 'max', dpa: false },
      { name: 'agents', label: 'agents', folder: join(home, '.claude-agents'), org: AGENTS_ORG, plan: 'pro', dpa: false },
      { name: 'ent', label: 'ent', folder: join(home, '.claude-ent'), org: 'org-ent', plan: 'enterprise', dpa: true },
      { name: 'max', label: 'max', folder: join(home, '.claude-max'), org: MAX_ORG, plan: 'max', dpa: false },
      { name: 'team', label: 'team', folder: join(home, '.claude-team'), org: TEAM_ORG, plan: 'team', dpa: true },
    ],
  );
  assert.equal(profiles[0].sessions, join(home, '.claude', 'sessions'));
  // A test that names only its own sessions folder reads no other profile.
  assert.deepEqual((await listProfiles({ home: null, personalSessions: '/x/sessions' })).map(({ name, sessions }) => [name, sessions]), [['personal', '/x/sessions']]);
});

test('every tile names its account, from the profile whose sessions folder holds its session file', async () => {
  const snapshot = await snapshotWhen((body) => tile(body, MINE) && tile(body, TEAM) && tile(body, MAX));
  assert.deepEqual(tile(snapshot, MINE).account, { name: 'personal', label: 'personal', dpa: false });
  assert.deepEqual(tile(snapshot, TEAM).account, { name: 'team', label: 'team', dpa: true });
  assert.deepEqual(tile(snapshot, MAX).account, { name: 'max', label: 'max', dpa: false });
  assert.deepEqual(snapshot.accounts, [
    { name: 'personal', label: 'personal', org: '9a8b7c6d', plan: 'max', dpa: false },
    { name: 'agents', label: 'agents', org: '5e5e5e5e', plan: 'pro', dpa: false },
    { name: 'ent', label: 'ent', org: 'org-ent', plan: 'enterprise', dpa: true },
    { name: 'max', label: 'max', org: 'abcdef01', plan: 'max', dpa: false },
    { name: 'team', label: 'team', org: '0f1e2d3c', plan: 'team', dpa: true },
  ]);
  assert.deepEqual(snapshot.dpaFolders, [dpa]);
});

test('no answer of Roost shows anything of a .claude.json but the plan and the short organisation id', async () => {
  const answers = [];
  for (const path of ['/api/sessions?fresh', '/api/overview', '/api/recent', '/api/locations']) answers.push(await api(path));
  answers.push(await api('/api/accounts/default-label', { label: null }));
  const cli = spawnSync(process.execPath, [ROOST_CLI, 'accounts'], { env: { ...process.env, HOME: home, ROOST_PROFILES_DIR: home, ROOST_HOME: join(dir, 'roost') }, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  for (const text of [...answers.map((answer) => JSON.stringify(answer)), cli.stdout, cli.stderr]) {
    for (const secret of [SECRET_KEY, SECRET_EMAIL, 'Made Up', PERSONAL_ORG, AGENTS_ORG]) assert.ok(!text.includes(secret), `${secret} in ${text.slice(0, 200)}`);
  }
});

test('the default login shows under its label; its id stays personal in starts, parked records and Continue On', async () => {
  const state = () => JSON.parse(readFileSync(join(dir, 'roost', 'state.json'), 'utf8'));
  const set = await api('/api/accounts/default-label', { label: 'work' });
  assert.equal(set.status, 200);
  assert.deepEqual(set.body.accounts[0], { name: 'personal', label: 'work', org: '9a8b7c6d', plan: 'max', dpa: false });
  assert.deepEqual(set.body.accounts.slice(1).map(({ name, label }) => [name, label]), [['agents', 'agents'], ['ent', 'ent'], ['max', 'max'], ['team', 'team']]);
  assert.deepEqual(tile(set.body, MINE).account, { name: 'personal', label: 'work', dpa: false });
  assert.equal(state().defaultLabel, 'work');
  assert.equal(state().sessions[PARKED].parked.account, 'personal');

  // Starts and moves take the id, never the label.
  assert.equal((await api('/api/start', { cwd: work, account: 'personal' })).status, 200);
  const unknown = await api('/api/start', { cwd: work, account: 'work' });
  assert.equal(unknown.status, 409);
  assert.match(unknown.body.error, /no Claude account called work/);
  assert.equal((await api(`/api/sessions/${MAX}/continue-on`, { account: 'work' })).status, 400);
  // A refusal names the label.
  assert.match((await api('/api/start', { cwd: join(dpa, 'repo') })).body.error, /work is on plan max/);

  // `roost accounts label` sets it through the server; `roost accounts` lists it.
  const env = { ...process.env, HOME: home, ROOST_PORT: String(port), ROOST_PROFILES_DIR: home, ROOST_HOME: join(dir, 'roost') };
  const cli = spawnSync(process.execPath, [ROOST_CLI, 'accounts', 'label', 'mail'], { env, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.equal(state().defaultLabel, 'mail');
  assert.match(spawnSync(process.execPath, [ROOST_CLI, 'accounts'], { env, encoding: 'utf8' }).stdout, /^mail\torg 9a8b7c6d\tplan max\tDPA no\n/);
  const bad = spawnSync(process.execPath, [ROOST_CLI, 'accounts', 'label', 'Mail Box'], { env, encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /lowercase letters, digits and -/);

  // A label is a login name, and not the name of another account.
  for (const label of ['Work', 'my work', '../x', 'x'.repeat(65), 7, '', 'team']) {
    assert.equal((await api('/api/accounts/default-label', { label })).status, 400, String(label));
  }
  assert.equal(state().defaultLabel, 'mail');

  // Null, or personal, takes the label off.
  const off = await api('/api/accounts/default-label', { label: null });
  assert.deepEqual(off.body.accounts[0].label, 'personal');
  assert.equal(state().defaultLabel, null);
  await api('/api/accounts/default-label', { label: 'work' });
  assert.equal((await api('/api/accounts/default-label', { label: 'personal' })).body.accounts[0].label, 'personal');
});

test('the plan of a login comes from its login-pin and its .claude.json; a DPA only when they agree', async () => {
  const other = join(dir, 'plans');
  const login = (name, pin, json) => {
    const folder = join(other, `.claude-${name}`);
    mkdirSync(join(folder, 'sessions'), { recursive: true });
    if (pin) writeFileSync(join(folder, 'login-pin'), pin);
    if (json !== undefined) writeFileSync(join(folder, '.claude.json'), json);
  };
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, '.claude.json'), claudeJson('claude_team', PERSONAL_ORG));
  login('ent', null, claudeJson('claude_enterprise', 'org-e'));
  login('pinteam', 'org-p team\n', claudeJson('claude_max', 'org-j'));
  login('pinpro', 'org-p pro\n', claudeJson('claude_team', 'org-j'));
  login('pinmax', 'org-p max\n', claudeJson('claude_pro', 'org-j'));
  login('odd', null, claudeJson('claude_free', 'org-o'));
  login('broken', null, '{"oauthAccount": {"organizationType": "claude_team"');
  login('empty', null, '');
  login('nofile', null);
  const plans = Object.fromEntries((await listProfiles({ home: other })).map(({ name, org, plan, dpa: hasDpa }) => [name, { org, plan, dpa: hasDpa }]));
  assert.deepEqual(plans, {
    personal: { org: PERSONAL_ORG, plan: 'team', dpa: true },
    broken: { org: null, plan: null, dpa: false },
    empty: { org: null, plan: null, dpa: false },
    ent: { org: 'org-e', plan: 'enterprise', dpa: true },
    nofile: { org: null, plan: null, dpa: false },
    odd: { org: 'org-o', plan: null, dpa: false },
    // The plan and organisation id are .claude.json's; a pin and a file that disagree give no DPA.
    pinmax: { org: 'org-j', plan: 'pro', dpa: false },
    pinpro: { org: 'org-j', plan: 'team', dpa: false },
    pinteam: { org: 'org-j', plan: 'max', dpa: false },
  });

  // Over 20 MB counts as unknown, whatever it holds.
  const huge = join(other, 'huge.json');
  writeFileSync(huge, `{"oauthAccount":{"organizationType":"claude_team"},"pad":"${'x'.repeat(21 * 1024 * 1024)}"}`);
  assert.equal(await readOauthPlan(huge), null);
  assert.equal(await readOauthPlan(join(other, 'not-there.json')), null);
  // Only the two fields come out, and a changed file is read again.
  const file = join(other, '.claude-ent', '.claude.json');
  assert.deepEqual(await readOauthPlan(file), { org: 'org-e', plan: 'enterprise' });
  writeFileSync(file, claudeJson('claude_pro', 'org-e2'));
  assert.deepEqual(await readOauthPlan(file), { org: 'org-e2', plan: 'pro' });
  rmSync(huge);
});

test('a web page cannot set the label: no form, no plain text, no other origin or host', async () => {
  const label = () => JSON.parse(readFileSync(join(dir, 'roost', 'state.json'), 'utf8')).defaultLabel ?? null;
  const before = label();
  const url = `http://127.0.0.1:${port}/api/accounts/default-label`;
  for (const [type, body] of [
    ['application/x-www-form-urlencoded', 'label=evil'],
    ['multipart/form-data; boundary=x', '--x\r\nContent-Disposition: form-data; name="label"\r\n\r\nevil\r\n--x--\r\n'],
    ['text/plain', '{"label":"evil"}'],
  ]) {
    assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': type }, body })).status, 403, type);
  }
  for (const origin of ['https://evil.example', 'null', `http://localhost.evil.example:${port}`]) {
    assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: '{"label":"evil"}' })).status, 403, origin);
  }
  // DNS rebinding: a name that leads here, with this port.
  const rebound = await new Promise((resolve, reject) => {
    const asked = request(url, { method: 'POST', headers: { host: `evil.example:${port}`, 'content-type': 'application/json' } }, (response) => resolve(response.statusCode));
    asked.on('error', reject);
    asked.end('{"label":"evil"}');
  });
  assert.equal(rebound, 403);
  assert.equal(label(), before);
});

test('a label that a profile added later has as its name shows the default login as personal again, until that profile goes', async () => {
  const other = join(dir, 'later');
  mkdirSync(other, { recursive: true });
  const labels = async () => (await listProfiles({ home: other })).map(({ name, label }) => [name, label]);
  setDefaultLabel('work');
  try {
    assert.deepEqual(await labels(), [['personal', 'work']]);
    mkdirSync(join(other, '.claude-work', 'sessions'), { recursive: true });
    assert.deepEqual(await labels(), [['personal', 'personal'], ['work', 'work']]);
    rmSync(join(other, '.claude-work'), { recursive: true });
    assert.deepEqual(await labels(), [['personal', 'work']]);
  } finally {
    setDefaultLabel(null);
  }
});

test('a .claude.json that is no regular file is unknown at once, a symlink is followed, and a half-written one is read again', async () => {
  const other = join(dir, 'odd-files');
  mkdirSync(join(other, 'folder.json'), { recursive: true });
  execFileSync('mkfifo', [join(other, 'fifo.json')]);
  symlinkSync('/dev/zero', join(other, 'zero.json'));
  writeFileSync(join(other, 'real.json'), claudeJson('claude_team', 'org-s'));
  symlinkSync(join(other, 'real.json'), join(other, 'link.json'));
  // A FIFO would block an open, and /dev/zero never ends: neither may hold the strip up.
  for (const name of ['folder.json', 'fifo.json', 'zero.json']) assert.equal(await readOauthPlan(join(other, name)), null, name);
  assert.deepEqual(await readOauthPlan(join(other, 'link.json')), { org: 'org-s', plan: 'team' });
  // A name that only an Object has is no plan.
  writeFileSync(join(other, 'proto.json'), claudeJson('constructor', 'org-c'));
  assert.deepEqual(await readOauthPlan(join(other, 'proto.json')), { org: 'org-c', plan: null });

  // Claude Code is writing it: what Roost reads is no JSON. Even with the same size and time, the next read sees the whole file.
  const file = join(other, 'half.json');
  const whole = claudeJson('claude_enterprise', 'org-h');
  writeFileSync(file, whole.slice(0, -10).padEnd(whole.length));
  const { atime, mtime } = statSync(file);
  assert.equal(await readOauthPlan(file), null);
  writeFileSync(file, whole);
  utimesSync(file, atime, mtime);
  assert.deepEqual(await readOauthPlan(file), { org: 'org-h', plan: 'enterprise' });
  // A login-pin that is a FIFO does not hold the profiles up either.
  mkdirSync(join(other, '.claude-piped', 'sessions'), { recursive: true });
  execFileSync('mkfifo', [join(other, '.claude-piped', 'login-pin')]);
  assert.deepEqual((await listProfiles({ home: other })).map(({ name, plan }) => [name, plan]), [['personal', null], ['piped', null]]);
});

test('a start on an account runs claude with that profile; no account is personal; an unknown one is refused', async () => {
  assert.equal((await api('/api/start', { cwd: work, account: 'team' })).status, 200);
  await startedWhen((commands) => commands.includes(`cd '${work}' && exec /bin/bash '${CLAUDE_ON}' '${join(home, '.claude-team')}'`));

  assert.equal((await api('/api/start', { cwd: work })).status, 200);
  await startedWhen((commands) => commands.includes(`cd '${work}' && exec claude`));

  const unknown = await api('/api/start', { cwd: work, account: 'nope' });
  assert.equal(unknown.status, 409);
  assert.match(unknown.body.error, /no Claude account called nope/);
  for (const account of [7, 'Team', '../team', "team'; x", '']) assert.equal((await api('/api/start', { cwd: work, account })).status, 400, account);
});

test('a folder that requires a DPA refuses an account without one, and its folders inside too', async () => {
  const before = started().length;
  const refused = await api('/api/start', { cwd: join(dpa, 'repo'), account: 'max' });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /requires an account with a DPA \(Team or Enterprise\)\. max is on plan max/);
  assert.equal((await api('/api/start', { cwd: join(dpa, 'repo') })).status, 409);
  assert.equal(started().length, before);
  assert.equal((await api('/api/start', { cwd: join(dpa, 'repo'), account: 'team' })).status, 200);
  await startedWhen((commands) => commands.length > before);

  // The mark goes on and off from the menu.
  assert.equal((await api('/api/dpa-folder', { path: work, on: true })).status, 200);
  assert.equal((await api('/api/start', { cwd: work })).status, 409);
  const off = await api('/api/dpa-folder', { path: `${work}/`, on: false });
  assert.deepEqual(off.body.dpaFolders, [dpa]);
  assert.equal((await api('/api/dpa-folder', { path: 'relative', on: true })).status, 400);
});

test('a parked session comes back on the account it ran on, or stays snoozed and says why', async () => {
  await startedWhen((commands) => commands.some((command) => command.includes(`--resume '${PARKED_TEAM}'`)));
  const resumed = started().find((command) => command.includes(PARKED_TEAM));
  assert.ok(resumed.startsWith(`cd '${work}' && exec /bin/bash '${CLAUDE_ON}' '${join(home, '.claude-team')}'`), resumed);

  const snapshot = await snapshotWhen((body) => tile(body, PARKED_MAX)?.status === 'snoozed');
  assert.deepEqual(tile(snapshot, PARKED_MAX).account, { name: 'max', label: 'max', dpa: false });
  assert.ok(!started().some((command) => command.includes(PARKED_MAX)));
  const open = await api(`/api/sessions/${PARKED_MAX}/open`, {});
  assert.equal(open.status, 409);
  assert.match(open.body.error, /requires an account with a DPA/);
  assert.ok(tile((await api('/api/sessions')).body, PARKED_MAX).parked);
});

test('Add account takes only a name claude-team-proxy takes, and needs Terminal', async () => {
  assert.equal((await api('/api/accounts/login', { name: 'Bad Name' })).status, 400);
  assert.equal((await api('/api/accounts/login', { name: "x'; rm" })).status, 400);
  const headless = await api('/api/accounts/login', { name: 'hyre' });
  assert.equal(headless.status, 409);
  assert.match(headless.body.error, /claude login hyre/);
});

test('Add Account runs claude login only through claude-team-proxy; plain Claude Code would take it as a prompt', () => {
  const shells = join(dir, 'login-shells');
  for (const [kind, body] of [['proxy', '#!/bin/bash\ncase "$1" in __statusline) ;; esac\necho "proxy: $*"\n'], ['plain', '#!/bin/sh\necho "a session with the prompt: $*"\n']]) {
    mkdirSync(join(shells, kind), { recursive: true });
    writeFileSync(join(shells, kind, 'claude'), body);
    chmodSync(join(shells, kind, 'claude'), 0o755);
  }
  const runIn = (kind) => execFileSync('/bin/zsh', ['-fc', loginCommand('hyre')], { env: { PATH: `${join(shells, kind)}:/usr/bin:/bin` } }).toString();
  assert.equal(runIn('proxy'), 'proxy: login hyre\n');
  assert.equal(runIn('plain'), 'Add Account needs claude-team-proxy: https://github.com/janwilmake/claude-team-proxy\n');
});

test('the default login with Team in ~/.claude.json starts in a folder that requires a DPA; unknown or Max does not', async () => {
  const file = join(home, '.claude.json');
  const was = readFileSync(file, 'utf8');
  const inDpa = join(dpa, 'repo');
  try {
    writeFileSync(file, claudeJson('claude_team', PERSONAL_ORG));
    assert.equal((await api('/api/start', { cwd: inDpa })).status, 200);
    await startedWhen((commands) => commands.includes(`cd '${inDpa}' && exec claude`));
    assert.deepEqual(tile(await snapshotWhen((body) => tile(body, MINE)?.account?.dpa), MINE).account, { name: 'personal', label: 'personal', dpa: true });
    for (const unknown of ['{}', '{"oauthAccount":', claudeJson('claude_max', PERSONAL_ORG)]) {
      writeFileSync(file, unknown);
      const refused = await api('/api/start', { cwd: inDpa });
      assert.equal(refused.status, 409, unknown);
      assert.match(refused.body.error, /requires an account with a DPA/);
    }
  } finally {
    writeFileSync(file, was);
  }
  // The strip's copy of the profiles, too, is Max again before the next test.
  await snapshotWhen((body) => tile(body, MINE)?.account?.dpa === false);
});

test('a DPA mark covers its folder and the folders in it, however the path is written, also after a rename', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'roost-dpa-')));
  const customer = join(root, 'Customer');
  mkdirSync(join(customer, 'repo'), { recursive: true });
  mkdirSync(join(root, 'Customer-two'));
  mkdirSync(join(root, 'other'));
  symlinkSync(customer, join(root, 'link'));
  symlinkSync(join(root, 'other'), join(customer, 'out'));
  const marks = [await dpaMark(`${customer}/`)];
  assert.equal(marks[0].path, customer);
  const covered = async (cwd) => (await dpaMarkOf(marks, cwd))?.at ?? null;

  assert.equal(await covered(customer), customer);
  assert.equal(await covered(join(customer, 'repo')), customer);
  assert.equal(await covered(`${customer}/repo/`), customer);
  assert.equal(await covered(join(root, 'Customer-two')), null);
  assert.equal(await covered(join(root, 'other')), null);
  // Another spelling of the same folder: `..`, a symlink, another case (APFS ignores it), a symlink out of it.
  assert.equal(await covered(join(root, 'other', '..', 'Customer', 'repo')), customer);
  assert.equal(await covered(join(root, 'link', 'repo')), join(root, 'link'));
  assert.equal(await covered(join(root, 'customer', 'REPO')), join(root, 'customer'));
  assert.equal(await covered(join(customer, 'out')), customer);
  // A bare path from an older state.json still counts.
  assert.equal((await dpaMarkOf([customer], join(customer, 'repo')))?.at, customer);

  // Renamed after the mark: the folder keeps its file id, so the mark goes with it.
  renameSync(customer, join(root, 'Renamed'));
  assert.equal(await covered(join(root, 'Renamed', 'repo')), join(root, 'Renamed'));
  // A new folder where the marked one was is marked too.
  mkdirSync(customer);
  assert.equal(await covered(customer), customer);

  assert.equal(await refusal({ name: 'team', plan: 'team', dpa: true }, join(root, 'Renamed'), marks), null);
  assert.match(await refusal({ name: 'personal', plan: null, dpa: false }, join(root, 'Renamed'), marks), /personal has no Team or Enterprise plan/);
  assert.equal(await refusal({ name: 'personal', plan: null, dpa: false }, join(root, 'other'), marks), null);
  rmSync(root, { recursive: true, force: true });
});

test('a start through another spelling of a marked folder is refused; the mark is the real folder, and comes off by any path', async () => {
  symlinkSync(dpa, join(dir, 'customer-link'));
  for (const cwd of [join(dir, 'customer-link', 'repo'), join(dir, 'CUSTOMER', 'repo'), join(work, '..', 'customer', 'repo'), `${dpa}/repo/`]) {
    assert.equal((await api('/api/start', { cwd, account: 'max' })).status, 409, cwd);
  }
  mkdirSync(join(work, 'inner'));
  const on = await api('/api/dpa-folder', { path: join(work, '..', 'work', 'inner'), on: true });
  assert.deepEqual(on.body.dpaFolders, [dpa, realpathSync(join(work, 'inner'))]);
  assert.equal((await api('/api/start', { cwd: join(work, 'inner') })).status, 409);
  assert.deepEqual((await api('/api/dpa-folder', { path: join(work, 'inner'), on: false })).body.dpaFolders, [dpa]);
  // The pin as it is now: a login that left its Team plan a moment ago no longer passes, cache or not.
  await api('/api/sessions');
  writeFileSync(join(home, '.claude-team', 'login-pin'), `${TEAM_ORG} pro\n`);
  assert.equal((await api('/api/start', { cwd: join(dpa, 'repo'), account: 'team' })).status, 409);
  writeFileSync(join(home, '.claude-team', 'login-pin'), '');
  assert.equal((await api('/api/start', { cwd: join(dpa, 'repo'), account: 'team' })).status, 409);
  writeFileSync(join(home, '.claude-team', 'login-pin'), `${TEAM_ORG} team\n`);
  // Another app's session (Claude Desktop, T3 Code, Codex) runs on an account Roost cannot see: no start there.
  const other = await api('/api/start', { via: 'desktop', id: 'new', cwd: join(dir, 'customer-link', 'repo') });
  assert.equal(other.status, 409);
  assert.match(other.body.error, /Roost cannot tell which account another app uses/);
  // Only a folder that exists can be marked.
  assert.equal((await api('/api/dpa-folder', { path: join(dir, 'gone'), on: true })).status, 400);
});

test('claude-on.sh starts claude on the profile without the variables that would replace its login, and only on a profile', () => {
  const fake = join(dir, 'fake-claude');
  mkdirSync(fake, { recursive: true });
  writeFileSync(join(fake, 'claude'), '#!/bin/sh\necho "args: $*"\nenv | sort\n');
  chmodSync(join(fake, 'claude'), 0o755);
  const team = join(home, '.claude-team');
  const [bash, script, folder] = claudeCommand(team);
  assert.deepEqual([bash, script, folder], ['/bin/bash', `'${CLAUDE_ON}'`, `'${team}'`]);
  assert.deepEqual(claudeCommand(null), ['claude']);
  const env = {
    PATH: `${fake}:/usr/bin:/bin`,
    KEEP_ME: '1',
    ANTHROPIC_API_KEY: 'k',
    ANTHROPIC_BASE_URL: 'http://x',
    CLAUDE_CODE_OAUTH_TOKEN: 't',
    CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_SECURESTORAGE_CONFIG_DIR: '/s',
    CLAUDE_CONFIG_DIR: '/elsewhere',
  };
  const output = execFileSync('/bin/bash', [CLAUDE_ON, team, '--resume', 'abc'], { env }).toString();
  assert.match(output, /^args: --resume abc$/m);
  assert.equal(output.match(/^CLAUDE_CONFIG_DIR=.*$/m)[0], `CLAUDE_CONFIG_DIR=${team}`);
  assert.match(output, /^KEEP_ME=1$/m);
  assert.match(output, /^DISABLE_FEEDBACK_COMMAND=1$/m);
  assert.doesNotMatch(output, /ANTHROPIC_|CLAUDE_CODE_OAUTH_|CLAUDE_CODE_USE_|CLAUDE_SECURESTORAGE_CONFIG_DIR/);

  // Started from inside a session on another login, as claude-team-proxy does: the session's own variables go too.
  const nested = execFileSync('/bin/bash', [CLAUDE_ON, team], { env: { ...env, CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' } }).toString();
  assert.doesNotMatch(nested, /CLAUDECODE|CLAUDE_CODE_ENTRYPOINT/);

  // No fallback: a folder that is no profile starts nothing.
  for (const bad of [join(home, '.claude-nope'), join(home, '.claude'), join(home, '.claude-personal'), join(home, '.claude-Team'), work, '']) {
    if (bad.endsWith('.claude-personal')) mkdirSync(bad, { recursive: true });
    assert.throws(() => execFileSync('/bin/bash', [CLAUDE_ON, bad, '-p', 'x'], { env, stdio: 'pipe' }), (error) => error.status === 1 && /is no Claude profile/.test(error.stderr) && !/args:/.test(error.stdout), bad);
  }
  assert.throws(() => execFileSync('/bin/bash', [CLAUDE_ON], { env, stdio: 'pipe' }), (error) => error.status === 1);
});

test('install-hooks adds Roost’s hook to every profile but personal, once, keeps the rest, and uninstall takes only it out', async () => {
  const hooksHome = join(dir, 'hooks-home');
  mkdirSync(join(hooksHome, '.claude'), { recursive: true });
  const team = join(hooksHome, '.claude-team');
  const max = join(hooksHome, '.claude-max');
  const broken = join(hooksHome, '.claude-broken');
  const linked = join(hooksHome, '.claude-linked');
  for (const folder of [team, max, broken, linked]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(team, 'login-pin'), `${TEAM_ORG} team\n`);
  writeFileSync(join(max, 'login-pin'), `${MAX_ORG} max\n`);
  writeFileSync(join(broken, 'login-pin'), `${MAX_ORG} pro\n`);
  writeFileSync(join(linked, 'login-pin'), `${MAX_ORG} pro\n`);
  const teamSettings = { forceLoginMethod: 'claudeai', statusLine: { type: 'command', command: 'x' }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'mine.sh' }] }] } };
  writeFileSync(join(team, 'settings.json'), JSON.stringify(teamSettings));
  writeFileSync(join(broken, 'settings.json'), '{ "hooks": ');
  // A settings.json that is a symlink stays one: Roost writes the file it points to.
  writeFileSync(join(dir, 'shared-settings.json'), '{}');
  symlinkSync(join(dir, 'shared-settings.json'), join(linked, 'settings.json'));
  const profiles = await listProfiles({ home: hooksHome });
  const read = (folder) => JSON.parse(readFileSync(join(folder, 'settings.json'), 'utf8'));
  const root = "/Apps/Roost's server";

  const first = await installHooks(root, profiles);
  assert.deepEqual(first.map(({ failed = false }) => failed), [true, false, false, false]);
  assert.match(first[0].text, /^broken: .*settings\.json is not valid JSON .* Roost left it as it is/);
  assert.equal(first[2].text, `max: added Roost's hook to ${join(max, 'settings.json')}.`);
  assert.equal(first[3].text, `team: added Roost's hook to ${join(team, 'settings.json')} (the old file is settings.json.before-roost).`);
  assert.equal(readFileSync(join(broken, 'settings.json'), 'utf8'), '{ "hooks": ');
  assert.ok(lstatSync(join(linked, 'settings.json')).isSymbolicLink());
  assert.equal(JSON.parse(readFileSync(join(dir, 'shared-settings.json'), 'utf8')).hooks.Stop.length, 1);

  const again = await installHooks(root, profiles);
  assert.deepEqual(again.slice(1).map(({ text }) => text.split(':')[1].trim()), ["kept Roost's hook in " + join(linked, 'settings.json') + '.', "kept Roost's hook in " + join(max, 'settings.json') + '.', "kept Roost's hook in " + join(team, 'settings.json') + '.']);
  const hooked = read(team);
  assert.equal(hooked.forceLoginMethod, 'claudeai');
  assert.deepEqual(hooked.statusLine, teamSettings.statusLine);
  assert.equal(hooked.hooks.Stop.length, 2);
  assert.equal(hooked.hooks.Stop[0].hooks[0].command, 'mine.sh');
  // Quoted for the shell, also with a quote in the path.
  const command = hooked.hooks.Stop[1].hooks[0].command;
  assert.equal(command, `'/Apps/Roost'\\''s server/bin/picture-hook.sh'`);
  assert.equal(execFileSync('/bin/sh', ['-c', `printf %s ${command}`]).toString(), "/Apps/Roost's server/bin/picture-hook.sh");
  assert.equal(hooked.hooks.UserPromptSubmit.length, 1);
  assert.equal(hooked.hooks.StopFailure.length, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(team, 'settings.json.before-roost'), 'utf8')), teamSettings);
  assert.ok(!existsSync(join(hooksHome, '.claude', 'settings.json')));
  assert.ok(!existsSync(join(max, 'settings.json.before-roost')));

  // A newer Roost in another place updates its own hook, and keeps the first backup.
  await installHooks('/Elsewhere', profiles);
  assert.equal(read(team).hooks.Stop[1].hooks[0].command, `'/Elsewhere/bin/picture-hook.sh'`);
  assert.deepEqual(JSON.parse(readFileSync(join(team, 'settings.json.before-roost'), 'utf8')), teamSettings);

  // A settings.json that links to nothing stays a link: Roost writes nothing there.
  const dangling = join(hooksHome, '.claude-dangling');
  mkdirSync(dangling);
  writeFileSync(join(dangling, 'login-pin'), `${MAX_ORG} pro\n`);
  symlinkSync(join(dir, 'no-such-settings.json'), join(dangling, 'settings.json'));
  const withDangling = await installHooks(root, await listProfiles({ home: hooksHome }));
  assert.match(withDangling.find(({ text }) => text.startsWith('dangling:')).text, /is a symlink to a file that is not there/);
  assert.ok(lstatSync(join(dangling, 'settings.json')).isSymbolicLink());
  assert.ok(!existsSync(join(dir, 'no-such-settings.json')));
  rmSync(dangling, { recursive: true });

  const removed = await uninstallHooks(profiles);
  assert.ok(removed[0].failed);
  assert.deepEqual(read(team), teamSettings);
  assert.deepEqual(read(max), {});
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'shared-settings.json'), 'utf8')), {});
  assert.deepEqual((await uninstallHooks(profiles)).slice(2).map(({ text }) => text), [`max: ${join(max, 'settings.json')} has no Roost hook.`, `team: ${join(team, 'settings.json')} has no Roost hook.`]);
});

const alive = (id) => sleeperOf.get(id).exitCode === null && sleeperOf.get(id).signalCode === null;
/** True once the session's process has ended, as this test process hears of it. */
async function stopped(id) {
  for (let tries = 0; alive(id) && tries < 50; tries += 1) await wait(100);
  return !alive(id);
}

test('a Claude Code tile can continue on another account; a parked one too', async () => {
  const snapshot = await snapshotWhen((body) => tile(body, MAX_LIVE) && tile(body, TEAM_LIVE) && tile(body, PARKED));
  assert.equal(tile(snapshot, MAX_LIVE).canContinueOn, true);
  assert.equal(tile(snapshot, PARKED).canContinueOn, true);
  assert.equal(tile(snapshot, MAX_LIVE).limit, null);
});

test('an unknown account, a bad name, the same account or an unknown session is refused, and nothing stops', async () => {
  for (const account of [undefined, 7, 'Max', '../max', "max'; x"]) assert.equal((await api(`/api/sessions/${MAX_LIVE}/continue-on`, { account })).status, 400, String(account));
  const unknown = await api(`/api/sessions/${MAX_LIVE}/continue-on`, { account: 'nope' });
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error, /no Claude account called nope/);
  const same = await api(`/api/sessions/${MAX_LIVE}/continue-on`, { account: 'max' });
  assert.equal(same.status, 400);
  assert.match(same.body.error, /runs on max already/);
  assert.equal((await api('/api/sessions/99999999-cccc-4333-8444-555555555555/continue-on', { account: 'personal' })).status, 404);
  assert.ok(alive(MAX_LIVE));
});

test('a session moves: Roost stops it, copies its transcript into the same project folder, and resumes the same id there', async () => {
  const source = transcriptOf('max', MAX_LIVE);
  const before = { text: readFileSync(source, 'utf8'), mtime: statSync(source).mtimeMs };
  const moved = await api(`/api/sessions/${MAX_LIVE}/continue-on`, { account: 'personal' });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.ok(await stopped(MAX_LIVE));
  // Personal starts plain claude, with the same id.
  await startedWhen((commands) => commands.includes(`cd '${work}' && exec claude --resume '${MAX_LIVE}'`));
  assert.equal(readFileSync(transcriptOf('personal', MAX_LIVE), 'utf8'), before.text);
  assert.equal(readFileSync(join(configOf('personal'), 'projects', projectFolder(work), MAX_LIVE, 'subagents', 'agent-a1.jsonl'), 'utf8'), '{"type":"user"}\n');
  assert.equal(readFileSync(join(configOf('personal'), 'file-history', MAX_LIVE, 'abc@v1'), 'utf8'), 'before\n');
  // The original stays as it was.
  assert.equal(readFileSync(source, 'utf8'), before.text);
  assert.equal(statSync(source).mtimeMs, before.mtime);
  // Until it shows as live there, its tile waits on the new account.
  const snapshot = await snapshotWhen((body) => tile(body, MAX_LIVE)?.parked);
  assert.deepEqual(tile(snapshot, MAX_LIVE).account, { name: 'personal', label: 'personal', dpa: false });
});

test('from a DPA account to one without needs the confirmation; DPA to DPA does not', async () => {
  const refused = await api(`/api/sessions/${TEAM_TO_MAX}/continue-on`, { account: 'max' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.confirm, 'dpa');
  assert.match(refused.body.error, /team has a DPA and max has none/);
  assert.ok(alive(TEAM_TO_MAX));
  assert.ok(!existsSync(transcriptOf('max', TEAM_TO_MAX)));

  assert.equal((await api(`/api/sessions/${TEAM_TO_MAX}/continue-on`, { account: 'max', confirmDpaDowngrade: true })).status, 200);
  await startedWhen((commands) => commands.includes(`cd '${work}' && exec /bin/bash '${CLAUDE_ON}' '${configOf('max')}' --resume '${TEAM_TO_MAX}'`));
  assert.ok(existsSync(transcriptOf('max', TEAM_TO_MAX)));

  assert.equal((await api(`/api/sessions/${TEAM_LIVE}/continue-on`, { account: 'ent' })).status, 200);
  await startedWhen((commands) => commands.includes(`cd '${work}' && exec /bin/bash '${CLAUDE_ON}' '${configOf('ent')}' --resume '${TEAM_LIVE}'`));
  assert.ok(existsSync(transcriptOf('ent', TEAM_LIVE)));
});

test('a folder that requires a DPA takes no account without one, confirmed or not', async () => {
  // The folder rule comes first: no confirmation is asked for a move that it refuses anyway.
  const unconfirmed = await api(`/api/sessions/${TEAM_IN_DPA}/continue-on`, { account: 'max' });
  assert.equal(unconfirmed.status, 409);
  assert.equal(unconfirmed.body.confirm, undefined);
  assert.match(unconfirmed.body.error, /requires an account with a DPA/);
  for (const confirmDpaDowngrade of ['true', 1, 'yes']) {
    const loose = await api(`/api/sessions/${PARKED_TEAM}/continue-on`, { account: 'agents', confirmDpaDowngrade });
    assert.equal(loose.body.confirm, 'dpa', String(confirmDpaDowngrade));
  }
  const refused = await api(`/api/sessions/${TEAM_IN_DPA}/continue-on`, { account: 'max', confirmDpaDowngrade: true });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /requires an account with a DPA/);
  assert.ok(alive(TEAM_IN_DPA));
  assert.ok(!existsSync(transcriptOf('max', TEAM_IN_DPA, join(dpa, 'repo'))));
});

test('a session without a transcript stays where it is', async () => {
  const refused = await api(`/api/sessions/${NO_TRANSCRIPT}/continue-on`, { account: 'personal' });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /no transcript of this session/);
  assert.ok(alive(NO_TRANSCRIPT));
});

test('a parked session moves too, and wakes', async () => {
  assert.equal((await api(`/api/sessions/${PARKED}/continue-on`, { account: 'team' })).status, 200);
  await startedWhen((commands) => commands.includes(`cd '${work}' && exec /bin/bash '${CLAUDE_ON}' '${configOf('team')}' --resume '${PARKED}'`));
  assert.ok(existsSync(transcriptOf('team', PARKED)));
  const snapshot = await snapshotWhen((body) => tile(body, PARKED)?.account?.name === 'team');
  assert.notEqual(tile(snapshot, PARKED).status, 'snoozed');
});

test('the StopFailure hook marks a usage limit on the tile, with its reset time, until the session works again', async () => {
  const hook = (input) => spawnSync('/bin/bash', [HOOK], { input: JSON.stringify(input), env: { ...process.env, ROOST_PORT: String(port) }, encoding: 'utf8', timeout: 10_000 });
  const other = hook({ session_id: LIMITED, hook_event_name: 'StopFailure', error: 'server_error', last_assistant_message: 'API Error: 500' });
  assert.deepEqual([other.status, other.stdout], [0, '']);
  assert.equal(tile((await api('/api/sessions?fresh')).body, LIMITED).limit, null);

  const limited = hook({ session_id: LIMITED, hook_event_name: 'StopFailure', error: 'rate_limit', last_assistant_message: "You've hit your limit · resets 3pm (Europe/Amsterdam)" });
  assert.deepEqual([limited.status, limited.stdout], [0, '']);
  let snapshot = await snapshotWhen((body) => tile(body, LIMITED)?.limit);
  assert.equal(tile(snapshot, LIMITED).limit.resets, '3pm (Europe/Amsterdam)');

  // A new turn on the session clears it.
  await wait(5);
  const sleeper = sleeperOf.get(LIMITED);
  writeFileSync(join(configOf('max'), 'sessions', `${sleeper.pid}.json`), JSON.stringify({ pid: sleeper.pid, sessionId: LIMITED, cwd: work, status: 'busy', statusUpdatedAt: Date.now(), kind: 'interactive', entrypoint: 'cli' }));
  snapshot = await snapshotWhen((body) => tile(body, LIMITED) && tile(body, LIMITED).limit === null);
  assert.equal(tile(snapshot, LIMITED).status, 'working');
});

test('the limit mark reads the reset time in either form Claude Code writes, and ends with it', () => {
  assert.deepEqual(limitMark("You've hit your limit · resets 3pm", 1, 'Europe/Amsterdam'), { at: 1, resets: '3pm', resetsAt: Date.parse('1970-01-01T14:00:00Z') });
  assert.deepEqual(limitMark('Claude AI usage limit reached|1767000000', 1), { at: 1, resets: null, resetsAt: 1_767_000_000_000 });
  assert.deepEqual(limitMark('API Error: Rate limit reached', 1), { at: 1, resets: null, resetsAt: null });
  assert.deepEqual(limitMark(undefined, 1), { at: 1, resets: null, resetsAt: null });
  const mark = { at: 100, resets: null, resetsAt: 500 };
  assert.equal(limitHolds(mark, { status: 'idle', statusUpdatedAt: 200 }, 300), true);
  assert.equal(limitHolds(mark, { status: 'busy', statusUpdatedAt: 50 }, 300), true);
  assert.equal(limitHolds(mark, { status: 'busy', statusUpdatedAt: 200 }, 300), false);
  assert.equal(limitHolds(mark, { status: 'idle', statusUpdatedAt: 200 }, 500), false);
});

test('a copy finds a transcript under a shortened folder name, replaces an older copy, and leaves the source alone', async () => {
  const from = join(dir, 'copy-from');
  const to = join(dir, 'copy-to');
  const id = '88888888-cccc-4333-8444-555555555555';
  // Claude Code shortens the folder of a long path: the transcript is found by its id.
  mkdirSync(join(from, 'projects', '-short-name-abc123'), { recursive: true });
  writeFileSync(join(from, 'projects', '-short-name-abc123', `${id}.jsonl`), 'now\n');
  assert.equal(await findTranscript(from, id, `/${'x'.repeat(300)}`), '-short-name-abc123');
  assert.equal(await findTranscript(from, '99999999-cccc-4333-8444-555555555555', work), null);
  mkdirSync(join(to, 'projects', '-short-name-abc123'), { recursive: true });
  writeFileSync(join(to, 'projects', '-short-name-abc123', `${id}.jsonl`), 'older\n');
  await copySession(from, to, '-short-name-abc123', id);
  assert.equal(readFileSync(join(to, 'projects', '-short-name-abc123', `${id}.jsonl`), 'utf8'), 'now\n');
  assert.equal(readFileSync(join(from, 'projects', '-short-name-abc123', `${id}.jsonl`), 'utf8'), 'now\n');
});

/** A source profile with one session's transcript, subagent and file history, under `name` in the test folder. */
function copySource(name, id, folder = '-work') {
  const from = join(dir, name);
  mkdirSync(join(from, 'projects', folder, id, 'subagents'), { recursive: true });
  writeFileSync(join(from, 'projects', folder, `${id}.jsonl`), 'now\n');
  writeFileSync(join(from, 'projects', folder, id, 'subagents', 'agent-a1.jsonl'), 'sub\n');
  mkdirSync(join(from, 'file-history', id), { recursive: true });
  writeFileSync(join(from, 'file-history', id, 'abc@v1'), 'before\n');
  return from;
}

test('a copy replaces only the session’s own older copy, and nothing else in the target', async () => {
  const id = '88888888-dddd-4333-8444-555555555555';
  const other = '99999999-dddd-4333-8444-555555555555';
  const from = copySource('replace-from', id);
  const to = join(dir, 'replace-to');
  mkdirSync(join(to, 'projects', '-work', id, 'subagents'), { recursive: true });
  writeFileSync(join(to, 'projects', '-work', `${id}.jsonl`), 'older\n');
  writeFileSync(join(to, 'projects', '-work', id, 'subagents', 'agent-old.jsonl'), 'old\n');
  writeFileSync(join(to, 'projects', '-work', `${other}.jsonl`), 'another session\n');
  mkdirSync(join(to, 'file-history', other), { recursive: true });
  writeFileSync(join(to, 'file-history', other, 'x@v1'), 'theirs\n');
  await copySession(from, to, '-work', id);
  assert.equal(readFileSync(join(to, 'projects', '-work', `${id}.jsonl`), 'utf8'), 'now\n');
  // The older copy's subagent is gone: the folder is the source's as it is now.
  assert.deepEqual(execFileSync('ls', [join(to, 'projects', '-work', id, 'subagents')]).toString().trim().split('\n'), ['agent-a1.jsonl']);
  assert.equal(readFileSync(join(to, 'file-history', id, 'abc@v1'), 'utf8'), 'before\n');
  assert.equal(readFileSync(join(to, 'projects', '-work', `${other}.jsonl`), 'utf8'), 'another session\n');
  assert.equal(readFileSync(join(to, 'file-history', other, 'x@v1'), 'utf8'), 'theirs\n');
  // No temporary name is left.
  assert.deepEqual(execFileSync('ls', ['-A', join(to, 'projects', '-work')]).toString().trim().split('\n').sort(), [id, `${id}.jsonl`, `${other}.jsonl`].sort());
});

test('a link in the source stops the copy before the target gets a transcript', async () => {
  const outside = join(dir, 'outside.txt');
  writeFileSync(outside, 'not the profile\n');
  for (const [name, plant] of [
    ['link-sub', (from, id) => symlinkSync(outside, join(from, 'projects', '-work', id, 'subagents', 'agent-link.jsonl'))],
    ['link-history', (from, id) => symlinkSync(join(dir), join(from, 'file-history', id, 'dir-link'))],
    ['link-transcript', (from, id) => { rmSync(join(from, 'projects', '-work', `${id}.jsonl`)); symlinkSync(outside, join(from, 'projects', '-work', `${id}.jsonl`)); }],
    ['link-folder', (from, id) => { rmSync(join(from, 'file-history', id), { recursive: true }); symlinkSync(join(dir), join(from, 'file-history', id)); }],
  ]) {
    const id = '88888888-eeee-4333-8444-555555555555';
    const from = copySource(`${name}-from`, id);
    plant(from, id);
    const to = join(dir, `${name}-to`);
    await assert.rejects(copySession(from, to, '-work', id), /is a link/, name);
    assert.ok(!existsSync(join(to, 'projects', '-work', `${id}.jsonl`)), name);
    assert.ok(!existsSync(join(to, 'projects', '-work', id)), name);
    // Nothing is left under a temporary name either.
    assert.deepEqual(existsSync(join(to, 'projects', '-work')) ? execFileSync('ls', ['-A', join(to, 'projects', '-work')]).toString().trim() : '', '', name);
  }
});

test('a copy takes only a session id and a project folder name, never a path', async () => {
  const from = copySource('path-from', '88888888-ffff-4333-8444-555555555555');
  await assert.rejects(copySession(from, join(dir, 'path-to'), '-work', '../../x'), /not a session id/);
  await assert.rejects(copySession(from, join(dir, 'path-to'), '../-work', '88888888-ffff-4333-8444-555555555555'), /not a session id/);
  assert.equal(await findTranscript(from, '../x', work), null);
});

test('a reset time in Claude Code’s words is a moment in its zone, Amsterdam in winter and summer', () => {
  const iso = (at) => at && new Date(at).toISOString();
  const winter = Date.parse('2026-12-21T10:00:00Z');
  assert.equal(iso(resetTime('3pm (Europe/Amsterdam)', winter)), '2026-12-21T14:00:00.000Z');
  assert.equal(iso(resetTime('3pm (Europe/Amsterdam)', Date.parse('2026-07-01T10:00:00Z'))), '2026-07-01T13:00:00.000Z');
  // A time that has passed today is tomorrow's.
  assert.equal(iso(resetTime('9:30am (Europe/Amsterdam)', winter)), '2026-12-22T08:30:00.000Z');
  assert.equal(iso(resetTime('12am (Europe/Amsterdam)', winter)), '2026-12-21T23:00:00.000Z');
  assert.equal(iso(resetTime('Dec 24, 5pm (Europe/Amsterdam)', winter)), '2026-12-24T16:00:00.000Z');
  assert.equal(iso(resetTime('Jan 2 at 5pm (America/New_York)', Date.parse('2026-12-30T10:00:00Z'))), '2027-01-02T22:00:00.000Z');
  // Without a zone, the Mac's.
  assert.equal(iso(resetTime('3pm', winter, 'Europe/Amsterdam')), '2026-12-21T14:00:00.000Z');
  for (const words of ['3pm (Mars/Base)', 'soon', '13pm', 'Foo 3, 3pm']) assert.equal(resetTime(words, winter), null, words);
  assert.equal(limitMark("You've hit your limit · resets 3pm (Europe/Amsterdam)", winter).resetsAt, Date.parse('2026-12-21T14:00:00Z'));
});

test('a session in the middle of a turn is not stopped: the user ends the turn first', async () => {
  const refused = await api(`/api/sessions/${BUSY}/continue-on`, { account: 'personal' });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /middle of a turn/);
  assert.ok(alive(BUSY));
  assert.ok(!existsSync(transcriptOf('personal', BUSY)));
});

test('two moves of one session at once: one moves it, the other is refused', async () => {
  const answers = await Promise.all([api(`/api/sessions/${TWICE}/continue-on`, { account: 'personal' }), api(`/api/sessions/${TWICE}/continue-on`, { account: 'agents' })]);
  assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 409], JSON.stringify(answers.map(({ body }) => body.error)));
  const [moved] = answers.filter(({ status }) => status === 200);
  assert.ok(await stopped(TWICE));
  const to = moved === answers[0] ? 'personal' : 'agents';
  assert.ok(existsSync(transcriptOf(to, TWICE)));
  assert.ok(!existsSync(transcriptOf(to === 'personal' ? 'agents' : 'personal', TWICE)));
});

test('a copy that fails brings the session back on its own account, and the target has no transcript', async () => {
  const failed = await api(`/api/sessions/${LINKED}/continue-on`, { account: 'personal' });
  assert.equal(failed.status, 500);
  assert.match(failed.body.error, /is a link .*so it resumed it on max/);
  assert.ok(await stopped(LINKED));
  await startedWhen((commands) => commands.includes(`cd '${work}' && exec /bin/bash '${CLAUDE_ON}' '${configOf('max')}' --resume '${LINKED}'`));
  assert.ok(!existsSync(transcriptOf('personal', LINKED)));
  assert.ok(!existsSync(join(configOf('personal'), 'projects', projectFolder(work), LINKED)));
  const snapshot = await snapshotWhen((body) => tile(body, LINKED)?.parked);
  assert.equal(tile(snapshot, LINKED).account.name, 'max');
});
