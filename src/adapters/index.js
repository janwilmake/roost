// The adapters: each one shows sessions in one interface, and Roost talks to a session through the adapter that lists it.
//
// Every adapter has:
// - name, and failed: true when its last window list failed, with a short `reason` where it has one. Only main's shows in
//   the strip, as "Cannot read Terminal"; the snapshot lists every adapter's in `adapters`.
// - list(shared, { fresh }): its live sessions, as { entries, windows }. `shared` is a promise of { claude, processes }, the
//   live Claude session files and the parsed `ps`, which Roost reads once for every adapter. `fresh` reads the windows again.
//   `windows` is optional and only the adapter reads it: Roost hands main's back to main in `held`. A list that throws
//   counts as empty, except main's.
// - open(session, { quick }): brings the session to the front, or opens a window for it. Returns the window's bounds or null.
// Optional, where the interface allows it: paint, sendText, close, quit (called only for an entry with `quittable`), expire,
// and starts: new sessions it can open, as [{ id, label, run }], for the + menu. `run(cwd)` gets the folder the menu
// picked, or null. With `folder: true` the menu offers the locations and No folder for it; without, it passes null. A
// start with a folder names its `app`, and Continue On offers it for another session's work. With `prompt: true` it
// takes a first prompt: `run(cwd, { prompt, promptFile })`, the text and a file that holds it, for an app that can take
// it safely; without, Continue On puts the prompt on the clipboard.
//
// Only main's start, resume, refresh and refreshPlan are called, so another adapter leaves them out:
// - start(cwd) and resume(id, cwd, { args, prompt, timeout }): open a new or a parked session. Return its window's bounds or null.
// - refresh(held, options): restarts every session main holds (Terminal: Restart All Sessions); `options.again` lists them
//   anew. refreshPlan(held) says what that closes first. `held` is { sessions, windows, processes, order, titleOf, hadWork }.
//
// A live entry is { id, adapter, file, handle, title, screenName, openable, front, ownWindow, parkable, quittable }. `id` is
// a Claude session's UUID, or for a session without a session file any string of letters, digits, `_` and `-`. `handle` is
// what the adapter needs to reach the session again; only the adapter reads it.
// `file` is the session's Claude session file (~/.claude/sessions/<pid>.json). The server reads its sessionId, pid, status,
// statusUpdatedAt, cwd and name. An adapter whose sessions have no such file fills the same fields itself, as the server
// does for a parked tile: { sessionId: id, pid: null, status, statusUpdatedAt, cwd, name }. Such an entry is not
// ownWindow, parkable or quittable.
// `ownWindow` is only for a session that main.resume(id, cwd) can bring back: Roost keeps its tile when it ends.
// Optional: `icon`, a key of ICONS that the tile shows until the user sets a picture, and `bridge`: the id of another
// listed session that this entry shows too (a Remote Control tab of a local session). That session keeps its own tile, and
// this entry becomes one of its `alsoOpenIn` places. Roost remembers every bridge it sees, so the entry never becomes a
// tile of its own, also after that session ended. `bridges` says the same from the other side: the ids of the entries
// that show this session too. `seenAt`: when the user last looked at the session in its own app.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { screen } from './screen.js';
import { createTerminal } from './terminal.js';
import { createBrowser } from './browser.js';
import { createDesktop } from './desktop.js';
import { createT3 } from './t3.js';
import { createCodex } from './codex.js';
import { codexDir, codexHome } from '../codex.js';

// Terminal.app on a Mac; a detached `screen` on a server or with ROOST_HEADLESS=1.
export const isHeadless = process.env.ROOST_HEADLESS === '1' || process.platform !== 'darwin';

/** The adapter that starts and resumes Claude sessions, and that shows every Claude session no other adapter lists. */
export const main = isHeadless ? screen : createTerminal();

// Claude tabs in Chrome and Safari are off until the user turns them on: the first list makes macOS ask for Automation.
export const BROWSER_DEFAULT = false;

/** Whether the browser adapter lists tabs: ROOST_BROWSER=1 or 0, else the user's setting, else BROWSER_DEFAULT. */
export function browserOn(setting) {
  if (process.env.ROOST_BROWSER === '1' || process.env.ROOST_BROWSER === '0') return process.env.ROOST_BROWSER === '1';
  return setting ?? BROWSER_DEFAULT;
}

// Claude Desktop's Code sessions are tiles once Desktop has saved one: reading its files needs no permission.
const DESKTOP_DIR = process.env.ROOST_DESKTOP_DIR ?? join(homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions');

/** Whether the Desktop adapter lists sessions: when Desktop's folder exists, unless ROOST_DESKTOP=0. */
export function desktopOn() {
  return process.env.ROOST_DESKTOP !== '0' && existsSync(DESKTOP_DIR);
}

// T3 Code's threads are tiles once T3 has its database: reading it needs no permission.
const T3_DIR = process.env.ROOST_T3_DIR ?? join(homedir(), '.t3');

/** Whether the T3 Code adapter lists threads: when T3's database exists, unless ROOST_T3=0. */
export function t3On() {
  return process.env.ROOST_T3 !== '0' && existsSync(join(T3_DIR, 'userdata', 'statev2.sqlite'));
}

// Codex threads are tiles once Codex is on the Mac: the app's threads from Codex's own files, which needs no permission,
// and the CLI's from Roost's hooks (`roost codex install-hooks`), which write to CODEX_DIR.
const CODEX_DIR = codexDir();
const CODEX_HOME = codexHome();

/** Whether the Codex adapter lists threads: when Codex's folder or Roost's hook folder exists, unless ROOST_CODEX=0. */
export function codexOn() {
  return process.env.ROOST_CODEX !== '0' && (existsSync(CODEX_HOME) || existsSync(CODEX_DIR));
}

/** Every adapter, most specific first: a session shows through the first adapter that lists it. */
export const adapters = [
  main,
  createDesktop({ dir: DESKTOP_DIR }),
  createT3({ dir: T3_DIR }),
  createCodex({ main, dir: CODEX_DIR, codexHome: CODEX_HOME, scratch: join(homedir(), 'Documents', 'Codex'), headless: isHeadless }),
  createBrowser(),
];

/**
 * The pictures an entry's `icon` names, served at /api/icons/<key>. A Desktop tile, and a T3 thread that Claude runs, show
 * the Claude mark (simple-icons 16.41.0, in Claude's color), not the app's own icon. A T3 thread of another model shows
 * T3 Code's icon (pingdotgg/t3code, MIT). A Codex tile shows the OpenAI mark (site/public/logos/openai.svg), white on black.
 * A Grok Bot tile of the connector shows a plain mark of Roost's own: a ring with a slash.
 */
export const ICONS = {
  claude: new URL('./claude-icon.png', import.meta.url),
  'claude-desktop': new URL('./claude-mark.png', import.meta.url),
  'claude-mark': new URL('./claude-mark.png', import.meta.url),
  t3: new URL('./t3-icon.png', import.meta.url),
  openai: new URL('./openai-icon.png', import.meta.url),
  grokbot: new URL('./grokbot-mark.png', import.meta.url),
};

export function adapterOf(session) {
  return adapters.find((adapter) => adapter.name === session.adapter);
}

/**
 * One entry per session from the adapters' lists, given in adapter order: the first adapter that lists a session wins.
 * An entry that is a `bridge` to another listed session, or that one names in `bridges`, leaves the list, and that
 * session's entry gets it in `alsoOpenIn`.
 */
export function mergeLists(lists) {
  const byId = new Map();
  for (const entry of lists.flatMap(({ entries }) => entries)) if (!byId.has(entry.id)) byId.set(entry.id, entry);
  const ownerOf = new Map([...byId.values()].flatMap(({ id, bridges = [] }) => bridges.map((bridge) => [bridge, id])));
  for (const entry of [...byId.values()]) {
    const ownerId = entry.bridge ?? ownerOf.get(entry.id);
    const owner = ownerId && byId.get(ownerId);
    if (!owner || owner === entry) continue;
    byId.set(owner.id, { ...owner, alsoOpenIn: [...(owner.alsoOpenIn ?? []), entry] });
    byId.delete(entry.id);
  }
  return [...byId.values()];
}
