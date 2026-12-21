// Connects Roost to Codex: hooks in ~/.codex/hooks.json write a session file for each Codex thread, in the shape of a
// Claude session file (pid, sessionId, cwd, status, statusUpdatedAt, waitingFor, startedAt, name) with `agent: "codex"`.
// The Codex adapter (src/adapters/codex.js) reads those files. Codex runs a hook as `$SHELL -lc <command>` in a session of
// its own, so the hook finds its Codex process among its ancestors.
import { execFileSync } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { isSameProcess, parseProcesses } from './sessions.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;

/** Where the hooks write and Roost reads the Codex session files: <ROOST_HOME>/codex-sessions. */
export function codexDir(env = process.env) {
  return env.ROOST_CODEX_DIR ?? join(env.ROOST_HOME ?? join(homedir(), '.roost'), 'codex-sessions');
}

/** Codex's own folder: CODEX_HOME, else ~/.codex. */
export function codexHome(env = process.env, home = homedir()) {
  return env.CODEX_HOME ?? join(home, '.codex');
}

/**
 * The Codex process that ran the hook: the nearest ancestor of `pid` whose program is `codex` (or codex-<platform>), past
 * the shell that Codex runs the hook in, or null when there is none.
 */
export function codexProcess(processes, pid) {
  const seen = new Set();
  for (let current = processes.get(pid); current && !seen.has(current.pid) && seen.size < 16; current = processes.get(current.ppid)) {
    seen.add(current.pid);
    if (/^codex(?:-[\w.-]+)?$/.test(basename(current.command.split(/\s+/)[0] ?? ''))) return current;
  }
  return null;
}

// Codex's options that take a value, which come before its subcommand.
const VALUE_FLAGS = new Set(['-c', '--config', '-m', '--model', '-p', '--profile', '-C', '--cd', '-s', '--sandbox', '-a', '--ask-for-approval', '-i', '--image', '--enable', '--disable', '--add-dir']);

/**
 * Which Codex runs the thread, from its command line: `cli` (the codex TUI in a terminal), `app` (the app-server of the
 * Codex app in the ChatGPT desktop app, such as `/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/
 * Contents/MacOS/codex -c features.code_mode_host=true app-server`), `ide` (the app-server of an editor extension) or
 * `exec` (headless).
 */
export function entrypointOf(command) {
  const words = command.replace(/^.*?(?:^|\/)codex[\w.-]*(?=\s|$)/, '').trim().split(/\s+/);
  let subcommand = '';
  for (let i = 0; i < words.length; i += 1) {
    if (VALUE_FLAGS.has(words[i])) i += 1;
    else if (!words[i].startsWith('-')) {
      subcommand = words[i];
      break;
    }
  }
  if (['exec', 'e', 'mcp-server'].includes(subcommand)) return 'exec';
  if (subcommand !== 'app-server') return 'cli';
  return /\/(?:ChatGPT|Codex)[^/]*\.app\/Contents\//.test(command) ? 'app' : 'ide';
}

/**
 * The session file after a hook event, or null to remove it. `previous` is the thread's file before, also of an earlier
 * process (`codex resume`), and `proc` the Codex process: { pid, startedMs, entrypoint }. A turn starts busy, a permission request waits for you, and the end of a turn or an interrupt is idle.
 */
export function nextFile(input, previous, proc, now) {
  const event = input.hook_event_name;
  if (event === 'SessionEnd') return null;
  const base = {
    agent: 'codex',
    pid: proc.pid,
    sessionId: input.session_id,
    cwd: typeof input.cwd === 'string' ? input.cwd : (previous?.cwd ?? null),
    startedAt: proc.startedMs,
    entrypoint: proc.entrypoint,
    name: previous?.name ?? null,
    status: previous?.status ?? 'idle',
    statusUpdatedAt: previous?.statusUpdatedAt ?? now,
    waitingFor: previous?.waitingFor ?? null,
  };
  const status = (value, waitingFor = null) => ({ ...base, status: value, statusUpdatedAt: now, waitingFor });
  switch (event) {
    // A compaction starts the same thread again in the same process: its status stays.
    case 'SessionStart':
      return previous?.pid === proc.pid ? base : status('idle');
    case 'UserPromptSubmit': {
      // A subagent's events carry its root thread's session_id: its prompt neither names nor wakes the thread.
      if (typeof input.agent_id === 'string') return base;
      const first = typeof input.prompt === 'string' ? input.prompt.trim().split('\n')[0].slice(0, 80) : '';
      return { ...status('busy'), name: base.name ?? (first || null) };
    }
    case 'PermissionRequest':
      return status('waiting', `approve ${typeof input.tool_name === 'string' ? input.tool_name : 'a tool'}`);
    case 'PostToolUse':
      return base.status === 'busy' ? base : status('busy');
    case 'Stop':
    case 'Interrupt':
      return status('idle');
    default:
      return base;
  }
}

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

/**
 * Runs one hook event, the JSON that Codex sends on stdin: writes, or removes, the thread's file in `dir`. A new thread in a
 * terminal replaces the earlier thread of its process (/new, /clear), and the files of ended processes go.
 */
export async function runHook(text, { dir = codexDir(), hookPid = process.ppid, psOutput = null, now = Date.now(), psTimeout = 2000 } = {}) {
  let input;
  try {
    input = JSON.parse(text);
  } catch {
    return;
  }
  if (!UUID.test(input?.session_id ?? '') || typeof input.hook_event_name !== 'string') return;
  const file = join(dir, `${input.session_id.toLowerCase()}.json`);
  if (input.hook_event_name === 'SessionEnd') return unlink(file).catch(() => {});
  const previous = await readFile(file, 'utf8').then(JSON.parse, () => null);
  // `ps` takes a few tenths of a second, so it runs once per thread: the file keeps what it found.
  let proc = null;
  let processes = null;
  if (previous && input.hook_event_name !== 'SessionStart' && Number.isInteger(previous.pid) && isAlive(previous.pid)) {
    proc = { pid: previous.pid, startedMs: previous.startedAt, entrypoint: previous.entrypoint };
  } else {
    processes = parseProcesses(psOutput ?? execFileSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,tty=,lstart=,command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: psTimeout }));
    const found = codexProcess(processes, hookPid);
    if (!found) return;
    proc = { pid: found.pid, startedMs: found.startedMs, entrypoint: entrypointOf(found.command) };
  }
  const next = nextFile(input, previous, proc, now);
  if (JSON.stringify(next) === JSON.stringify(previous)) return;
  await mkdir(dir, { recursive: true });
  // A file whose process ended, also one whose pid went to a later process, goes.
  if (input.hook_event_name === 'SessionStart' && processes) {
    for (const name of (await readdir(dir).catch(() => [])).filter((candidate) => FILE.test(candidate) && join(dir, candidate) !== file)) {
      const other = await readFile(join(dir, name), 'utf8').then(JSON.parse, () => null);
      if (!other || !Number.isInteger(other.pid) || !isSameProcess(other, processes) || (other.pid === proc.pid && next.entrypoint === 'cli')) await unlink(join(dir, name)).catch(() => {});
    }
  }
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(next)}\n`);
  await rename(temporary, file);
}

/** The hook events Roost installs, each with its timeout in seconds. SessionEnd and Interrupt allow 3 at most. */
export const HOOK_EVENTS = { SessionStart: 10, UserPromptSubmit: 10, PermissionRequest: 10, PostToolUse: 10, Stop: 10, Interrupt: 3, SessionEnd: 3 };

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isRoost = (hook) => /codex-hook\.js/.test(hook?.command ?? '');
const shellQuote = (text) => `'${text.replaceAll("'", "'\\''")}'`;

/**
 * <CODEX_HOME>/hooks.json, read: its path (through a symlink), its text (null when there is none) and its config. A file
 * that is no JSON, or not in the shape Codex reads, throws, so Roost never writes over it.
 */
async function readHooksFile(env, home) {
  const path = join(codexHome(env, home), 'hooks.json');
  const file = await realpath(path).catch(() => path);
  const text = await readFile(file, 'utf8').catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
  if (text === null) return { path, file, text, config: {} };
  let config;
  try {
    config = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON (${error.message}). Roost left it as it is: fix it, then run this again.`);
  }
  const groups = (event) => config.hooks[event] === undefined || (Array.isArray(config.hooks[event]) && config.hooks[event].every((group) => isObject(group) && (group.hooks === undefined || Array.isArray(group.hooks))));
  if (!isObject(config) || (config.hooks !== undefined && !isObject(config.hooks)) || (config.hooks && !Object.keys(config.hooks).every(groups))) {
    throw new Error(`${path} is not in the shape Codex reads ({ "hooks": { "<event>": [{ "hooks": [...] }] } }). Roost left it as it is.`);
  }
  return { path, file, text, config };
}

/** Writes hooks.json in one step: a temporary file next to it, then a rename. */
async function writeHooksFile(file, config) {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`);
  await rename(temporary, file);
}

/**
 * Adds Roost's hook to each event in <CODEX_HOME>/hooks.json, and keeps everything else in it. A Roost hook that is there
 * already gets the current command. Safe to run again. The first change keeps the file as it was in
 * hooks.json.before-roost. Says what it did, and that Codex runs the hooks only once the user trusts them in /hooks.
 */
export async function installCodexHooks(root, node = process.execPath, { home = homedir(), env = process.env } = {}) {
  const folder = codexHome(env, home);
  const { path: hooksFile, file, text, config } = await readHooksFile(env, home);
  const command = `${shellQuote(node)} ${shellQuote(join(root, 'bin', 'codex-hook.js'))}`;
  const hooks = (config.hooks ??= {});
  for (const [event, timeout] of Object.entries(HOOK_EVENTS)) {
    const groups = (hooks[event] ??= []);
    const ours = groups.flatMap((group) => group.hooks ?? []).find(isRoost);
    if (ours) Object.assign(ours, { type: 'command', command, timeout });
    else groups.push({ hooks: [{ type: 'command', command, timeout }] });
  }
  const done = [];
  if (`${JSON.stringify(config, null, 2)}\n` === text) {
    done.push(`Kept Roost's hooks in ${hooksFile}.`);
  } else {
    // Only the file as it was before Roost: a later run does not overwrite it.
    const backup = text !== null && (await copyFile(file, `${file}.before-roost`, fsConstants.COPYFILE_EXCL).then(() => true, () => false));
    await writeHooksFile(file, config);
    done.push(`Added Roost's hooks to ${hooksFile}${backup ? ' (the old file is hooks.json.before-roost)' : ''}. roost codex uninstall-hooks removes them.`);
  }
  await mkdir(codexDir(env), { recursive: true });
  const toml = await readFile(join(folder, 'config.toml'), 'utf8').catch(() => '');
  if (/^\s*hooks\s*=\s*false/m.test(toml) || /^\s*codex_hooks\s*=\s*false/m.test(toml)) done.push('Hooks are off in config.toml ([features] hooks = false): remove that line, or Codex runs no hook.');
  if (/^\s*\[\[?hooks\.(?!state)/m.test(toml)) done.push('config.toml has hooks too: Codex loads both files and warns about it at startup.');
  done.push('Codex runs a new hook only once you trust it: start codex, type /hooks and trust the Roost hooks (in the Codex app: Settings › Hooks). Threads that start after that show their status in Roost.');
  return done;
}

/** Removes Roost's hooks from <CODEX_HOME>/hooks.json, and keeps everything else in it. Says what it did. */
export async function uninstallCodexHooks({ home = homedir(), env = process.env } = {}) {
  const { path, file, text, config } = await readHooksFile(env, home);
  if (text === null) return [`There is no ${path}: nothing to remove.`];
  let removed = 0;
  for (const [event, groups] of Object.entries(config.hooks ?? {})) {
    const kept = [];
    for (const group of groups) {
      const left = (group.hooks ?? []).filter((hook) => !isRoost(hook));
      removed += (group.hooks ?? []).length - left.length;
      // A group that held only Roost's hook goes with it.
      if (left.length === (group.hooks ?? []).length) kept.push(group);
      else if (left.length) kept.push({ ...group, hooks: left });
    }
    if (kept.length) config.hooks[event] = kept;
    else if (groups.length) delete config.hooks[event];
  }
  if (!removed) return [`${path} has no Roost hooks.`];
  await writeHooksFile(file, config);
  return [`Removed Roost's hooks from ${path}.`];
}
