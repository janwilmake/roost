// Accounts: the Claude Code logins on this Mac, one config folder each, the way claude-team-proxy keeps them. `~/.claude`
// is the default login, id `personal`, shown under a label you can set; `~/.claude-<name>` is <name> once it has a
// `login-pin` or a `sessions` folder. Claude Code writes a session's file to `<config folder>/sessions/<pid>.json`, so the
// folder a file is in says which account runs it.
//
// A login's plan comes from `login-pin` ("<organisation id> <plan>", written by `claude login <name>`) and from
// `oauthAccount.organizationType` in its `.claude.json` (`~/.claude.json` for the default login). Of `.claude.json` Roost
// keeps only that and `organizationUuid`; the email and the usage are read for `roost accounts` alone (readClaudeJson) and
// are in no answer of the server. It never opens the Keychain or `.credentials*`. Team and Enterprise fall
// under Anthropic's Commercial Terms, so a DPA applies; Pro and Max fall under the Consumer Terms, and so does Ultra.
import { constants as fsConstants } from 'node:fs';
import { copyFile, lstat, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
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
// .claude.json holds a session history too, so it can be several MB; a bigger one counts as unknown.
const MAX_CLAUDE_JSON = 20 * 1024 * 1024;
const PLAN_OF_ORG_TYPE = { claude_team: 'team', claude_enterprise: 'enterprise', claude_max: 'max', claude_pro: 'pro' };
// Max 20x is called Ultra since November 2026, and its organizationType is still claude_max.
const isUltra = ({ planDisplayName, organizationRateLimitTier }) => planDisplayName === 'Ultra' || organizationRateLimitTier === 'default_claude_max_20x';

// The label of the default login: setDefaultLabel sets it.
let defaultLabel = null;
// The labels of the named logins, by name: setAccountLabels sets them.
let accountLabels = {};

/**
 * The home folder whose profiles Roost reads: ROOST_PROFILES_DIR, for a test. A test that names only its own sessions
 * folder (ROOST_SESSIONS_DIR) gets no other profile, so it never reads the user's.
 */
export function profilesHome(env = process.env) {
  if (env.ROOST_PROFILES_DIR) return env.ROOST_PROFILES_DIR;
  return env.ROOST_SESSIONS_DIR ? null : homedir();
}

/**
 * The file open for reading with its stat, or null when it is not there or is no regular file. A FIFO does not block the
 * open, and a device or a folder is never read.
 */
async function openFile(path) {
  const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK).catch(() => null);
  if (!handle) return null;
  const info = await handle.stat().catch(() => null);
  if (info?.isFile()) return { handle, info };
  await handle.close();
  return null;
}

/** "<organisation id> <plan>" from the profile's login-pin, or null. Reads at most 512 bytes of it. */
async function readPin(folder) {
  const { handle: file } = (await openFile(join(folder, 'login-pin'))) ?? {};
  if (!file) return null;
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(512), 0, 512, 0);
    const [org, plan] = buffer.toString('utf8', 0, bytesRead).split('\n')[0].trim().split(/\s+/);
    return org && plan ? { org, plan: plan.toLowerCase() } : null;
  } finally {
    await file.close();
  }
}

// The last answer per file, by the file and its size and time: the strip asks every few seconds, and it seldom changes.
const oauthCache = new Map();
/**
 * { org, plan } from `oauthAccount` in a .claude.json, or null: a file that is not there, no regular file, too big or no
 * JSON is unknown. It reads no more than the size it found first. Only the plan and organizationUuid leave this
 * function; nothing else of the file is kept. A file that is no JSON is read again next time: Claude Code may have been
 * writing it.
 */
export async function readOauthPlan(file) {
  const { handle, info } = (await openFile(file)) ?? {};
  if (!handle) return null;
  try {
    const { ino, size, mtimeMs } = info;
    const known = oauthCache.get(file);
    if (known && known.ino === ino && known.size === size && known.mtimeMs === mtimeMs) return known.result;
    if (size > MAX_CLAUDE_JSON) {
      oauthCache.set(file, { ino, size, mtimeMs, result: null });
      return null;
    }
    let type, uuid, ultra;
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(size), 0, size, 0);
      const account = JSON.parse(buffer.toString('utf8', 0, bytesRead))?.oauthAccount ?? {};
      ({ organizationType: type, organizationUuid: uuid } = account);
      ultra = type === 'claude_max' && isUltra(account);
    } catch {
      return null;
    }
    const plan = ultra ? 'ultra' : Object.hasOwn(PLAN_OF_ORG_TYPE, type) ? PLAN_OF_ORG_TYPE[type] : null;
    const org = typeof uuid === 'string' ? uuid : null;
    const result = plan || org ? { org, plan } : null;
    oauthCache.set(file, { ino, size, mtimeMs, result });
    return result;
  } finally {
    await handle.close();
  }
}

/**
 * A profile's whole .claude.json, or null. Only `roost accounts` calls it, for the email and the usage it prints in the
 * user's own terminal: the server never does, so no answer or circle holds them.
 */
export async function readClaudeJson({ dir }, home = profilesHome()) {
  if (!dir && !home) return null;
  const { handle, info } = (await openFile(join(dir ?? home, '.claude.json'))) ?? {};
  if (!handle) return null;
  try {
    return info.size > MAX_CLAUDE_JSON ? null : JSON.parse(await handle.readFile('utf8'));
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/** The email of a profile's login, or null. It goes to a terminal: no spaces or control characters. */
export async function readEmail(profile, home) {
  const email = (await readClaudeJson(profile, home))?.oauthAccount?.emailAddress;
  return typeof email === 'string' && /^[^\s\p{C}]+@[^\s\p{C}]+$/u.test(email) ? email : null;
}

/**
 * The plan of a login from its pin and its .claude.json: { org, plan, dpa }, both from the same one, and `unclear` when it
 * has no DPA as far as Roost can tell but may have one: no plan is known, or one of the two says Team or Enterprise. Such
 * a login takes no session that needs a DPA, and none leaves it as if it had none.
 */
function planOf(pin, oauth) {
  // The plan shown is .claude.json's, else the pin's. A DPA only when every source that names a plan says Team or
  // Enterprise: a guard fails closed, so a pin and a .claude.json that disagree give none.
  const source = oauth?.plan ? oauth : (pin ?? oauth);
  const plans = [pin?.plan, oauth?.plan].filter(Boolean);
  const dpa = plans.length > 0 && plans.every((plan) => DPA_PLANS.has(plan));
  return { org: source?.org ?? null, plan: source?.plan ?? null, dpa, unclear: !dpa && (plans.length === 0 || plans.some((plan) => DPA_PLANS.has(plan))) };
}

const isFolder = (path) => stat(path).then((info) => info.isDirectory(), () => false);

/**
 * Every profile: { name, label, dir, sessions, org, plan, dpa, unclear }. Personal comes first, and its `dir` is null: it starts
 * without CLAUDE_CONFIG_DIR. A profile shows under its own name while its label is another profile's name or label.
 */
export async function listProfiles({ home = profilesHome(), personalSessions = process.env.ROOST_SESSIONS_DIR || null } = {}) {
  const sessions = personalSessions ?? join(home ?? homedir(), '.claude', 'sessions');
  const personal = { name: PERSONAL, label: defaultLabel ?? PERSONAL, dir: null, sessions, ...planOf(null, home ? await readOauthPlan(join(home, '.claude.json')) : null) };
  if (!home) return [personal];
  const names = (await readdir(home).catch(() => [])).map((entry) => PROFILE_FOLDER.exec(entry)?.[1]).filter((name) => name && name !== PERSONAL);
  const found = await Promise.all(
    names.sort().map(async (name) => {
      const dir = join(home, `.claude-${name}`);
      if (!(await isFolder(dir))) return null;
      const pin = await readPin(dir).catch(() => null);
      if (!pin && !(await isFolder(join(dir, 'sessions')))) return null;
      return { name, label: name, dir, sessions: join(dir, 'sessions'), ...planOf(pin, await readOauthPlan(join(dir, '.claude.json'))) };
    }),
  );
  const others = found.filter(Boolean);
  const profiles = [personal, ...others];
  for (const profile of others) if (Object.hasOwn(accountLabels, profile.name)) profile.label = accountLabels[profile.name];
  // Every name counts as taken, so no two profiles ever show the same.
  const taken = new Set(profiles.map(({ name }) => name));
  for (const profile of profiles) {
    if (profile.label === profile.name) continue;
    if (taken.has(profile.label)) profile.label = profile.name;
    else taken.add(profile.label);
  }
  return profiles;
}

let cache = { at: 0, profiles: null };
/** The profiles, read again at most every 5 seconds: the strip asks every second. */
export function currentProfiles() {
  if (!cache.profiles || Date.now() - cache.at > CACHE_MS) cache = { at: Date.now(), profiles: listProfiles() };
  return cache.profiles;
}

/** The label the strip shows for the default login (state.json `defaultLabel`); its id stays `personal`. */
export function setDefaultLabel(label) {
  defaultLabel = typeof label === 'string' && LOGIN_NAME.test(label) ? label : null;
  cache = { at: 0, profiles: null };
}

/** The labels the strip shows for the named logins (state.json `accountLabels`, by name); their ids stay their names. */
export function setAccountLabels(labels) {
  accountLabels = isObject(labels) ? Object.fromEntries(Object.entries(labels).filter(([, label]) => typeof label === 'string' && LOGIN_NAME.test(label))) : {};
  cache = { at: 0, profiles: null };
}

/**
 * Puts an account's label in `login-name` in its folder, where claude-team-proxy reads it: `claude @<label>` then starts
 * that login. An account without a label gets no such file. The folder keeps its name: the login in the Keychain belongs
 * to its path.
 */
export async function writeLoginName({ name, label, dir }, home = profilesHome()) {
  if (!dir && !home) return;
  const file = join(dir ?? join(home, '.claude'), 'login-name');
  if (label === name) return rm(file, { force: true });
  if ((await readFile(file, 'utf8').catch(() => null)) === `${label}\n`) return;
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${label}\n`, { mode: 0o600 });
  await rename(temporary, file);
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

/** The name a person sees for an account: its label, else its name. */
export const labelOf = (name, profiles) => profiles.find((candidate) => candidate.name === name)?.label ?? name;

/** What a tile shows of its account: { name, label, dpa }, with `unclear` when it may have a DPA all the same, or null for a session of no profile, such as a browser tab. */
export function accountOf(name, profiles) {
  if (!name) return null;
  const profile = profiles.find((candidate) => candidate.name === name);
  return { name, label: profile?.label ?? name, dpa: Boolean(profile?.dpa), ...(profile?.unclear ? { unclear: true } : {}) };
}

/** What the menu lists of each profile: the short organisation id and the plan, never more. */
export const accountList = (profiles) => profiles.map(({ name, label, org, plan, dpa }) => ({ name, label, org: org ? org.slice(0, 8) : null, plan, dpa }));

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
  const plan = profile.plan ? `is on plan ${profile.plan}` : 'has no Team or Enterprise plan that Roost can see';
  return `${covered.at} requires an account with a DPA (Team or Enterprise). ${profile.label ?? profile.name} ${plan}, so Roost did not start it. Pick a Team or Enterprise account.`;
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
export async function readSettings(dir) {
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
export async function writeSettings(file, settings) {
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}

/** Runs `change` on each profile but personal's, and says per profile what it did, or why it failed: { text, failed }. */
export async function eachProfile(profiles, change) {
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
