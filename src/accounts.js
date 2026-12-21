// Accounts: the Claude Code logins on this Mac, one config folder each, the way claude-team-proxy keeps them. `~/.claude`
// is "personal"; `~/.claude-<name>` is <name> once it has a `login-pin` or a `sessions` folder. Claude Code writes a
// session's file to `<config folder>/sessions/<pid>.json`, so the folder a file is in says which account runs it.
//
// `login-pin` holds one line, "<organisation id> <plan>", written by `claude login <name>`. It is the only file of a
// profile that Roost reads besides the session files: never a token, the Keychain or `.credentials*`. Team and Enterprise
// fall under Anthropic's Commercial Terms, so a DPA applies; Pro and Max fall under the Consumer Terms. The personal
// profile has no pin, so it shows without a DPA: Roost cannot tell its plan without its token.
import { constants as fsConstants } from 'node:fs';
import { copyFile, lstat, open, readdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { quote } from './adapters/shell.js';
import { readSessionFiles } from './sessions.js';

export const PERSONAL = 'personal';
const DPA_PLANS = new Set(['team', 'enterprise']);
/** A name for `claude login <name>`: claude-team-proxy takes lowercase letters, digits and `-`. */
export const LOGIN_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PROFILE_FOLDER = /^\.claude-([a-z0-9][a-z0-9-]{0,63})$/;
const CLAUDE_ON = fileURLToPath(new URL('../bin/claude-on.sh', import.meta.url));
const CACHE_MS = 5000;

/**
 * The home folder whose profiles Roost reads: ROOST_PROFILES_DIR, for a test. A test that names only its own sessions
 * folder (ROOST_SESSIONS_DIR) gets no other profile, so it never reads the user's.
 */
export function profilesHome(env = process.env) {
  if (env.ROOST_PROFILES_DIR) return env.ROOST_PROFILES_DIR;
  return env.ROOST_SESSIONS_DIR ? null : homedir();
}

/** "<organisation id> <plan>" from the profile's login-pin, or null. Reads at most 512 bytes of it. */
async function readPin(folder) {
  const file = await open(join(folder, 'login-pin')).catch(() => null);
  if (!file) return null;
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(512), 0, 512, 0);
    const [org, plan] = buffer.toString('utf8', 0, bytesRead).split('\n')[0].trim().split(/\s+/);
    return org && plan ? { org, plan: plan.toLowerCase() } : null;
  } finally {
    await file.close();
  }
}

const isFolder = (path) => stat(path).then((info) => info.isDirectory(), () => false);

/**
 * Every profile: { name, dir, sessions, org, plan, dpa }. Personal comes first, and its `dir` is null: it starts without
 * CLAUDE_CONFIG_DIR.
 */
export async function listProfiles({ home = profilesHome(), personalSessions = process.env.ROOST_SESSIONS_DIR || null } = {}) {
  const personal = { name: PERSONAL, dir: null, sessions: personalSessions ?? join(home ?? homedir(), '.claude', 'sessions'), org: null, plan: null, dpa: false };
  if (!home) return [personal];
  const names = (await readdir(home).catch(() => [])).map((entry) => PROFILE_FOLDER.exec(entry)?.[1]).filter((name) => name && name !== PERSONAL);
  const found = await Promise.all(
    names.sort().map(async (name) => {
      const dir = join(home, `.claude-${name}`);
      if (!(await isFolder(dir))) return null;
      const pin = await readPin(dir).catch(() => null);
      if (!pin && !(await isFolder(join(dir, 'sessions')))) return null;
      return { name, dir, sessions: join(dir, 'sessions'), org: pin?.org ?? null, plan: pin?.plan ?? null, dpa: DPA_PLANS.has(pin?.plan) };
    }),
  );
  return [personal, ...found.filter(Boolean)];
}

let cache = { at: 0, profiles: null };
/** The profiles, read again at most every 5 seconds: the strip asks every second. */
export function currentProfiles() {
  if (!cache.profiles || Date.now() - cache.at > CACHE_MS) cache = { at: Date.now(), profiles: listProfiles() };
  return cache.profiles;
}

/**
 * The live session files of every profile, each marked with its account: `roostAccount` (the name) and `roostConfigDir`
 * (null for personal). Personal's folder must be there, as before; another profile without one has no sessions.
 */
export async function readProfileSessions(profiles) {
  const lists = await Promise.all(
    profiles.map(async ({ name, dir, sessions }) => {
      const files = await (name === PERSONAL ? readSessionFiles(sessions) : readSessionFiles(sessions).catch(() => []));
      return files.map((file) => Object.assign(file, { roostAccount: name, roostConfigDir: dir }));
    }),
  );
  return lists.flat();
}

/** What a tile shows of its account: { name, dpa }, or null for a session of no profile, such as a browser tab. */
export function accountOf(name, profiles) {
  if (!name) return null;
  const profile = profiles.find((candidate) => candidate.name === name);
  return { name, dpa: Boolean(profile?.dpa) };
}

/** What the menu lists of each profile: the short organisation id and the plan, never more. */
export const accountList = (profiles) => profiles.map(({ name, org, plan, dpa }) => ({ name, org: org ? org.slice(0, 8) : null, plan, dpa }));

/**
 * The "DPA required" mark of a folder: its real path (symlinks resolved, the case as on disk) and its file id, which a
 * rename or a move keeps. The folder must exist.
 */
export async function dpaMark(path) {
  const real = await realpath(path);
  const { dev, ino } = await stat(real);
  return { path: real, dev, ino };
}

/** The marks in state.json: a mark, or a bare path. */
export const dpaMarks = (saved) => (saved ?? []).map((mark) => (typeof mark === 'string' ? { path: mark } : mark)).filter((mark) => typeof mark?.path === 'string');

// APFS ignores case and Unicode normalization by default, so two spellings of one path count as one.
const samePath = (path) => resolve(path).normalize('NFC').toLowerCase();

/**
 * The mark that covers the folder: one on it, or on a folder it is in. A mark matches by path, as given and through its
 * symlinks, in any case, and by file id after a rename. Returns the mark and `at`, the folder that matched, or null.
 */
export async function dpaMarkOf(saved, cwd) {
  const marks = dpaMarks(saved);
  if (typeof cwd !== 'string' || !marks.length) return null;
  const markPaths = await Promise.all(marks.map(async ({ path }) => new Set([samePath(path), samePath(await realpath(path).catch(() => path))])));
  // The folder as asked and the folder it really is: a symlink can lead into a marked folder, or out of one.
  for (const start of new Set([resolve(cwd), await realpath(cwd).catch(() => resolve(cwd))])) {
    for (let folder = start; ; folder = dirname(folder)) {
      const info = await stat(folder).catch(() => null);
      const index = marks.findIndex((mark, i) => markPaths[i].has(samePath(folder)) || (info && mark.ino === info.ino && mark.dev === info.dev));
      if (index >= 0) return { mark: marks[index], at: folder };
      if (dirname(folder) === folder) break;
    }
  }
  return null;
}

/** Why a session must not start in the folder on the profile, or null. Never a fallback to another account. */
export async function refusal(profile, cwd, saved) {
  if (profile.dpa) return null;
  const covered = await dpaMarkOf(saved, cwd);
  if (!covered) return null;
  const plan = profile.plan ? `is on plan ${profile.plan}` : 'has no Team or Enterprise plan in its login-pin';
  return `${covered.at} requires an account with a DPA (Team or Enterprise). ${profile.name} ${plan}, so Roost did not start it. Pick a Team or Enterprise account.`;
}

/** The words that start `claude` on a profile: plain `claude` for personal, else through bin/claude-on.sh. */
export function claudeCommand(configDir) {
  return configDir ? ['/bin/bash', quote(CLAUDE_ON), quote(configDir)] : ['claude'];
}

// Roost's own hook, the one src/setup.js adds to ~/.claude/settings.json, for each other profile. It is installed and
// removed the way `roost codex install-hooks` does it for Codex.
const HOOK_EVENTS = ['UserPromptSubmit', 'Stop', 'StopFailure'];
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isRoostHook = (hook) => /picture-hook\.sh/.test(hook?.command ?? '');

/**
 * A profile's settings.json: its path, the file it is (through a symlink), its text (null when there is none) and its
 * settings. A file that is no JSON, or whose hooks are not in the shape Claude Code reads, throws: Roost never writes
 * over it.
 */
async function readSettings(dir) {
  const path = join(dir, 'settings.json');
  const file = await realpath(path).catch(async () => {
    // A symlink to nothing: a write would put a file in its place.
    if ((await lstat(path).catch(() => null))?.isSymbolicLink()) throw new Error(`${path} is a symlink to a file that is not there. Roost left it as it is.`);
    return path;
  });
  const text = await readFile(file, 'utf8').catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
  if (text === null) return { path, file, text, settings: {} };
  let settings;
  try {
    settings = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON (${error.message}). Roost left it as it is: fix it, then run this again.`);
  }
  const groups = (list) => list === undefined || (Array.isArray(list) && list.every((group) => isObject(group) && (group.hooks === undefined || Array.isArray(group.hooks))));
  if (!isObject(settings) || (settings.hooks !== undefined && !isObject(settings.hooks)) || (settings.hooks && !Object.values(settings.hooks).every(groups))) {
    throw new Error(`${path} is not in the shape Claude Code reads ({ "hooks": { "<event>": [{ "hooks": [...] }] } }). Roost left it as it is.`);
  }
  return { path, file, text, settings };
}

/** Writes settings.json in one step: a temporary file next to it, then a rename. */
async function writeSettings(file, settings) {
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}

/** Runs `change` on each profile but personal's, and says per profile what it did, or why it failed: { text, failed }. */
async function eachProfile(profiles, change) {
  const done = [];
  for (const profile of profiles.filter(({ dir }) => dir)) {
    done.push(await change(profile).then((text) => ({ text: `${profile.name}: ${text}` }), (error) => ({ text: `${profile.name}: ${error.message}`, failed: true })));
  }
  return done;
}

/**
 * Adds Roost's hook to each profile's settings.json but personal's (Connect to Claude Code adds that one), and keeps
 * everything else in it. A Roost hook that is there already gets the current command. Safe to run again. The first
 * change keeps the file as it was in settings.json.before-roost.
 */
export function installHooks(root, profiles) {
  const command = quote(join(root, 'bin', 'picture-hook.sh'));
  return eachProfile(profiles, async ({ dir }) => {
    const { path, file, text, settings } = await readSettings(dir);
    const hooks = (settings.hooks ??= {});
    for (const event of HOOK_EVENTS) {
      const groups = (hooks[event] ??= []);
      const ours = groups.flatMap((group) => group.hooks ?? []).find(isRoostHook);
      if (ours) Object.assign(ours, { type: 'command', command, timeout: 5 });
      else groups.push({ hooks: [{ type: 'command', command, timeout: 5 }] });
    }
    if (`${JSON.stringify(settings, null, 2)}\n` === text) return `kept Roost's hook in ${path}.`;
    // Only the file as it was before Roost: a later run does not overwrite it.
    const backup = text !== null && (await copyFile(file, `${file}.before-roost`, fsConstants.COPYFILE_EXCL).then(() => true, () => false));
    await writeSettings(file, settings);
    return `added Roost's hook to ${path}${backup ? ' (the old file is settings.json.before-roost)' : ''}.`;
  });
}

/** Removes Roost's hook from each profile's settings.json but personal's, and keeps everything else in it. */
export function uninstallHooks(profiles) {
  return eachProfile(profiles, async ({ dir }) => {
    const { path, file, text, settings } = await readSettings(dir);
    if (text === null) return `there is no ${path}: nothing to remove.`;
    let removed = 0;
    for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
      const kept = [];
      for (const group of groups) {
        const left = (group.hooks ?? []).filter((hook) => !isRoostHook(hook));
        removed += (group.hooks ?? []).length - left.length;
        // A group that held only Roost's hook goes with it.
        if (left.length === (group.hooks ?? []).length) kept.push(group);
        else if (left.length) kept.push({ ...group, hooks: left });
      }
      if (kept.length) settings.hooks[event] = kept;
      else if (groups.length) delete settings.hooks[event];
    }
    if (!removed) return `${path} has no Roost hook.`;
    if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
    await writeSettings(file, settings);
    return `removed Roost's hook from ${path}.`;
  });
}
