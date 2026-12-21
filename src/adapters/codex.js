// The Codex adapter: each Codex thread is a tile.
// - A thread of the codex CLI: Roost's Codex hooks (src/codex.js) write a session file for it, in the shape of a Claude
//   session file. It shows where a Claude session would: its Terminal tab or its screen, which this adapter finds with the
//   Terminal adapter's tab list.
// - A thread of the Codex app (in the ChatGPT desktop app): Codex lists it in the `threads` table of its state database
//   (~/.codex/state_<n>.sqlite), with originator "Codex Desktop". Each one used in the last 7 days and not archived is a
//   tile, whose codex://threads/<id> link opens it. While the hooks run in the app, they give its status too; else it is
//   idle since it was last updated.
// Threads of an editor extension and headless `codex exec` runs are not tiles.
import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isSameProcess, readSessionFiles } from '../sessions.js';
import { quitClaude } from './shell.js';
import { readModes } from './t3.js';
import { entry as terminalEntry, locate } from './terminal.js';
import * as codexApp from './codex-app.js';

// An app thread shows while it was used in the last 7 days; one that runs always shows.
export const RECENT_MS = 7 * 24 * 3600_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODEX_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
// A subagent's thread has a JSON source ({"subagent": …}): it is part of its parent's tile, not one of its own.
const APP_THREADS = `select id, cwd, name, title, coalesce(updated_at_ms, updated_at * 1000) as updatedAt from threads
  where originator = 'Codex Desktop' and archived = 0 and source not like '{%'`;

/** The link that opens a thread in the Codex app, or null for anything but a thread id. */
export function threadUrl(id) {
  return typeof id === 'string' && UUID.test(id) ? `codex://threads/${id}` : null;
}

/** Codex's newest state database in its folder, such as state_5.sqlite, or null. */
async function stateFile(codexHome) {
  const names = (await readdir(codexHome).catch(() => [])).filter((name) => /^state_\d+\.sqlite$/.test(name));
  const newest = names.sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]))[0];
  return newest ? join(codexHome, newest) : null;
}

/**
 * The app's threads in Codex's state database, read-only, through macOS's sqlite3, or null when it cannot be read now.
 * `wal` says whether the database has a -wal file: see readModes.
 */
export function readThreads(file, wal = true) {
  const read = (mode) =>
    new Promise((resolve, reject) =>
      execFile('/usr/bin/sqlite3', ['-readonly', '-json', `${pathToFileURL(file).href}?${mode}`, APP_THREADS], { timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
        try {
          if (error) throw error;
          const rows = JSON.parse(stdout || '[]');
          resolve(Array.isArray(rows) ? rows : []);
        } catch (failed) {
          reject(failed);
        }
      }),
    );
  return readModes(wal).reduce((rows, mode) => rows.catch(() => read(mode)), Promise.reject(new Error('unread'))).catch(() => null);
}

/** What Roost reads from a row of the app's threads, or null for a row that is not one. A folder in `scratch` is the app's own. */
export function parseThread(row, scratch) {
  if (!row || !UUID.test(row.id ?? '')) return null;
  const cwd = typeof row.cwd === 'string' && row.cwd.startsWith('/') && !row.cwd.startsWith(`${scratch}/`) ? row.cwd : null;
  const title = [row.name, row.title].find((text) => typeof text === 'string' && text.trim())?.trim() ?? '';
  return { id: row.id, cwd, title, updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : 0 };
}

/** A live entry for a thread of the app, from its row, the session file its hooks wrote, or both. Its link opens it. */
export function appEntry(thread, live) {
  const id = thread?.id ?? live.sessionId;
  const title = thread?.title || (typeof live?.name === 'string' ? live.name : '');
  return {
    id,
    adapter: 'codex',
    file: {
      sessionId: id,
      pid: live?.pid ?? null,
      status: live?.status ?? 'idle',
      statusUpdatedAt: live ? (live.statusUpdatedAt ?? null) : (thread.updatedAt || null),
      waitingFor: live?.waitingFor ?? null,
      cwd: thread ? thread.cwd : (live.cwd ?? null),
      name: title || null,
      startedAt: live?.startedAt ?? null,
    },
    handle: { threadId: id },
    title,
    icon: 'openai',
    screenName: null,
    openable: Boolean(threadUrl(id)),
    front: null,
    // The app keeps the thread: nothing to park, quit or resume.
    ownWindow: false,
    parkable: false,
    quittable: false,
  };
}

/**
 * The Codex adapter. `main` is the Terminal or screen adapter, whose windows the CLI threads share; `dir` holds the
 * session files the hooks write; `codexHome` is Codex's folder; `app` starts Codex and opens codex:// links. `scratch` is
 * where the app makes a folder for a thread without a project: such a tile has no folder.
 */
export function createCodex({ main, dir, codexHome, scratch, app = codexApp, headless = false, read = readThreads }) {
  // The app's threads as last read, by the state database's and its log's size and time: most polls change nothing.
  let threads = { key: null, rows: [] };

  async function appThreads() {
    const file = await stateFile(codexHome);
    if (!file) return [];
    const parts = await Promise.all([file, `${file}-wal`].map((path) => stat(path).then(({ mtimeMs, size }) => `${mtimeMs}:${size}`, () => '-')));
    const key = `${file}|${parts.join('|')}`;
    if (threads.key !== key) {
      // Codex can be in the middle of a write: keep the last rows, and try again at the next poll.
      const rows = await read(file, parts[1] !== '-');
      if (rows) threads = { key, rows };
    }
    return threads.rows.map((row) => parseThread(row, scratch)).filter(Boolean);
  }

  return {
    name: 'codex',
    failed: false,

    /**
     * Every live CLI thread, where Terminal shows it, then the app's threads: each running one, and each other one used
     * in the last 7 days. A thread's process must still run for its session file to count.
     */
    async list(shared, { fresh = false } = {}) {
      const [{ processes }, files, windows, saved] = await Promise.all([
        shared,
        readSessionFiles(dir, CODEX_FILE).catch(() => []),
        main.tabs?.({ fresh }),
        appThreads(),
      ]);
      const live = files.filter((file) => file.agent === 'codex' && UUID.test(file.sessionId) && isSameProcess(file, processes));
      const entries = new Map();
      for (const file of live.filter(({ entrypoint }) => entrypoint === 'cli')) {
        const located = locate(file.pid, processes, windows?.tabs ?? []);
        // Codex has no `--resume` that Roost can park and bring back, so the tile ends with the thread.
        entries.set(file.sessionId, { ...terminalEntry(file, located, windows?.terminalFront), adapter: 'codex', icon: 'openai', ownWindow: false, parkable: false });
      }
      const running = new Map(live.filter(({ entrypoint }) => entrypoint === 'app').map((file) => [file.sessionId, file]));
      const now = Date.now();
      for (const thread of saved) {
        if (entries.has(thread.id) || (!running.has(thread.id) && !(now - thread.updatedAt < RECENT_MS))) continue;
        entries.set(thread.id, appEntry(thread, running.get(thread.id)));
      }
      // Running in the app, but not in the database Roost read.
      for (const [id, file] of running) if (!entries.has(id)) entries.set(id, appEntry(null, file));
      return { entries: [...entries.values()] };
    },

    /** Brings the thread's Terminal tab forward, or opens the app's thread by its link. */
    async open(session, { quick = false } = {}) {
      if (!session.handle.threadId) return main.open(session, { quick });
      if (quick) return null;
      const url = threadUrl(session.handle.threadId);
      if (!url) throw Object.assign(new Error('Roost cannot open this Codex thread.'), { status: 409 });
      await app.openUrl(url);
      return null;
    },

    paint(session, ...look) {
      if (session.handle.tab) main.paint?.(session, ...look);
    },

    close: async (session) => main.close?.(session),

    quit: (session, processes) => quitClaude(session, processes, async () => main.close?.(session)),

    // The + menu: `codex` in a new Terminal window, in the folder when the menu gives one. Continue On gives a file whose
    // text is the first prompt.
    starts: [{ id: 'new', label: 'New Codex session', app: 'Codex', folder: true, prompt: true, run: (cwd, { promptFile } = {}) => app.startCodex(cwd, headless, promptFile) }],
  };
}
