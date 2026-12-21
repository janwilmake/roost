// The Claude Desktop adapter: each Code session in the Claude desktop app is a tile. Desktop saves each one as
// <account>/<org>/local_<uuid>.json in its claude-code-sessions folder, and runs Claude Code for it only while you use it.
// That Claude Code writes a session file with entrypoint "claude-desktop" and hostSessionId local_<uuid>: the session
// is this adapter's, and main skips it. The app where the process runs owns the tile, so a Desktop conversation that
// runs in a Terminal (`claude --resume`) is main's.
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as desktopApp from './desktop-app.js';

// A saved session shows while it was used in the last 7 days; one that runs always shows.
export const RECENT_MS = 7 * 24 * 3600_000;

const LOCAL_ID = /^local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BRIDGE_ID = /^session_[A-Za-z0-9]{1,100}$/;
const time = (value) => (Number.isFinite(value) && value > 0 ? value : null);

/** The link that opens a Desktop Code session, or null for anything but a local_<uuid> id. */
export function continueUrl(localId) {
  return typeof localId === 'string' && LOCAL_ID.test(localId) ? `claude://code/continue?session=${localId}` : null;
}

/**
 * The link that starts a Desktop Code session, in the folder when one is given. Desktop puts `q` in the new session's
 * prompt box, unsent.
 */
export function newSessionUrl(cwd, prompt = null) {
  const query = [...(cwd ? [`folder=${encodeURIComponent(cwd)}`] : []), ...(prompt ? [`q=${encodeURIComponent(prompt)}`] : [])].join('&');
  return query ? `claude://code/new?${query}` : 'claude://code/new';
}

/** What Roost reads from Desktop's file of one Code session, or null for a file that is not one. */
export function parseSession(json) {
  if (!json || typeof json !== 'object' || !LOCAL_ID.test(json.sessionId ?? '')) return null;
  const bridges = Array.isArray(json.bridgeSessionIds) ? json.bridgeSessionIds.filter((id) => typeof id === 'string' && BRIDGE_ID.test(id)) : [];
  return {
    localId: json.sessionId,
    cliSessionId: UUID.test(json.cliSessionId ?? '') ? json.cliSessionId : null,
    cwd: typeof json.cwd === 'string' && json.cwd.startsWith('/') ? json.cwd : null,
    title: typeof json.title === 'string' ? json.title.trim() : '',
    archived: json.isArchived === true,
    createdAt: time(json.createdAt),
    // Last used: a turn, or the user opening it in Desktop.
    usedAt: Math.max(0, ...[json.lastActivityAt, json.lastTurnEdgeAt, json.lastFocusedAt, json.createdAt].map(time).filter(Boolean)),
    // The end of the last turn, also of one that Desktop cut short when it quit.
    turnAt: Math.max(0, ...[json.lastTurnEdgeAt, json.interruptedByQuitAt].map(time).filter(Boolean)) || time(json.lastActivityAt),
    seenAt: time(json.lastFocusedAt),
    bridges,
  };
}

/**
 * The status fields of a Desktop session. While it runs, its Claude session file says; else nothing runs, so it is idle
 * since its last turn, as any idle tile: it needs you until you open it in Roost or Desktop, or mark it as seen.
 */
export function desktopStatus(session, live) {
  if (live) return { status: live.status, statusUpdatedAt: live.statusUpdatedAt ?? null, waitingFor: live.waitingFor ?? null };
  return { status: 'idle', statusUpdatedAt: session?.turnAt ?? null, waitingFor: null };
}

/**
 * A live entry for a Desktop session: from its saved file, its running Claude session file, or both. Its id is the Claude
 * session id, which Roost's hooks and the roost skill post notes to. A folder inside `scratch` is Desktop's own, so the
 * tile has none.
 */
export function desktopEntry(session, live, scratch) {
  const id = live?.sessionId ?? session.cliSessionId ?? session.localId;
  const localId = session?.localId ?? live.hostSessionId;
  const cwd = session?.cwd ?? live?.cwd ?? null;
  const folder = cwd && !cwd.startsWith(`${scratch}/`) ? cwd : null;
  const title = session?.title || (typeof live?.name === 'string' ? live.name : '');
  return {
    id,
    adapter: 'desktop',
    file: {
      sessionId: id,
      pid: live?.pid ?? null,
      ...desktopStatus(session, live),
      cwd: folder,
      name: title || null,
      startedAt: live?.startedAt ?? session?.createdAt ?? null,
      bridgeSessionId: live?.bridgeSessionId ?? null,
    },
    handle: { localId },
    title,
    // The Claude Desktop app icon until the user sets a picture, served at /api/icons/claude-desktop.
    icon: 'claude-desktop',
    // When the user last opened it in Desktop: a turn that ended before that was seen.
    seenAt: session?.seenAt ?? null,
    // Its claude.ai/code pages: a tab of one is a place of this tile, not a tile of its own.
    bridges: session?.bridges ?? [],
    screenName: null,
    openable: Boolean(continueUrl(localId)),
    front: null,
    // Desktop keeps the session: nothing to park, quit or resume.
    ownWindow: false,
    parkable: false,
    quittable: false,
  };
}

/** Every local_<uuid>.json under <account>/<org>/ in `dir`. */
async function sessionPaths(dir) {
  const paths = [];
  for (const account of await readdir(dir).catch(() => [])) {
    for (const org of await readdir(join(dir, account)).catch(() => [])) {
      for (const name of await readdir(join(dir, account, org)).catch(() => [])) {
        if (/^local_[\w-]+\.json$/.test(name)) paths.push(join(dir, account, org, name));
      }
    }
  }
  return paths;
}

/** The Claude Desktop adapter. `dir` is Desktop's claude-code-sessions folder; `app` opens claude:// links. */
export function createDesktop({ dir, app = desktopApp }) {
  // Desktop's own folders for a session without one.
  const scratch = join(dirname(dir), 'scratch-workspaces');
  // Each file as last parsed, by path: the files are large, and most do not change between polls.
  const parsed = new Map();

  async function readSessions() {
    const paths = await sessionPaths(dir);
    const current = new Set(paths);
    for (const path of parsed.keys()) if (!current.has(path)) parsed.delete(path);
    const sessions = await Promise.all(
      paths.map(async (path) => {
        const info = await stat(path).catch(() => null);
        if (!info) return null;
        const key = `${info.mtimeMs}:${info.size}`;
        if (parsed.get(path)?.key !== key) {
          // Desktop rewrites a file while Roost reads it: try again at the next poll.
          const session = await readFile(path, 'utf8').then(JSON.parse).then(parseSession, () => undefined);
          if (session === undefined) return parsed.get(path)?.session ?? null;
          parsed.set(path, { key, session });
        }
        return parsed.get(path).session;
      }),
    );
    return sessions.filter(Boolean);
  }

  return {
    name: 'desktop',
    failed: false,

    /**
     * Every running Desktop session, then every other one used in the last 7 days that is not archived. A saved session
     * whose conversation runs outside Desktop, such as in a Terminal, is left to the adapter that shows that process.
     */
    async list(shared) {
      const [{ claude }, sessions] = await Promise.all([shared, readSessions()]);
      const byLocalId = new Map(sessions.map((session) => [session.localId, session]));
      const entries = new Map();
      const add = (entry) => entries.has(entry.id) || entries.set(entry.id, entry);
      const running = new Set();
      for (const live of claude.filter((file) => file.entrypoint === 'claude-desktop')) {
        const session = byLocalId.get(live.hostSessionId) ?? null;
        if (session) running.add(session.localId);
        add(desktopEntry(session, live, scratch));
      }
      const elsewhere = new Set(claude.filter((file) => file.entrypoint !== 'claude-desktop').map((file) => file.sessionId));
      const now = Date.now();
      for (const session of sessions) {
        if (running.has(session.localId) || elsewhere.has(session.cliSessionId) || session.archived || !(now - session.usedAt < RECENT_MS)) continue;
        add(desktopEntry(session, null, scratch));
      }
      return { entries: [...entries.values()] };
    },

    /** Opens the session in Desktop by its link. `quick` has no window to focus, so it leaves the open to the full one. */
    async open({ handle }, { quick = false } = {}) {
      if (quick) return null;
      const url = continueUrl(handle.localId);
      if (!url) throw Object.assign(new Error('Roost cannot open this Claude Desktop session.'), { status: 409 });
      await app.openUrl(url);
      return null;
    },

    // The + menu: a new Desktop Code session, in the folder when the menu gives one. Continue On gives the first prompt.
    starts: [{ id: 'new', label: 'New Claude Desktop session', app: 'Claude Desktop', folder: true, prompt: true, run: (cwd, { prompt } = {}) => app.openUrl(newSessionUrl(cwd, prompt)) }],
  };
}
