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
// and starts: new sessions it can open, as [{ id, label, run }], for the + menu.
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
// Optional: `photo`, a data: URL the tile shows until the user sets a picture, and `bridge`: the id of another listed
// session that this entry shows too (a Remote Control tab of a local session). That session keeps its own tile, and this
// entry becomes one of its `alsoOpenIn` places.
import { screen } from './screen.js';
import { createTerminal } from './terminal.js';
import { createBrowser } from './browser.js';

// Terminal.app on a Mac; a detached `screen` on a server or with ROOST_HEADLESS=1.
export const isHeadless = process.env.ROOST_HEADLESS === '1' || process.platform !== 'darwin';

/** The adapter that starts and resumes Claude sessions, and that shows every Claude session no other adapter lists. */
export const main = isHeadless ? screen : createTerminal();

// Claude tabs in Chrome and Safari, on a Mac. ROOST_BROWSER=0 turns them off; ROOST_BROWSER=1 turns them on also without Terminal.
const browserOn = process.env.ROOST_BROWSER === '1' || (process.env.ROOST_BROWSER !== '0' && !isHeadless);

/** Every adapter, most specific first: a session shows through the first adapter that lists it. */
export const adapters = [main, ...(browserOn ? [createBrowser()] : [])];

export function adapterOf(session) {
  return adapters.find((adapter) => adapter.name === session.adapter);
}

/**
 * One entry per session from the adapters' lists, given in adapter order: the first adapter that lists a session wins.
 * An entry that is a `bridge` to another listed session leaves the list, and that session's entry gets it in `alsoOpenIn`.
 */
export function mergeLists(lists) {
  const byId = new Map();
  for (const entry of lists.flatMap(({ entries }) => entries)) if (!byId.has(entry.id)) byId.set(entry.id, entry);
  for (const entry of [...byId.values()]) {
    const owner = entry.bridge && byId.get(entry.bridge);
    if (!owner || owner === entry) continue;
    byId.set(owner.id, { ...owner, alsoOpenIn: [...(owner.alsoOpenIn ?? []), entry] });
    byId.delete(entry.id);
  }
  return [...byId.values()];
}
