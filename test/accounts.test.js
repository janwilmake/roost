// Accounts: the Claude Code profiles in a temporary home, end to end through a headless server on a spare port. The
// home has personal (~/.claude), a Team profile, a Max profile, a profile with only a sessions folder, and folders that
// are no profile. Sessions are `sleep` processes that fake session files name. A fake `screen` first on PATH records
// what the server would start, so no Claude starts.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { loginCommand } from '../src/adapters/terminal-app.js';
import { claudeCommand, dpaMark, dpaMarkOf, installHooks, listProfiles, refusal, uninstallHooks } from '../src/accounts.js';

const MINE = '11111111-aaaa-4333-8444-555555555555';
const TEAM = '22222222-aaaa-4333-8444-555555555555';
const MAX = '33333333-aaaa-4333-8444-555555555555';
const PARKED_TEAM = '44444444-aaaa-4333-8444-555555555555';
const PARKED_MAX = '55555555-aaaa-4333-8444-555555555555';
const TEAM_ORG = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
const MAX_ORG = 'abcdef01-2345-6789-abcd-ef0123456789';
const CLAUDE_ON = fileURLToPath(new URL('../bin/claude-on.sh', import.meta.url));

let dir;
let home;
let work;
let dpa;
let port;
let server;
let screenLog;
const sleepers = [];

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

function session(folder, sessionId, cwd = work) {
  const sleeper = spawn('sleep', ['300'], { stdio: 'ignore' });
  sleepers.push(sleeper);
  writeFileSync(join(folder, 'sessions', `${sleeper.pid}.json`), JSON.stringify({ pid: sleeper.pid, sessionId, cwd, status: 'idle', statusUpdatedAt: Date.now(), kind: 'interactive', entrypoint: 'cli' }));
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'roost-accounts-'));
  home = join(dir, 'home');
  work = join(dir, 'work');
  dpa = join(dir, 'customer');
  for (const folder of [join(home, '.claude', 'sessions'), work, join(dpa, 'repo'), join(dir, 'roost'), join(dir, 'bin')]) mkdirSync(folder, { recursive: true });
  profile('team', `${TEAM_ORG} team\n`);
  profile('max', `${MAX_ORG} max\n`);
  profile('agents');
  // No pin and no sessions folder, a file, and Claude's own .claude.json: none is a profile.
  mkdirSync(join(home, '.claude-empty'));
  writeFileSync(join(home, '.claude-file'), '');
  writeFileSync(join(home, '.claude.json'), '{}');
  // A name claude-team-proxy would not take is no profile either.
  mkdirSync(join(home, '.claude-Odd_Name', 'sessions'), { recursive: true });

  session(join(home, '.claude'), MINE);
  session(join(home, '.claude-team'), TEAM);
  session(join(home, '.claude-max'), MAX);

  // A Team session and a Max one that Roost parked; the Max one is in a folder that requires a DPA.
  const parked = (cwd, account) => ({ parked: { cwd, account, args: [], rearm: false, since: Date.now(), at: Date.now() }, seenTitle: account });
  writeFileSync(join(dir, 'roost', 'state.json'), JSON.stringify({ order: [], topics: [], sessions: { [PARKED_TEAM]: parked(work, 'team'), [PARKED_MAX]: parked(join(dpa, 'repo'), 'max') }, dpaFolders: [dpa] }));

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
      ROOST_HOME: join(dir, 'roost'),
      ROOST_HISTORY_FILE: join(dir, 'history.jsonl'),
      ROOST_PORT: String(port),
      ROOST_HEADLESS: '1',
      ROOST_BROWSER: '0',
      ROOST_CLOUD: 'http://127.0.0.1:9',
      ROOST_DESKTOP_DIR: join(dir, 'no-desktop'),
      ROOST_T3_DIR: join(dir, 'no-t3'),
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
    profiles.map(({ name, dir: folder, org, plan, dpa: hasDpa }) => ({ name, folder, org, plan, dpa: hasDpa })),
    [
      { name: 'personal', folder: null, org: null, plan: null, dpa: false },
      { name: 'agents', folder: join(home, '.claude-agents'), org: null, plan: null, dpa: false },
      { name: 'max', folder: join(home, '.claude-max'), org: MAX_ORG, plan: 'max', dpa: false },
      { name: 'team', folder: join(home, '.claude-team'), org: TEAM_ORG, plan: 'team', dpa: true },
    ],
  );
  assert.equal(profiles[0].sessions, join(home, '.claude', 'sessions'));
  // A test that names only its own sessions folder reads no other profile.
  assert.deepEqual((await listProfiles({ home: null, personalSessions: '/x/sessions' })).map(({ name, sessions }) => [name, sessions]), [['personal', '/x/sessions']]);
});

test('every tile names its account, from the profile whose sessions folder holds its session file', async () => {
  const snapshot = await snapshotWhen((body) => tile(body, MINE) && tile(body, TEAM) && tile(body, MAX));
  assert.deepEqual(tile(snapshot, MINE).account, { name: 'personal', dpa: false });
  assert.deepEqual(tile(snapshot, TEAM).account, { name: 'team', dpa: true });
  assert.deepEqual(tile(snapshot, MAX).account, { name: 'max', dpa: false });
  assert.deepEqual(snapshot.accounts, [
    { name: 'personal', org: null, plan: null, dpa: false },
    { name: 'agents', org: null, plan: null, dpa: false },
    { name: 'max', org: 'abcdef01', plan: 'max', dpa: false },
    { name: 'team', org: '0f1e2d3c', plan: 'team', dpa: true },
  ]);
  assert.deepEqual(snapshot.dpaFolders, [dpa]);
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
  assert.deepEqual(tile(snapshot, PARKED_MAX).account, { name: 'max', dpa: false });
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
