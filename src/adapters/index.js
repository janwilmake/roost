// The adapters: each one shows sessions in one interface, and Roost talks to a session through the adapter that lists it.
//
// Every adapter has:
// - name, and failed: true when its last window list failed. Only main's shows in the strip, as "Cannot read Terminal".
// - list(shared, { fresh }): its live sessions, as { entries, windows }. `shared` is a promise of { claude, processes }, the
//   live Claude session files and the parsed `ps`, which Roost reads once for every adapter. `fresh` reads the windows again.
//   `windows` is optional and only the adapter reads it: Roost hands main's back to main in `held`.
// - open(session, { quick }): brings the session to the front, or opens a window for it. Returns the window's bounds or null.
// Optional, where the interface allows it: paint, sendText, close, quit (called only for an entry with `quittable`), expire.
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
// does for a parked tile: { sessionId: id, pid: null, status, statusUpdatedAt, cwd, name }.
import { screen } from './screen.js';
import { createTerminal } from './terminal.js';

// Terminal.app on a Mac; a detached `screen` on a server or with ROOST_HEADLESS=1.
export const isHeadless = process.env.ROOST_HEADLESS === '1' || process.platform !== 'darwin';

/** The adapter that starts and resumes Claude sessions, and that shows every Claude session no other adapter lists. */
export const main = isHeadless ? screen : createTerminal();

/** Every adapter, most specific first: a session shows through the first adapter that lists it. */
export const adapters = [main];

export function adapterOf(session) {
  return adapters.find((adapter) => adapter.name === session.adapter);
}

/** One entry per session from the adapters' lists, given in adapter order: the first adapter that lists a session wins. */
export function mergeLists(lists) {
  const seen = new Set();
  return lists.flatMap(({ entries }) => entries).filter(({ id }) => !seen.has(id) && seen.add(id));
}
