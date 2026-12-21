// The T3 Code adapter: each thread in T3 Code is a tile, whatever model runs it. T3 keeps its threads in a SQLite
// database, <T3 home>/userdata/statev2.sqlite, which Roost reads read-only with the sqlite3 command. For a Claude thread,
// T3's server runs Claude Code as its child, and that Claude Code writes a session file with entrypoint "sdk-ts": the
// session is this adapter's, and main skips it. The tile's id is then the Claude session id, which Roost's hooks and the
// roost skill post notes to. A Claude thread that runs in a Terminal (`claude --resume`) is main's while it runs there.
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RECENT_MS } from './desktop.js';
import * as t3App from './t3-app.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ENVIRONMENT_ID = /^[A-Za-z0-9_-]{1,100}$/;
const THREAD_ID = /^[A-Za-z0-9_:-]{1,200}$/;
// T3 Code's app, also its server and its `t3` command, which run its executable as Node.
const T3_PROCESS = /\/T3 Code[^/]*\.app\/Contents\//;
// A run that has not ended. A run that waits needs you: it asks for an approval or an answer.
const ACTIVE = new Set(['preparing', 'queued', 'starting', 'running']);

// The threads T3 lists, oldest first, with the latest run of each: not deleted, not archived, no subagent or side chat.
const THREADS = `
SELECT t.thread_id AS threadId, t.title AS title, COALESCE(pt.driver, t.default_provider) AS driver,
  json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') AS nativeId,
  COALESCE(json_extract(t.payload_json, '$.worktreePath'), p.workspace_root) AS cwd,
  t.created_at AS createdAt, t.updated_at AS updatedAt, json_extract(t.payload_json, '$.lastVisitedAt') AS visitedAt,
  r.status AS runStatus, r.requested_at AS runRequestedAt, r.completed_at AS runCompletedAt
FROM orchestration_v2_projection_threads t
LEFT JOIN projection_projects p ON p.project_id = t.project_id
LEFT JOIN orchestration_v2_projection_provider_threads pt ON pt.provider_thread_id = t.active_provider_thread_id
LEFT JOIN orchestration_v2_projection_runs r ON r.run_id =
  (SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = t.thread_id ORDER BY ordinal DESC LIMIT 1)
WHERE t.deleted_at IS NULL
  AND json_extract(t.payload_json, '$.archivedAt') IS NULL
  AND json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
  AND json_extract(t.payload_json, '$.lineage.sideChat') IS NOT 1
ORDER BY t.created_at, t.thread_id`;

const time = (value) => {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
};
const latest = (...values) => Math.max(0, ...values.filter(Boolean));

/** The link that opens a thread in T3 Code, or null for an id that does not make one. */
export function threadUrl(environmentId, threadId) {
  return typeof environmentId === 'string' && ENVIRONMENT_ID.test(environmentId) && typeof threadId === 'string' && THREAD_ID.test(threadId)
    ? `t3code://threads/${environmentId}/${threadId}`
    : null;
}

/** What Roost reads from one row of T3's threads, or null for a row that is not one. */
export function parseThread(row) {
  if (!row || typeof row.threadId !== 'string' || !row.threadId || row.threadId.length > 200) return null;
  const driver = typeof row.driver === 'string' ? row.driver : null;
  const visitedAt = time(row.visitedAt);
  const runCompletedAt = time(row.runCompletedAt);
  const updatedAt = time(row.updatedAt);
  return {
    threadId: row.threadId,
    title: typeof row.title === 'string' ? row.title.trim() : '',
    driver,
    // Claude's own session id: the Claude Code that runs the thread has it.
    claudeId: driver === 'claudeAgent' && UUID.test(row.nativeId ?? '') ? row.nativeId : null,
    cwd: typeof row.cwd === 'string' && row.cwd.startsWith('/') ? row.cwd : null,
    createdAt: time(row.createdAt),
    // Last used: a turn, or the user opening it in T3.
    usedAt: latest(updatedAt, visitedAt, time(row.runRequestedAt), runCompletedAt, time(row.createdAt)),
    // The end of the last turn.
    turnAt: runCompletedAt ?? updatedAt,
    seenAt: visitedAt,
    runStatus: typeof row.runStatus === 'string' ? row.runStatus : null,
    runAt: time(row.runRequestedAt),
  };
}

/**
 * Whether T3 Code runs this process: a Claude Code that T3's server started through the Agent SDK. It shares T3's
 * terminal (none, for the app); a program in a terminal inside T3 has a terminal of its own, so it is not T3's.
 */
export function runsInT3(file, processes) {
  if (file?.entrypoint !== 'sdk-ts') return false;
  const own = processes.get(file.pid);
  const seen = new Set();
  for (let current = own; current && !seen.has(current.pid); current = processes.get(current.ppid)) {
    seen.add(current.pid);
    if (T3_PROCESS.test(current.command)) return current.tty === own.tty;
  }
  return false;
}

/**
 * The status fields of a thread. A run that waits needs you; else its running Claude session file says, as for any Claude
 * session; else a run that has not ended is working. A run counts only while T3 runs: one that T3 left behind when it quit
 * has ended. Else the thread is idle since its last turn, and needs you until you open it in Roost or T3.
 */
export function t3Status(thread, live, t3Running) {
  const run = t3Running ? thread.runStatus : null;
  if (run === 'waiting') return { status: 'waiting', statusUpdatedAt: thread.runAt, waitingFor: null };
  if (live) return { status: live.status, statusUpdatedAt: live.statusUpdatedAt ?? null, waitingFor: live.waitingFor ?? null };
  if (ACTIVE.has(run)) return { status: 'busy', statusUpdatedAt: thread.runAt, waitingFor: null };
  return { status: 'idle', statusUpdatedAt: thread.turnAt, waitingFor: null };
}

/**
 * A live entry for a T3 thread, with its running Claude session file when it has one. A Claude thread's id is the Claude
 * session id; another thread's is its T3 id. T3's own scratch folder is no folder of the tile.
 */
export function t3Entry(thread, live, { scratch, environmentId, t3Running }) {
  const id = live?.sessionId ?? thread.claudeId ?? `t3-${thread.threadId.replace(/[^\w-]/g, '_')}`;
  const folder = thread.cwd && thread.cwd !== scratch && !thread.cwd.startsWith(`${scratch}/`) ? thread.cwd : null;
  const title = thread.title || (typeof live?.name === 'string' ? live.name : '');
  return {
    id,
    adapter: 't3',
    file: {
      sessionId: id,
      pid: live?.pid ?? null,
      ...t3Status(thread, live, t3Running),
      cwd: folder,
      name: title || null,
      startedAt: live?.startedAt ?? thread.createdAt,
      bridgeSessionId: live?.bridgeSessionId ?? null,
    },
    handle: { threadId: thread.threadId },
    title,
    // The Claude mark for a thread that Claude runs, T3's icon for any other model, until the user sets a picture.
    icon: thread.driver === 'claudeAgent' ? 'claude-mark' : 't3',
    // When the user last opened it in T3: a turn that ended before that was seen.
    seenAt: thread.seenAt,
    bridges: [],
    screenName: null,
    openable: Boolean(threadUrl(environmentId, thread.threadId)),
    front: null,
    // T3 keeps the thread: nothing to park, quit or resume.
    ownWindow: false,
    parkable: false,
    quittable: false,
  };
}

/**
 * How to open T3's database read-only, in order. Read-only, a database in WAL mode opens only while its -wal file is
 * there, so while T3 runs. Without a -wal file T3 is closed and the database file holds everything, so it can be read as
 * it is (`immutable=1`, no locks). With one, only through the WAL: read as it is, it would miss or tear T3's writes.
 */
export function readModes(walThere) {
  return walThere ? ['mode=ro'] : ['mode=ro', 'immutable=1'];
}

/** Rows of a read-only query, in the first of `modes` that opens. */
function query(db, sql, modes) {
  const read = (mode) =>
    new Promise((resolve, reject) =>
      execFile('sqlite3', ['-readonly', '-json', `${pathToFileURL(db).href}?${mode}`, sql], { maxBuffer: 32 * 1024 * 1024 }, (error, stdout) =>
        error ? reject(error) : resolve(stdout.trim() ? JSON.parse(stdout) : []),
      ),
    );
  return modes.reduce((rows, mode) => rows.catch(() => read(mode)), Promise.reject(new Error('unread')));
}

/** The T3 Code adapter. `dir` is T3's home (~/.t3); `app` opens t3code:// links and runs `t3 app`. */
export function createT3({ dir, app = t3App }) {
  const db = join(dir, 'userdata', 'statev2.sqlite');
  // T3's "No project" folder.
  const scratch = join(dir, 'scratch');
  // The threads as last read, by the database's and its WAL's size and time: they do not change between most polls.
  let cache = null;
  let environmentId = null;

  async function readThreads() {
    const [info, wal] = await Promise.all([stat(db).catch(() => null), stat(`${db}-wal`).catch(() => null)]);
    if (!info) return [];
    const key = [info.mtimeMs, info.size, wal?.mtimeMs, wal?.size].join(':');
    if (cache?.key !== key) {
      // T3 can be in the middle of a write: try again at the next poll.
      const rows = await query(db, THREADS, readModes(Boolean(wal))).catch(() => null);
      if (!rows) return cache?.threads ?? [];
      cache = { key, threads: rows.map(parseThread).filter(Boolean) };
    }
    return cache.threads;
  }

  /** T3's id of this Mac's environment, which its thread links name. */
  async function readEnvironmentId() {
    if (!environmentId) {
      const id = (await readFile(join(dir, 'userdata', 'environment-id'), 'utf8').catch(() => '')).trim();
      environmentId = ENVIRONMENT_ID.test(id) ? id : null;
    }
    return environmentId;
  }

  return {
    name: 't3',
    failed: false,

    /**
     * Every T3 thread whose Claude Code runs in T3, then every other one used in the last 7 days, or with a run that has
     * not ended. A Claude thread whose conversation runs outside T3, such as in a Terminal, is left to the adapter that
     * shows that process. A Claude Code that T3 runs for no listed thread, such as a subagent's, has no tile.
     */
    async list(shared) {
      const [{ claude, processes }, threads] = await Promise.all([shared, readThreads()]);
      const options = { scratch, environmentId: await readEnvironmentId(), t3Running: [...processes.values()].some(({ command }) => T3_PROCESS.test(command)) };
      const byClaudeId = new Map(threads.filter(({ claudeId }) => claudeId).map((thread) => [thread.claudeId, thread]));
      const entries = new Map();
      const add = (entry) => entries.has(entry.id) || entries.set(entry.id, entry);
      const running = new Set();
      const elsewhere = new Set();
      for (const live of claude) {
        if (!runsInT3(live, processes)) {
          elsewhere.add(live.sessionId);
          continue;
        }
        const thread = byClaudeId.get(live.sessionId);
        if (!thread) continue;
        running.add(thread.threadId);
        add(t3Entry(thread, live, options));
      }
      const now = Date.now();
      for (const thread of threads) {
        if (running.has(thread.threadId) || elsewhere.has(thread.claudeId)) continue;
        const busy = options.t3Running && (ACTIVE.has(thread.runStatus) || thread.runStatus === 'waiting');
        if (busy || now - thread.usedAt < RECENT_MS) add(t3Entry(thread, null, options));
      }
      return { entries: [...entries.values()] };
    },

    /** Opens the thread in T3 by its link. `quick` has no window to focus, so it leaves the open to the full one. */
    async open({ handle }, { quick = false } = {}) {
      if (quick) return null;
      const url = threadUrl(await readEnvironmentId(), handle.threadId);
      if (!url) throw Object.assign(new Error('Roost cannot open this T3 Code thread.'), { status: 409 });
      await app.openUrl(url);
      return null;
    },

    // The + menu: a new T3 thread, in the folder's project, or in T3's "No project" without a folder. `t3 app` takes no
    // first prompt.
    starts: [{ id: 'new', label: 'New T3 Code session', app: 'T3 Code', folder: true, run: (cwd) => app.newThread(join(dir, 'bin', 't3'), cwd ?? scratch) }],
  };
}
