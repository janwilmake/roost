// The adapters: each one shows sessions in one interface, and Roost talks to a session through the adapter that lists it.
//
// An adapter has a name and three jobs:
// - list(shared, { fresh }): its live sessions, as { entries, windows }. `shared` is a promise of { claude, processes }, the
//   live Claude session files and the parsed `ps`, which Roost reads once for every adapter. `fresh` reads the windows again.
//   `windows` is optional and only the adapter reads it: Roost hands main's back to main in `held`.
// - open(session, { quick }): brings the session to the front, or opens a window for it. Returns the window's bounds or null.
// - refresh(held, options): restarts every session it holds (Terminal: Restart All Sessions). refreshPlan(held) says what
//   that closes first. `held` is { sessions, windows, processes, order, titleOf, hadWork }.
// And, where the interface allows it: paint, sendText, close, quit, start, resume, expire.
//
// A live entry is { id, adapter, file, handle, title, screenName, openable, front, ownWindow, parkable }. `id` is a Claude
// session's UUID, or for a session without a session file any string of letters, digits, `_` and `-`. `file` is the Claude
// session file. `handle` is what the adapter needs to reach the session again; only the adapter reads it.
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
