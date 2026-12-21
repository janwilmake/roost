// The Codex adapter and its hooks: the parts, then the real hook under a fake Codex process, then the server end to end,
// headless, on a spare port, with a temporary HOME, ROOST_HOME and CODEX_HOME, a fake state database of the Codex app and
// a fake `open` and Terminal (test/fixtures). Nothing here runs Codex or touches ~/.codex.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { codexProcess, entrypointOf, HOOK_EVENTS, installCodexHooks, nextFile, runHook, uninstallCodexHooks } from '../src/codex.js';
import { appEntry, createCodex, parseThread, readThreads, RECENT_MS, threadUrl } from '../src/adapters/codex.js';
import { parseProcesses } from '../src/sessions.js';
import { startCommand } from '../src/adapters/codex-app.js';

const thread = (digit) => `${digit.repeat(8)}-b33d-7c82-bed6-152cb4d12168`;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The app-server of the Codex app, as `ps` shows it on a Mac with ChatGPT 26.1215.
const APP_SERVER = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex -c features.code_mode_host=true app-server --analytics-default-enabled';
const LSTART = 'Mon Dec 21 13:00:00 2026';
const STARTED = new Date(LSTART).getTime();

/** `ps` output: [pid, ppid, tty, command] rows, each started at LSTART. */
const ps = (rows) => rows.map(([pid, ppid, tty, command]) => `${pid} ${ppid} ${tty} ${LSTART} ${command}`).join('\n');

// --- parts ---

test('entrypointOf tells the CLI, the app, an editor and a headless run apart', () => {
  assert.equal(entrypointOf(APP_SERVER), 'app');
  assert.equal(entrypointOf('/Applications/Codex.app/Contents/Resources/codex app-server'), 'app');
  assert.equal(entrypointOf('/Users/me/.vscode/extensions/openai.chatgpt-26.1-darwin-arm64/bin/macos-aarch64/codex app-server'), 'ide');
  assert.equal(entrypointOf('/opt/homebrew/bin/codex'), 'cli');
  assert.equal(entrypointOf('/opt/homebrew/bin/codex --model o3 resume 01a29888'), 'cli');
  // A prompt that names a subcommand is still a prompt.
  assert.equal(entrypointOf('codex fix the app-server'), 'cli');
  assert.equal(entrypointOf('codex -c model=o3 exec "run the tests"'), 'exec');
  assert.equal(entrypointOf('codex e hi'), 'exec');
  assert.equal(entrypointOf('/usr/local/bin/codex-aarch64-apple-darwin'), 'cli');
});

test('codexProcess finds the Codex that runs the hook, past any shell, and nothing else', () => {
  const processes = parseProcesses(ps([
    [100, 1, 'ttys004', '-zsh'],
    [200, 100, 'ttys004', '/opt/homebrew/bin/codex'],
    [300, 200, '??', '/bin/zsh -lc "/node" "/roost/bin/codex-hook.js"'],
    // npm's codex: node runs its wrapper, which runs the native codex; a shell Roost does not know.
    [400, 100, 'ttys005', 'node /usr/local/bin/codex'],
    [410, 400, 'ttys005', '/usr/local/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/codex/codex-aarch64-apple-darwin'],
    [420, 410, '??', '/opt/homebrew/bin/nu -c hook'],
    // A hook run by hand, not by Codex.
    [500, 100, 'ttys004', '/opt/homebrew/bin/nu'],
  ]));
  assert.equal(codexProcess(processes, 300).pid, 200);
  assert.equal(codexProcess(processes, 200).pid, 200);
  assert.equal(codexProcess(processes, 420).pid, 410);
  assert.equal(codexProcess(processes, 500), null);
  assert.equal(codexProcess(processes, 999), null);
});

test('nextFile: a prompt is busy and names the thread, a permission request waits, a tool or the end of a turn moves on', () => {
  const proc = { pid: 200, startedMs: STARTED, entrypoint: 'cli' };
  const event = (hook_event_name, extra = {}) => ({ session_id: thread('1'), cwd: '/work', hook_event_name, ...extra });
  let file = nextFile(event('SessionStart', { source: 'startup' }), null, proc, 1);
  assert.deepEqual(file, { agent: 'codex', pid: 200, sessionId: thread('1'), cwd: '/work', startedAt: STARTED, entrypoint: 'cli', name: null, status: 'idle', statusUpdatedAt: 1, waitingFor: null });
  file = nextFile(event('UserPromptSubmit', { prompt: '  Fix the login bug\nin the app' }), file, proc, 2);
  assert.deepEqual([file.status, file.statusUpdatedAt, file.name], ['busy', 2, 'Fix the login bug']);
  file = nextFile(event('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'rm -rf build' } }), file, proc, 3);
  assert.deepEqual([file.status, file.waitingFor], ['waiting', 'approve Bash']);
  file = nextFile(event('PostToolUse', { tool_name: 'Bash' }), file, proc, 4);
  assert.deepEqual([file.status, file.statusUpdatedAt, file.waitingFor], ['busy', 4, null]);
  assert.equal(nextFile(event('PostToolUse'), file, proc, 5).statusUpdatedAt, 4);
  // A compaction starts the thread again mid-turn: it stays busy.
  assert.equal(nextFile(event('SessionStart', { source: 'compact' }), file, proc, 6).status, 'busy');
  // The second prompt keeps the first one's name.
  assert.equal(nextFile(event('UserPromptSubmit', { prompt: 'and now the tests' }), file, proc, 7).name, 'Fix the login bug');
  file = nextFile(event('Stop', { stop_hook_active: false }), file, proc, 8);
  assert.deepEqual([file.status, file.statusUpdatedAt], ['idle', 8]);
  assert.deepEqual(nextFile(event('Interrupt'), { ...file, status: 'busy' }, proc, 9).status, 'idle');
  assert.equal(nextFile(event('SessionEnd'), file, proc, 10), null);
  // A subagent's prompt comes with its root thread's id: it neither names nor wakes the thread.
  const idle = nextFile(event('SessionStart', { source: 'startup' }), null, proc, 1);
  assert.deepEqual(nextFile(event('UserPromptSubmit', { prompt: 'Review the diff', agent_id: thread('5'), agent_type: 'reviewer' }), idle, proc, 2), idle);
  // `codex resume` in a new process starts idle, under the name it had.
  const resumed = nextFile(event('SessionStart', { source: 'resume' }), { ...file, status: 'busy' }, { ...proc, pid: 201 }, 11);
  assert.deepEqual([resumed.pid, resumed.status, resumed.name], [201, 'idle', 'Fix the login bug']);
});

test('runHook writes one file per thread, replaces the earlier thread of a CLI process, drops dead ones, and removes it at the end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-codex-hook-'));
  try {
    const alive = process.pid;
    const psOutput = ps([[alive, 1, 'ttys004', '/opt/homebrew/bin/codex'], [300, alive, '??', '/bin/zsh -lc hook'], [process.ppid, 1, '??', '/usr/bin/other']]);
    const run = (hook_event_name, id, extra = {}) => runHook(JSON.stringify({ session_id: id, cwd: '/work', hook_event_name, ...extra }), { dir, hookPid: 300, psOutput, now: 5 });
    writeFileSync(join(dir, `${thread('9')}.json`), JSON.stringify({ agent: 'codex', pid: 2 ** 22 + 7, sessionId: thread('9') }));
    // A crash left this file, and its pid now belongs to a process that started later.
    writeFileSync(join(dir, `${thread('8')}.json`), JSON.stringify({ agent: 'codex', pid: process.ppid, sessionId: thread('8'), startedAt: STARTED - 3600_000, entrypoint: 'app' }));
    writeFileSync(join(dir, 'notes.txt'), 'kept');
    await run('SessionStart', thread('1'), { source: 'startup' });
    await run('UserPromptSubmit', thread('1'), { prompt: 'hi' });
    const file = JSON.parse(readFileSync(join(dir, `${thread('1')}.json`), 'utf8'));
    assert.deepEqual([file.pid, file.status, file.entrypoint, file.startedAt, file.name], [alive, 'busy', 'cli', STARTED, 'hi']);
    assert.deepEqual(readdirSync(dir).sort(), [`${thread('1')}.json`, 'notes.txt']);
    // /new in the same terminal: the new thread replaces the old one.
    await run('SessionStart', thread('2'), { source: 'startup' });
    assert.deepEqual(readdirSync(dir).sort(), [`${thread('2')}.json`, 'notes.txt']);
    // Bad input writes nothing.
    await runHook('not json', { dir, hookPid: 300, psOutput });
    await runHook(JSON.stringify({ session_id: '../../etc/x', hook_event_name: 'Stop' }), { dir, hookPid: 300, psOutput });
    await run('SessionEnd', thread('2'), { reason: 'other' });
    assert.deepEqual(readdirSync(dir), ['notes.txt']);
    // An app-server holds many threads at once.
    const app = ps([[alive, 1, '??', APP_SERVER], [300, alive, '??', '/bin/zsh -lc hook']]);
    for (const id of [thread('3'), thread('4')]) await runHook(JSON.stringify({ session_id: id, cwd: '/work', hook_event_name: 'SessionStart' }), { dir, hookPid: 300, psOutput: app });
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.json')).length, 2);
    assert.equal(JSON.parse(readFileSync(join(dir, `${thread('3')}.json`), 'utf8')).entrypoint, 'app');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('install-hooks adds one Roost hook per event, keeps the rest, and is safe to run again', async () => {
  const home = mkdtempSync(join(tmpdir(), 'roost-codex-home-'));
  try {
    const env = { ROOST_HOME: join(home, '.roost') };
    const codex = join(home, '.codex');
    mkdirSync(codex);
    const mine = { matcher: 'Bash', hooks: [{ type: 'command', command: 'my-policy.sh' }] };
    writeFileSync(join(codex, 'hooks.json'), JSON.stringify({ description: 'mine', hooks: { PreToolUse: [mine], Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } }));
    writeFileSync(join(codex, 'config.toml'), 'model = "o3"\n');
    const first = await installCodexHooks('/Applications/Roost.app/Contents/Resources/server', '/node', { home, env });
    const again = await installCodexHooks('/Applications/Roost.app/Contents/Resources/server', '/node', { home, env });
    assert.match(first[0], /^Added Roost's hooks to .*hooks\.json \(the old file is hooks\.json\.before-roost\)\. roost codex uninstall-hooks removes them\.$/);
    assert.match(again[0], /^Kept Roost's hooks/);
    assert.match(first.at(-1), /\/hooks/);
    const config = JSON.parse(readFileSync(join(codex, 'hooks.json'), 'utf8'));
    assert.equal(config.description, 'mine');
    assert.deepEqual(config.hooks.PreToolUse, [mine]);
    assert.deepEqual(Object.keys(config.hooks).sort(), ['PreToolUse', ...Object.keys(HOOK_EVENTS)].sort());
    for (const [event, timeout] of Object.entries(HOOK_EVENTS)) {
      const ours = config.hooks[event].flatMap(({ hooks }) => hooks).filter(({ command }) => command.includes('codex-hook.js'));
      assert.deepEqual(ours, [{ type: 'command', command: "'/node' '/Applications/Roost.app/Contents/Resources/server/bin/codex-hook.js'", timeout }], event);
    }
    assert.equal(config.hooks.Stop[0].hooks[0].command, 'say done');
    assert.equal(JSON.parse(readFileSync(join(codex, 'hooks.json.before-roost'), 'utf8')).description, 'mine');
    assert.equal(readFileSync(join(codex, 'config.toml'), 'utf8'), 'model = "o3"\n');
    assert.ok(existsSync(join(home, '.roost', 'codex-sessions')));
    // A clone elsewhere: the same hooks get its command.
    await installCodexHooks('/Users/me/roost', '/opt/node', { home, env });
    const moved = JSON.parse(readFileSync(join(codex, 'hooks.json'), 'utf8'));
    assert.equal(moved.hooks.SessionStart.length, 1);
    assert.equal(moved.hooks.SessionStart[0].hooks[0].command, "'/opt/node' '/Users/me/roost/bin/codex-hook.js'");
    // The backup is still the file from before Roost.
    assert.equal(JSON.parse(readFileSync(join(codex, 'hooks.json.before-roost'), 'utf8')).hooks.SessionStart, undefined);
    // Hooks turned off, or hooks in config.toml too: it says so.
    writeFileSync(join(codex, 'config.toml'), '[features]\nhooks = false\n\n[[hooks.Stop]]\n');
    const warned = await installCodexHooks('/Users/me/roost', '/opt/node', { home, env });
    assert.ok(warned.some((line) => line.startsWith('Hooks are off')));
    assert.ok(warned.some((line) => line.startsWith('config.toml has hooks too')));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install-hooks makes hooks.json in a new CODEX_HOME', async () => {
  const home = mkdtempSync(join(tmpdir(), 'roost-codex-home-'));
  try {
    const done = await installCodexHooks('/r', '/node', { home, env: { CODEX_HOME: join(home, 'elsewhere'), ROOST_CODEX_DIR: join(home, 'sessions') } });
    assert.match(done[0], /^Added Roost's hooks to .*elsewhere\/hooks\.json\. roost codex uninstall-hooks removes them\.$/);
    assert.equal(Object.keys(JSON.parse(readFileSync(join(home, 'elsewhere', 'hooks.json'), 'utf8')).hooks).length, Object.keys(HOOK_EVENTS).length);
    assert.ok(existsSync(join(home, 'sessions')));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install-hooks quotes a path with spaces, quotes and $(), and writes through a symlinked hooks.json', async () => {
  const home = mkdtempSync(join(tmpdir(), 'roost-codex-home-'));
  try {
    const env = { ROOST_HOME: join(home, '.roost') };
    mkdirSync(join(home, '.codex'));
    mkdirSync(join(home, 'dotfiles'));
    writeFileSync(join(home, 'dotfiles', 'hooks.json'), '{"hooks":{}}');
    symlinkSync(join(home, 'dotfiles', 'hooks.json'), join(home, '.codex', 'hooks.json'));
    const root = join(home, "it's $(touch pwned) `x` \\ here");
    await installCodexHooks(root, '/node', { home, env });
    const { command } = JSON.parse(readFileSync(join(home, 'dotfiles', 'hooks.json'), 'utf8')).hooks.Stop[0].hooks[0];
    // The shell reads back exactly the two paths, and runs nothing else.
    const words = execFileSync('/bin/sh', ['-c', `printf '%s\\n' ${command}`], { cwd: home, encoding: 'utf8' }).split('\n');
    assert.deepEqual(words.slice(0, 2), ['/node', join(root, 'bin', 'codex-hook.js')]);
    assert.equal(existsSync(join(home, 'pwned')), false);
    assert.ok(readdirSync(join(home, '.codex')).includes('hooks.json'));
    assert.equal(realpathSync(join(home, '.codex', 'hooks.json')), realpathSync(join(home, 'dotfiles', 'hooks.json')));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install-hooks refuses a hooks.json that is no JSON or not in Codex\'s shape, and leaves it as it is', async () => {
  const home = mkdtempSync(join(tmpdir(), 'roost-codex-home-'));
  try {
    const env = { ROOST_HOME: join(home, '.roost') };
    mkdirSync(join(home, '.codex'));
    for (const bad of ['{"hooks": {', 'null', '[]', '{"hooks": []}', '{"hooks": {"Stop": {"hooks": []}}}', '{"hooks": {"Stop": ["x"]}}']) {
      writeFileSync(join(home, '.codex', 'hooks.json'), bad);
      await assert.rejects(installCodexHooks('/r', '/node', { home, env }), /Roost left it as it is/, bad);
      await assert.rejects(uninstallCodexHooks({ home, env }), /Roost left it as it is/, bad);
      assert.equal(readFileSync(join(home, '.codex', 'hooks.json'), 'utf8'), bad);
    }
    assert.deepEqual(readdirSync(join(home, '.codex')), ['hooks.json']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('uninstall-hooks removes only Roost\'s hooks, and install then uninstall gives back the user\'s hooks', async () => {
  const home = mkdtempSync(join(tmpdir(), 'roost-codex-home-'));
  try {
    const env = { ROOST_HOME: join(home, '.roost') };
    mkdirSync(join(home, '.codex'));
    const file = join(home, '.codex', 'hooks.json');
    const user = { description: 'mine', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-policy.sh' }] }], Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } };
    writeFileSync(file, JSON.stringify(user));
    await installCodexHooks('/r', '/node', { home, env });
    // A Roost hook that shares a group with the user's hook.
    const installed = JSON.parse(readFileSync(file, 'utf8'));
    installed.hooks.Stop[0].hooks.push({ type: 'command', command: "'/node' '/old/bin/codex-hook.js'" });
    writeFileSync(file, JSON.stringify(installed));
    assert.deepEqual(await uninstallCodexHooks({ home, env }), [`Removed Roost's hooks from ${file}.`]);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), user);
    assert.deepEqual(await uninstallCodexHooks({ home, env }), [`${file} has no Roost hooks.`]);
    assert.match((await uninstallCodexHooks({ home, env: { CODEX_HOME: join(home, 'none') } }))[0], /nothing to remove/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('+ starts codex in a folder whose name has quotes, $(), backquotes and backslashes, and runs nothing else', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'roost-codex-start-')));
  try {
    const folder = join(dir, `it's $(touch pwned) \`touch pwned\` \\ "q"`);
    mkdirSync(folder);
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'codex'), '#!/bin/sh\npwd\n', { mode: 0o755 });
    const out = execFileSync('/bin/sh', ['-c', startCommand(folder)], { cwd: dir, env: { PATH: `${join(dir, 'bin')}:/usr/bin:/bin` }, encoding: 'utf8' });
    assert.equal(out, `${folder}\n`);
    assert.equal(existsSync(join(dir, 'pwned')), false);
    assert.equal(startCommand(null), 'codex');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('only a thread id makes a codex:// link; a thread in the app\'s own folder has no folder', () => {
  assert.equal(threadUrl(thread('1')), `codex://threads/${thread('1')}`);
  for (const bad of ['thr_123', `${thread('1')}&x`, `../${thread('1')}`, thread('1').toUpperCase(), null, 7]) assert.equal(threadUrl(bad), null, String(bad));
  const scratch = '/Users/me/Documents/Codex';
  assert.deepEqual(parseThread({ id: thread('1'), cwd: `${scratch}/2026-12-21/jeje`, name: null, title: ' Fix it ', updatedAt: 9 }, scratch), { id: thread('1'), cwd: null, title: 'Fix it', updatedAt: 9 });
  assert.equal(parseThread({ id: thread('1'), cwd: '/Users/me/project', name: 'Named', title: 'Fix it', updatedAt: 9 }, scratch).title, 'Named');
  assert.equal(parseThread({ id: 'x', cwd: '/' }, scratch), null);
  const entry = appEntry(parseThread({ id: thread('1'), cwd: '/Users/me/project', title: 'T', updatedAt: 9 }, scratch), null);
  assert.deepEqual(
    { id: entry.id, pid: entry.file.pid, status: entry.file.status, since: entry.file.statusUpdatedAt, handle: entry.handle, icon: entry.icon, openable: entry.openable, quittable: entry.quittable, parkable: entry.parkable },
    { id: thread('1'), pid: null, status: 'idle', since: 9, handle: { threadId: thread('1') }, icon: 'openai', openable: true, quittable: false, parkable: false },
  );
});

/** A state database as the Codex app keeps it: the `threads` columns Roost reads, and a few it does not. */
function stateDatabase(file, rows) {
  const value = (v) => (v === null ? 'null' : typeof v === 'number' ? String(v) : `'${String(v).replaceAll("'", "''")}'`);
  const sql = [
    'create table threads (id text primary key, rollout_path text not null, created_at integer not null, updated_at integer not null, source text not null, cwd text not null, title text not null, archived integer not null default 0, updated_at_ms integer, name text, originator text, first_user_message text not null default \'\');',
    ...rows.map((row) => `insert into threads (id, rollout_path, created_at, updated_at, source, cwd, title, archived, updated_at_ms, name, originator) values (${[row.id, `sessions/x/rollout-${row.id}.jsonl`, 1, Math.floor(row.at / 1000), row.source ?? 'vscode', row.cwd, row.title ?? '', row.archived ?? 0, row.at, row.name ?? null, row.originator ?? 'Codex Desktop'].map(value).join(', ')});`),
  ].join('\n');
  execFileSync('/usr/bin/sqlite3', [file], { input: sql });
}

test('readThreads reads the app\'s threads that are not archived, read-only; a file that is no state database reads as none', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-codex-state-'));
  try {
    const file = join(dir, 'state 5.sqlite');
    stateDatabase(file, [
      { id: thread('1'), cwd: '/work', title: 'App one', at: 1000 },
      { id: thread('2'), cwd: '/work', title: 'Archived', at: 1000, archived: 1 },
      { id: thread('3'), cwd: '/work', title: 'From the CLI', at: 1000, source: 'cli', originator: 'codex_cli_rs' },
      { id: thread('4'), cwd: '/work', title: 'A subagent', at: 1000, source: '{"subagent":{"thread_spawn":{"depth":1}}}' },
    ]);
    assert.deepEqual(await readThreads(file), [{ id: thread('1'), cwd: '/work', name: null, title: 'App one', updatedAt: 1000 }]);
    writeFileSync(join(dir, 'other.sqlite'), 'not a database');
    assert.equal(await readThreads(join(dir, 'other.sqlite')), null);
    assert.equal(await readThreads(join(dir, 'missing.sqlite')), null);
    // In WAL mode with the app closed there is no -wal file, and read-only the database opens only as it is.
    const closed = join(dir, 'state_6.sqlite');
    stateDatabase(closed, [{ id: thread('1'), cwd: '/work', title: 'App one', at: 1000 }]);
    execFileSync('/usr/bin/sqlite3', [closed, 'pragma journal_mode=wal;']);
    for (const name of readdirSync(dir).filter((candidate) => /^state_6\.sqlite-(wal|shm)$/.test(candidate))) rmSync(join(dir, name));
    assert.equal((await readThreads(closed, false))?.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('codex list: CLI threads where Terminal shows them, the app\'s recent threads, its running ones with their status', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-codex-list-'));
  try {
    const sessions = join(dir, 'codex-sessions');
    const home = join(dir, '.codex');
    mkdirSync(sessions);
    mkdirSync(home);
    writeFileSync(join(home, 'state_4.sqlite'), '');
    writeFileSync(join(home, 'state_5.sqlite'), '');
    const now = Date.now();
    const live = (id, pid, entrypoint, extra = {}) =>
      writeFileSync(join(sessions, `${id}.json`), JSON.stringify({ agent: 'codex', pid, sessionId: id, cwd: '/work', startedAt: STARTED, entrypoint, name: null, status: 'busy', statusUpdatedAt: now, waitingFor: null, ...extra }));
    live(thread('1'), 200, 'cli');
    live(thread('2'), 210, 'cli');
    live(thread('3'), 300, 'app', { status: 'waiting', waitingFor: 'approve Bash' });
    live(thread('6'), 300, 'app', { name: 'Not in the database yet' });
    live(thread('7'), 400, 'ide');
    live(thread('8'), 500, 'exec');
    // Ended: its pid is gone.
    live(thread('9'), 999, 'cli');
    const processes = parseProcesses(ps([
      [200, 100, 'ttys004', '/opt/homebrew/bin/codex'],
      [210, 110, 'ttys009', '/opt/homebrew/bin/codex'],
      [110, 105, 'ttys009', '/bin/bash'],
      [105, 1, '??', 'SCREEN -dmS agent-1 bash'],
      [300, 1, '??', APP_SERVER],
      [400, 1, '??', 'codex app-server'],
      [500, 1, '??', 'codex exec hi'],
    ]));
    const reads = [];
    const rows = [
      { id: thread('3'), cwd: '/Users/me/project', name: 'Waiting one', title: '', updatedAt: now - 1000 },
      { id: thread('4'), cwd: '/Users/me/Documents/Codex/2026-12-21/jeje', name: null, title: 'Idle one', updatedAt: now - 60_000 },
      { id: thread('5'), cwd: '/Users/me/project', name: 'Old one', title: '', updatedAt: now - RECENT_MS - 1000 },
      // Resumed in a terminal: the CLI tile wins.
      { id: thread('1'), cwd: '/work', name: 'Also in the app', title: '', updatedAt: now },
    ];
    const tab = { windowId: 1, index: 2, tty: 'ttys004', selected: true, windowFront: true, title: 'codex' };
    const main = { tabs: async ({ fresh }) => ({ terminalFront: fresh, tabs: [tab] }) };
    const codex = createCodex({ main, dir: sessions, codexHome: home, scratch: '/Users/me/Documents/Codex', app: {}, read: async (file) => (reads.push(file), rows) });
    const { entries } = await codex.list(Promise.resolve({ claude: [], processes }), { fresh: true });
    const byId = Object.fromEntries(entries.map((entry) => [entry.id, entry]));
    assert.deepEqual(Object.keys(byId).sort(), [thread('1'), thread('2'), thread('3'), thread('4'), thread('6')]);
    const pick = ({ adapter, handle, title, screenName, openable, front, icon, ownWindow, parkable, quittable, file }) => ({ adapter, handle, title, screenName, openable, front, icon, ownWindow, parkable, quittable, pid: file.pid, status: file.status, cwd: file.cwd });
    assert.deepEqual(pick(byId[thread('1')]), { adapter: 'codex', handle: { tab, screenName: null, jobId: null, tmux: null }, title: 'codex', screenName: null, openable: true, front: 'active', icon: 'openai', ownWindow: false, parkable: false, quittable: true, pid: 200, status: 'busy', cwd: '/work' });
    assert.deepEqual(pick(byId[thread('2')]), { adapter: 'codex', handle: { tab: null, screenName: 'agent-1', jobId: null, tmux: null }, title: '', screenName: 'agent-1', openable: true, front: null, icon: 'openai', ownWindow: false, parkable: false, quittable: true, pid: 210, status: 'busy', cwd: '/work' });
    assert.deepEqual([byId[thread('3')].title, byId[thread('3')].file.pid, byId[thread('3')].file.status, byId[thread('3')].file.waitingFor, byId[thread('3')].file.cwd], ['Waiting one', 300, 'waiting', 'approve Bash', '/Users/me/project']);
    assert.deepEqual([byId[thread('4')].title, byId[thread('4')].file.pid, byId[thread('4')].file.status, byId[thread('4')].file.statusUpdatedAt, byId[thread('4')].file.cwd], ['Idle one', null, 'idle', now - 60_000, null]);
    assert.deepEqual([byId[thread('6')].title, byId[thread('6')].handle], ['Not in the database yet', { threadId: thread('6') }]);
    // The newest state database, read once while it does not change.
    await codex.list(Promise.resolve({ claude: [], processes }));
    assert.deepEqual(reads, [join(home, 'state_5.sqlite')]);
    // A read that fails while Codex writes keeps the last threads.
    rows.length = 0;
    writeFileSync(join(home, 'state_5.sqlite'), 'changed');
    const failing = createCodex({ main, dir: sessions, codexHome: home, scratch: '/x', app: {}, read: async () => (reads.length > 1 ? null : (reads.push('x'), [{ id: thread('4'), cwd: '/w', title: 'Kept', updatedAt: now }])) });
    await failing.list(Promise.resolve({ claude: [], processes }));
    writeFileSync(join(home, 'state_5.sqlite'), 'changed again');
    const kept = (await failing.list(Promise.resolve({ claude: [], processes }))).entries.find(({ id }) => id === thread('4'));
    assert.equal(kept?.title, 'Kept');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('codex list: nothing installed lists nothing', async () => {
  const codex = createCodex({ main: {}, dir: join(tmpdir(), 'roost-no-codex', 'sessions'), codexHome: join(tmpdir(), 'roost-no-codex', '.codex'), scratch: '/x', app: {} });
  assert.deepEqual((await codex.list(Promise.resolve({ claude: [], processes: new Map() }))).entries, []);
});

test('codex open: a CLI thread through Terminal, an app thread by its link; paint and close go to Terminal; + starts codex', async () => {
  const calls = [];
  const main = {
    open: async (session, options) => (calls.push(['focus', session.id, options.quick]), { x: 1 }),
    paint: (session, ...look) => calls.push(['paint', session.id, ...look]),
    close: async (session) => calls.push(['close', session.id]),
  };
  const app = { openUrl: async (url) => calls.push(['open', url]), startCodex: async (cwd, headless) => calls.push(['start', cwd, headless]) };
  const codex = createCodex({ main, dir: '/nowhere', codexHome: '/nowhere', scratch: '/x', app, headless: true });
  const cli = { id: thread('1'), handle: { tab: { tty: 'ttys004' }, screenName: null, jobId: null } };
  const appThread = { id: thread('2'), handle: { threadId: thread('2') } };
  assert.deepEqual(await codex.open(cli, { quick: true }), { x: 1 });
  assert.equal(await codex.open(appThread, { quick: true }), null);
  assert.equal(await codex.open(appThread), null);
  await assert.rejects(codex.open({ id: 'x', handle: { threadId: 'thr_1"; rm -rf ~' } }), { status: 409 });
  codex.paint(cli, 'Title', '#102030', '#ebebeb');
  codex.paint(appThread, 'Title');
  await codex.close(cli);
  await codex.starts[0].run('/Users/me/project');
  assert.deepEqual(calls, [
    ['focus', thread('1'), true],
    ['open', `codex://threads/${thread('2')}`],
    ['paint', thread('1'), 'Title', '#102030', '#ebebeb'],
    ['close', thread('1')],
    ['start', '/Users/me/project', true],
  ]);
  assert.deepEqual(codex.starts.map(({ id, label }) => [id, label]), [['new', 'New Codex session']]);
});

// --- the real hook under a fake Codex, and the server ---

let dir;
let port;
let server;
let cliCodex;
let appCodex;
let opened;
let codexHome;
let sessionsDir;
const CLI = thread('a');
const APP_RUNNING = thread('b');
const APP_IDLE = thread('c');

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
const lines = () => (existsSync(opened) ? readFileSync(opened, 'utf8').trim().split('\n') : []);

/** This environment without Codex and Roost folders of its own, so every folder is the test's. */
function cleanEnv() {
  const env = { ...process.env };
  for (const key of ['CODEX_HOME', 'ROOST_CODEX_DIR', 'ROOST_CODEX']) delete env[key];
  return env;
}

/** A fake Codex: node under the name `codex` at `path`, which hands each event it is sent to Roost's real hook. */
function fakeCodex(path, args = []) {
  mkdirSync(join(path, '..'), { recursive: true });
  symlinkSync(process.execPath, path);
  const child = spawn(path, [`--import=${new URL('./fixtures/fake-codex.mjs', import.meta.url).pathname}`, '--eval=0', ...args], {
    // The real hook gives up after 2 s, and the `ps` it runs can take longer while every test server runs one.
    env: { ...cleanEnv(), HOME: join(dir, 'fakehome'), ROOST_HOME: join(dir, 'home'), ROOST_CODEX_HOOK_MS: '20000' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let answered = 0;
  const waiting = [];
  child.stdout.on('data', (chunk) => {
    answered += String(chunk).split('\n').filter(Boolean).length;
    while (waiting.length && waiting[0].count <= answered) waiting.shift().resolve();
  });
  let sent = 0;
  child.send = (event) =>
    new Promise((resolve) => {
      sent += 1;
      waiting.push({ count: sent, resolve });
      child.stdin.write(`${JSON.stringify(event)}\n`);
    });
  return child;
}

before(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'roost-codex-test-')));
  for (const folder of ['sessions', 'home', 'fakehome', 'project']) mkdirSync(join(dir, folder));
  codexHome = join(dir, 'fakehome', '.codex');
  mkdirSync(codexHome);
  sessionsDir = join(dir, 'home', 'codex-sessions');
  opened = join(dir, 'codex.txt');
  const now = Date.now();
  stateDatabase(join(codexHome, 'state_5.sqlite'), [
    { id: APP_RUNNING, cwd: join(dir, 'project'), name: 'Running in the app', at: now - 1000 },
    { id: APP_IDLE, cwd: join(dir, 'fakehome', 'Documents', 'Codex', '2026-12-21', 'jeje'), title: 'Idle in the app', at: now - 60_000 },
  ]);
  // The install makes the folder the hooks write to; Codex then runs the hooks.
  await installCodexHooks(new URL('..', import.meta.url).pathname, process.execPath, { home: join(dir, 'fakehome'), env: { ROOST_HOME: join(dir, 'home') } });
  cliCodex = fakeCodex(join(dir, 'bin', 'codex'));
  appCodex = fakeCodex(join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS', 'codex'), ['app-server']);
  const event = (session_id, hook_event_name, extra = {}) => ({ session_id, cwd: join(dir, 'project'), hook_event_name, transcript_path: null, model: 'gpt-5.5', ...extra });
  await cliCodex.send(event(CLI, 'SessionStart', { source: 'startup' }));
  await cliCodex.send(event(CLI, 'UserPromptSubmit', { prompt: 'Make the tests pass', turn_id: 't1' }));
  await appCodex.send(event(APP_RUNNING, 'SessionStart', { source: 'startup' }));
  await appCodex.send(event(APP_RUNNING, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'npm test' }, turn_id: 't1' }));

  port = await freePort();
  server = spawn(process.execPath, ['--import', new URL('./fixtures/fake-browser.js', import.meta.url).href, new URL('../src/server.js', import.meta.url).pathname], {
    env: {
      ...cleanEnv(),
      HOME: join(dir, 'fakehome'),
      ROOST_HOME: join(dir, 'home'),
      ROOST_SESSIONS_DIR: join(dir, 'sessions'),
      ROOST_HISTORY_FILE: join(dir, 'history.jsonl'),
      ROOST_PORT: String(port),
      ROOST_HEADLESS: '1',
      ROOST_BROWSER: '0',
      ROOST_DESKTOP_DIR: join(dir, 'no-desktop'),
      ROOST_CLOUD: 'http://127.0.0.1:9',
      ROOST_TEST_CODEX: opened,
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
  cliCodex?.kill();
  appCodex?.kill();
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill();
    await exited;
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('hook: the real hook under a Codex process writes its thread\'s file', () => {
  const cli = JSON.parse(readFileSync(join(sessionsDir, `${CLI}.json`), 'utf8'));
  assert.deepEqual([cli.pid, cli.entrypoint, cli.status, cli.name, cli.cwd], [cliCodex.pid, 'cli', 'busy', 'Make the tests pass', join(dir, 'project')]);
  const app = JSON.parse(readFileSync(join(sessionsDir, `${APP_RUNNING}.json`), 'utf8'));
  assert.deepEqual([app.pid, app.entrypoint, app.status, app.waitingFor], [appCodex.pid, 'app', 'waiting', 'approve Bash']);
});

test('hook: prints nothing and exits 0, whatever it is sent, also when no Codex runs it', () => {
  const hook = new URL('../bin/codex-hook.js', import.meta.url).pathname;
  const env = { ...cleanEnv(), HOME: join(dir, 'fakehome'), ROOST_HOME: join(dir, 'stray-home') };
  for (const input of ['', 'not json', JSON.stringify({ session_id: '../../x', hook_event_name: 'Stop' }), JSON.stringify({ session_id: thread('c'), cwd: '/', hook_event_name: 'PermissionRequest', tool_name: 'Bash' })]) {
    const result = spawnSync(process.execPath, [hook], { input, env, encoding: 'utf8', timeout: 10_000 });
    assert.deepEqual([result.status, result.stdout], [0, ''], input);
  }
  // Run by node from this test, not by Codex: it writes no file.
  assert.equal(existsSync(join(dir, 'stray-home', 'codex-sessions', `${thread('c')}.json`)), false);
});

test('server: Codex threads are tiles with their status, title and the OpenAI mark', async () => {
  const snapshot = await snapshotWhen((body) => tile(body, CLI) && tile(body, APP_RUNNING) && tile(body, APP_IDLE));
  assert.deepEqual(snapshot.adapters.map(({ name }) => name), ['screen', 'codex']);
  const pick = ({ via, pid, title, folder, status, waitingFor, icon, openable }) => ({ via, pid, title, folder, status, waitingFor, icon, openable });
  // Headless, a CLI thread outside a screen has no window to open.
  assert.deepEqual(pick(tile(snapshot, CLI)), { via: 'codex', pid: cliCodex.pid, title: 'Make the tests pass', folder: 'project', status: 'working', waitingFor: null, icon: 'openai', openable: false });
  assert.deepEqual(pick(tile(snapshot, APP_RUNNING)), { via: 'codex', pid: appCodex.pid, title: 'Running in the app', folder: 'project', status: 'needs-me', waitingFor: 'approve Bash', icon: 'openai', openable: true });
  assert.deepEqual(pick(tile(snapshot, APP_IDLE)), { via: 'codex', pid: null, title: 'Idle in the app', folder: '', status: 'needs-me', waitingFor: null, icon: 'openai', openable: true });
  assert.equal(snapshot.sessions.filter(({ via }) => via === 'codex').length, 3);
  assert.ok(snapshot.starts.some(({ via, id, label, folder }) => via === 'codex' && id === 'new' && label === 'New Codex session' && folder === true));

  const icon = await fetch(`http://127.0.0.1:${port}/api/icons/openai`);
  assert.equal(icon.headers.get('content-type'), 'image/png');
  assert.deepEqual([...new Uint8Array(await icon.arrayBuffer()).slice(1, 4)], [...Buffer.from('PNG')]);
});

test('server: an app thread opens by its link; + starts codex in the folder; an app thread is not quit', async () => {
  assert.equal((await api(`/api/sessions/${APP_IDLE}/open`, {})).status, 200);
  assert.equal((await api('/api/start', { via: 'codex', id: 'new', cwd: join(dir, 'project') })).status, 200);
  assert.equal((await api('/api/start', { via: 'codex', id: 'new' })).status, 200);
  assert.equal((await api('/api/start', { via: 'codex', id: 'new', cwd: 'relative' })).status, 400);
  assert.deepEqual(lines(), [`codex://threads/${APP_IDLE}`, `cd '${join(dir, 'project')}' && codex`, 'codex']);
  assert.equal((await api(`/api/sessions/${APP_RUNNING}/quit`, {})).status, 409);
});

test('server: a turn moves the tile, and the end of the thread removes it', async () => {
  await appCodex.send({ session_id: APP_RUNNING, cwd: join(dir, 'project'), hook_event_name: 'PostToolUse', tool_name: 'Bash', turn_id: 't1' });
  await snapshotWhen((body) => tile(body, APP_RUNNING)?.status === 'working');
  await cliCodex.send({ session_id: CLI, cwd: join(dir, 'project'), hook_event_name: 'Stop', stop_hook_active: false, turn_id: 't1' });
  await snapshotWhen((body) => tile(body, CLI)?.status === 'needs-me');
  await cliCodex.send({ session_id: CLI, cwd: join(dir, 'project'), hook_event_name: 'SessionEnd', reason: 'other' });
  await snapshotWhen((body) => !tile(body, CLI));
  // When the app's Codex ends without a SessionEnd, its database still lists the thread: an idle tile, as one that does
  // not run.
  appCodex.kill();
  const snapshot = await snapshotWhen((body) => tile(body, APP_RUNNING)?.pid === null);
  assert.deepEqual([tile(snapshot, APP_RUNNING).via, tile(snapshot, APP_RUNNING).waitingFor], ['codex', null]);
});
