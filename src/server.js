import { createServer } from 'node:http';
import { open, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import {
  applyNewOrder,
  defaultAvatar,
  deriveStatus,
  wipChange,
  wipStart,
  isSameProcess,
  locate,
  mergeOrder,
  moveIntoTopic,
  topicForFolder,
  parseProcesses,
  parseTabs,
  lastAiTitle,
  readSessionFiles,
  ruleSnoozeEnd,
  ruleSnoozes,
  summarizeHistory,
  waitingForUs,
  waitingForTeam,
  inProgress,
  deadlines,
  lightColor,
  restartArgs,
} from './sessions.js';
import { closedSessions, isSnoozed, MAX_RESUMES, parkCandidates, RESUME_PROMPT, resumeCandidates, resumeQueue, sameOpenSessions, UNTIL_REOPENED } from './park.js';
import { openStore, validatePatch, validateTopicPatch } from './store.js';
import { endWindow, restartAll, restartPlan, restartScene, screenWindow, shellChildren, stopSession } from './restart.js';
import { attachBackground, closeTab, focusTab, isHeadless, listProcesses, listTabs, openViewer, paintTab, sendText, startClaude } from './platform.js';
import { createCloud } from './cloud.js';
import { execFile } from 'node:child_process';

const PORT = Number(process.env.ROOST_PORT ?? 4777);
const HOME = process.env.ROOST_HOME ?? join(homedir(), '.roost');
const SESSIONS_DIR = process.env.ROOST_SESSIONS_DIR ?? join(homedir(), '.claude', 'sessions');
const HISTORY_FILE = process.env.ROOST_HISTORY_FILE ?? join(homedir(), '.claude', 'history.jsonl');
const LOCATION_COUNT = 5;
const RECENT_COUNT = 10;
const PROJECTS_DIR = join(homedir(), '.claude', 'projects');
const TRANSCRIPT_TAIL = 256 * 1024;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY = 1024 * 1024;
const TABS_MAX_AGE_MS = 1000;
// A poll waits this long for a fresh tab list, then serves the last one, so a slow Terminal never stalls the strip.
const TABS_WAIT_MS = 400;
const FLASH_WAIT_MS = 25_000;
const flashWaiters = new Set();

const store = await openStore(HOME);
const CLOUD_TICK_MS = 3000;

let tabList = null;
let tabListAt = 0;
let tabListLoading = null;
let knownTabs = new Map();
// The tabs of the sessions, with the title and color each should show, and what each tab was last painted.
let styledTabs = [];
const painted = new Map();

function refreshTabs() {
  tabListLoading ??= listTabs()
    .then(
      (stdout) => ({ stdout }),
      () => ({ stdout: 'false\n', failed: true }),
    )
    .then((result) => {
      tabList = result;
      tabListAt = Date.now();
      tabListLoading = null;
      return result;
    });
  return tabListLoading;
}

function currentTabs() {
  if (!tabList) return refreshTabs();
  if (Date.now() - tabListAt <= TABS_MAX_AGE_MS) return tabList;
  const last = tabList;
  return Promise.race([refreshTabs(), new Promise((resolve) => setTimeout(() => resolve(last), TABS_WAIT_MS))]);
}

async function loadLive(tabSource = currentTabs()) {
  const [files, psOutput, tabOutput] = await Promise.all([readSessionFiles(SESSIONS_DIR), listProcesses(), tabSource]);
  const processes = parseProcesses(psOutput);
  const { terminalFront, tabs } = parseTabs(tabOutput.stdout);
  const located = files.filter((file) => isSameProcess(file, processes)).map((file) => ({ file, ...locate(file.pid, processes, tabs, file.kind === 'bg' ? file.jobId : null) }));
  // Two processes can resume one session. The strip shows one tile per session: the one in a tab.
  const bySession = new Map();
  for (const entry of located) {
    const kept = bySession.get(entry.file.sessionId);
    if (!kept || (!kept.tab && entry.tab)) bySession.set(entry.file.sessionId, entry);
  }
  const live = [...bySession.values()];
  knownTabs = new Map(live.filter(({ tab }) => tab).map(({ file, tab }) => [file.sessionId, tab]));
  return { live, processes, tabs, terminalFront, terminalFailed: Boolean(tabOutput.failed) };
}

/** A session with work that a stop ends: background shells, a wip mark, or open items in its notes. */
function hadWork(file, processes) {
  const saved = store.get(file.sessionId);
  return (
    file.status === 'shell' ||
    (processes ? shellChildren(file.pid, processes).length > 0 : false) ||
    saved.wip != null ||
    inProgress(saved.notes) > 0 ||
    waitingForUs(saved.notes) > 0 ||
    waitingForTeam(saved.notes) > 0
  );
}

// Sessions that Roost stops now, so a poll does not start a second stop, and when a stop last failed.
const parking = new Set();
const parkFailedAt = new Map();
// What the last poll knew of each session in a Terminal tab, to keep its tile when it ends. It is saved: a restart of the
// computer ends the sessions and Roost at once, so the sessions it finds gone when it starts again keep their tiles too.
let lastInTabs = new Map(Object.entries(store.state.open ?? {}));
// Sessions the user quits from Roost: they end without a tile.
const quitting = new Set();
const PARK_RETRY_MS = 10 * 60_000;

/** Closes a snoozed, idle session and its tab. The tile stays, and the session resumes when the snooze ends. */
async function park({ file, tab }, processes) {
  const id = file.sessionId;
  parking.add(id);
  try {
    const shells = shellChildren(file.pid, processes);
    // A session snoozed while Claude works stops mid-turn, so it resumes with the prompt to start that work again.
    const rearm = hadWork(file, processes) || file.status !== 'idle';
    const parked = { cwd: file.cwd, args: restartArgs(processes.get(file.pid)?.command ?? ''), rearm, since: file.statusUpdatedAt ?? Date.now(), at: Date.now() };
    store.update(id, { parked });
    await store.save();
    if (!(await stopSession(file.pid, shells))) {
      parkFailedAt.set(id, Date.now());
      store.update(id, { parked: null });
      await store.save();
      return;
    }
    await closeTab(tab).catch(() => {});
    cached = null;
  } finally {
    parking.delete(id);
  }
}

/**
 * A snooze that the user asks for closes the window now, as closing it would: also while Claude works. A repeating
 * snooze that starts by itself waits until the session is idle (parkCandidates).
 */
async function parkNow(ids) {
  const { live, processes } = await loadLive();
  const now = Date.now();
  await Promise.all(
    live
      .filter(({ file, tab, screenName, jobId }) => ids.includes(file.sessionId) && tab && !screenName && !jobId && !parking.has(file.sessionId) && isSnoozed(store.get(file.sessionId), now))
      .map((candidate) => park(candidate, processes).catch((error) => console.error(`park: ${error.message}`))),
  );
}

/** Opens a parked session again. It stays parked until it shows as live, so a resume that fails is tried again. */
// One start per session: a click and the poll can ask for the same resume at once.
const resuming = new Map();

/** Opens a parked session again, unless a start of it already runs; then it answers with that start's result. */
function resumeParked(id) {
  if (!resuming.has(id)) resuming.set(id, startParked(id).finally(() => resuming.delete(id)));
  return resuming.get(id);
}

/** True while a claude process that resumes the session runs, also before its session file shows it as live. */
async function isResuming(id) {
  const processes = parseProcesses(await listProcesses().catch(() => ''));
  return [...processes.values()].some((proc) => /(?:^|\/)claude\s/.test(proc.command) && proc.command.includes(`--resume ${id}`));
}

async function startParked(id) {
  if (await isResuming(id)) return { starting: true };
  const saved = store.get(id);
  if (!saved.parked) return null;
  const attempts = (saved.parked.attempts ?? 0) + 1;
  store.update(id, { parked: { ...saved.parked, resumedAt: Date.now(), attempts } });
  if (attempts > MAX_RESUMES || !(await isFolder(saved.parked.cwd))) {
    // It cannot come back: the tile leaves, and the Recent menu still lists the session.
    store.update(id, { parked: null });
    await store.save();
    return null;
  }
  await store.save();
  // Without saved flags (a session restored after a crash), it starts with the flags of the + tile.
  return startClaude(saved.parked.cwd, id, saved.parked.args ?? undefined, saved.parked.rearm ? RESUME_PROMPT : '', 30_000);
}

/** Ends a session and drops its tile: a running one stops and its tab closes; a parked one is forgotten. */
async function quitSession(id) {
  const { live, processes } = await loadLive();
  const running = live.find(({ file }) => file.sessionId === id);
  if (running && (running.jobId || !(running.tab || running.screenName))) return { status: 409, body: { error: 'Only a session in a Terminal tab or in a screen can be quit from Roost.' } };
  // A screen that Roost started (roost-…) ends with its session. Another tool's screen, such as a cca agent's, may run
  // a launcher that keeps the window open after Claude, so that window ends too.
  const window = running?.screenName && !running.screenName.startsWith('roost-') ? screenWindow(running.file.pid, processes) : [];
  quitting.add(id);
  try {
    if (running) {
      if (!(await stopSession(running.file.pid, shellChildren(running.file.pid, processes)))) return { status: 409, body: { error: 'The session did not stop.' } };
      if (window.length && !(await endWindow(window))) return { status: 409, body: { error: `The session stopped, but its screen ${running.screenName} still runs.` } };
      if (running.tab) await closeTab(running.tab).catch(() => {});
    }
    lastInTabs.delete(id);
    store.update(id, { parked: null, snoozeUntil: null });
    await store.save();
  } finally {
    quitting.delete(id);
  }
  cached = null;
  return { status: 200, body: await freshSnapshotAfterWrite() };
}

// A click may have resumed the session while it waited in the queue.
const queueResume = resumeQueue((id) => (resumeCandidates({ [id]: store.get(id) }, new Set(), Date.now()).length ? resumeParked(id) : null));

async function snapshot() {
  const { live, processes, terminalFront, terminalFailed } = await loadLive();
  const now = Date.now();
  let changed = false;

  const liveIds = new Set(live.map(({ file }) => file.sessionId));
  for (const id of liveIds) {
    const saved = store.get(id);
    if (saved.parked) {
      // A session that ended by itself waits for the user, and its coming back is that reopening.
      store.update(id, { parked: null, ...(saved.parked.closed && saved.snoozeUntil === UNTIL_REOPENED ? { snoozeUntil: null } : {}) });
      changed = true;
    }
  }
  for (const closed of closedSessions(lastInTabs, liveIds, store.get, new Set([...parking, ...quitting]))) {
    const { id, ...parked } = closed;
    const wasSnoozed = isSnoozed(store.get(id), now);
    store.update(id, { parked: { ...parked, at: now, closed: !wasSnoozed }, ...(wasSnoozed ? {} : { snoozeUntil: UNTIL_REOPENED }) });
    changed = true;
  }
  // Every session outside a screen or a background job, also when its tab was not found: a closed window loses its tab
  // a moment before Claude exits, and a session missing here when it ends would lose its tile.
  const inTabs = new Map(
    live
      .filter(({ screenName, jobId }) => !screenName && !jobId)
      .map(({ file }) => [file.sessionId, { cwd: file.cwd, args: restartArgs(processes.get(file.pid)?.command ?? ''), rearm: hadWork(file, processes), since: file.statusUpdatedAt ?? now }]),
  );
  if (!sameOpenSessions(lastInTabs, inTabs)) {
    store.state.open = Object.fromEntries(inTabs);
    changed = true;
  }
  lastInTabs = inTabs;
  for (const candidate of parkCandidates(live, store.get, now)) {
    const id = candidate.file.sessionId;
    if (!parking.has(id) && !(now - (parkFailedAt.get(id) ?? 0) < PARK_RETRY_MS)) park(candidate, processes).catch((error) => console.error(`park: ${error.message}`));
  }
  for (const id of resumeCandidates(store.state.sessions, liveIds, now)) queueResume(id);
  // A parked session keeps its tile: the strip shows it from what Roost saved when it closed it.
  const parkedTiles = Object.entries(store.state.sessions)
    .filter(([id, saved]) => saved.parked && !liveIds.has(id))
    .map(([id, saved]) => ({
      file: { sessionId: id, pid: null, status: 'idle', statusUpdatedAt: saved.parked.since, cwd: saved.parked.cwd, name: saved.seenTitle, startedAt: null },
      tab: null,
      screenName: null,
      parked: true,
    }));

  const known = new Set(store.state.order);
  const merged = mergeOrder(store.state.order, [...live, ...parkedTiles].map(({ file }) => file.sessionId));
  if (merged.length !== store.state.order.length) {
    store.setOrder(merged);
    // A new session in a folder with a topic rule joins that topic.
    for (const { file } of live) {
      if (!known.has(file.sessionId)) fileIntoFolderTopic(file);
    }
    changed = true;
  }

  const topicIds = new Set(store.state.topics.map((topic) => topic.id));
  const rank = new Map(store.state.order.map((id, index) => [id, index]));
  const tabsToPaint = [];
  const sessions = [...live, ...parkedTiles]
    .sort((a, b) => (rank.get(a.file.sessionId) ?? Infinity) - (rank.get(b.file.sessionId) ?? Infinity))
    .map(({ file, tab, screenName, parked = false }) => {
      const id = file.sessionId;
      let saved = store.get(id);
      // A woken session ignores its repeating snooze until that snooze would have ended.
      const snoozedByRule = !(saved.awakeUntil > now) && ruleSnoozes(saved.snoozeRules, new Date(now));
      const facts = { rawStatus: file.status, statusUpdatedAt: file.statusUpdatedAt, now };
      const beingWatched = terminalFront && tab?.selected && tab.windowFront;
      if (beingWatched && file.status === 'idle' && deriveStatus({ ...facts, lastSeenAt: saved.lastSeenAt }) === 'needs-me') {
        store.update(id, { lastSeenAt: now });
        saved = store.get(id);
        changed = true;
      }
      const wipUpdate = parked ? null : wipChange(saved, file, now);
      if (wipUpdate) {
        store.update(id, wipUpdate);
        saved = store.get(id);
        changed = true;
      }
      // Notes that list work handed to the session show it as wip while nothing waits for the user.
      const waiting = waitingForUs(saved.notes);
      const busy = waiting === 0 ? inProgress(saved.notes) : 0;
      const wipText = saved.wip ?? (busy ? `${busy} item${busy === 1 ? '' : 's'} in progress` : null);
      const tabTitle = tab && tab.title !== screenName && tab.title !== 'Terminal' ? tab.title : '';
      const title = saved.title || tabTitle || file.name || id.slice(0, 8);
      // The Recent menu shows this title once the session has ended.
      if (saved.seenTitle !== title) {
        store.update(id, { seenTitle: title });
        saved = store.get(id);
        changed = true;
      }
      if (tab) tabsToPaint.push({ tab, color: saved.color, title: saved.photo || !saved.emoji ? title : `${saved.emoji} ${title}` });
      return {
        id,
        pid: file.pid,
        title,
        autoTitle: tabTitle || file.name || '',
        folder: basename(file.cwd ?? ''),
        cwd: file.cwd ?? null,
        status: deriveStatus({ ...facts, snoozeUntil: saved.snoozeUntil, snoozedByRule, wip: wipText != null, lastSeenAt: saved.lastSeenAt }),
        // What a snoozed tile shows under the cursor: its status as if it were awake.
        awakeStatus: deriveStatus({ ...facts, wip: wipText != null, lastSeenAt: saved.lastSeenAt }),
        wip: wipText,
        wipAt: saved.wip != null ? saved.wipAt : busy ? (saved.notesAt ?? null) : null,
        rawStatus: file.status,
        waitingFor: typeof file.waitingFor === 'string' ? file.waitingFor : null,
        since: file.statusUpdatedAt ?? null,
        openedAt: file.startedAt ?? null,
        // When the snooze ends: the one-time snooze, or else the repeating one.
        snoozeUntil: saved.snoozeUntil > now ? saved.snoozeUntil : snoozedByRule ? ruleSnoozeEnd(saved.snoozeRules, new Date(now)) : null,
        snoozeRules: saved.snoozeRules ?? [],
        emoji: saved.emoji || defaultAvatar(id),
        photo: saved.photo ?? null,
        color: saved.color ?? null,
        lightColor: saved.color ? lightColor(saved.color) : null,
        pictureSet: Boolean(saved.photo || saved.emoji),
        notes: saved.notes || null,
        waiting,
        team: waitingForTeam(saved.notes),
        deadlines: [
          ...(saved.deadlines ?? deadlines(saved.notes, now)),
          ...(saved.deadline ? [{ at: saved.deadline, allDay: false, text: 'deadline (set by you)' }] : []),
        ].sort((a, b) => a.at - b.at),
        deadline: saved.deadline ?? null,
        agentName: typeof file.name === 'string' ? file.name : null,
        notesAt: saved.notes ? (saved.notesAt ?? null) : null,
        topic: topicIds.has(saved.topic) ? saved.topic : null,
        screenName,
        parked,
        openable: Boolean(tab || screenName || parked),
        // The selected tab of Terminal's front window: 'active' while Terminal is the front app, else 'last'.
        front: tab?.selected && tab.windowFront ? (terminalFront ? 'active' : 'last') : null,
      };
    });

  styledTabs = tabsToPaint;
  if (changed) await store.save();
  // The circles add their sessions and topics, and what they ask of yours.
  const shown = cloud.decorate({ sessions, topics: store.state.topics, order: store.state.order });
  return { sessions: shown.sessions, topics: shown.topics, terminalFailed, cloud: cloud.status(), headless: isHeadless };
}

const stopServer = () => store.save().finally(() => process.exit(0));
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, stopServer);

// The app polls every second; one `ps` and one `osascript` serve every screen.
let cached = null;
function latestSnapshot() {
  cached ??= snapshot().finally(() => setTimeout(() => (cached = null), 800));
  return cached;
}

function freshSnapshotAfterWrite() {
  cached = null;
  return latestSnapshot();
}

function isTrustedRequest(req) {
  const allowedHosts = [`127.0.0.1:${PORT}`, `localhost:${PORT}`];
  if (!allowedHosts.includes(req.headers.host)) return false;
  if (req.method === 'GET') return true;
  const originOk = !req.headers.origin || allowedHosts.some((host) => req.headers.origin === `http://${host}`);
  return originOk && (req.headers['content-type'] ?? '').startsWith('application/json');
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('Body too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

async function findLive(id) {
  const { live } = await loadLive(refreshTabs());
  return live.find(({ file }) => file.sessionId === id) ?? null;
}

async function openSession(id) {
  const session = await findLive(id);
  if (!session) return { status: 404, body: { error: 'This session has ended.' } };
  if (session.tab) return markOpened(id, await focusTab(session.tab));
  if (session.jobId) return markOpened(id, await attachBackground(session.file.cwd, session.jobId));
  if (session.screenName) return markOpened(id, await openViewer(session.screenName));
  return { status: 409, body: { error: 'This session is not in a Terminal window.' } };
}

async function markOpened(id, bounds) {
  store.update(id, { lastSeenAt: Date.now() });
  await store.save();
  flashWindow(bounds);
  return { status: 200, body: { ok: true } };
}

function flashWindow(bounds) {
  for (const finish of [...flashWaiters]) finish(bounds);
}

async function isFolder(path) {
  return stat(path).then((info) => info.isDirectory(), () => false);
}

// The history file is large and changes with every prompt, so it is read again only when it changed.
let history = { key: '', locations: [], recent: [] };
async function readHistory() {
  const info = await stat(HISTORY_FILE).catch(() => null);
  if (!info) return { locations: [], recent: [] };
  const key = `${info.mtimeMs}:${info.size}`;
  if (history.key !== key) history = { key, ...summarizeHistory(await readFile(HISTORY_FILE, 'utf8')) };
  return history;
}

async function topLocations() {
  const found = [];
  for (const path of (await readHistory()).locations) {
    if (found.length === LOCATION_COUNT) break;
    if (await isFolder(path)) found.push(path);
  }
  return found;
}

const cloud = await createCloud({
  home: HOME,
  store,
  projectsDir: PROJECTS_DIR,
  actions: {
    liveSessions: () => loadLive(),
    /** Stops a session for a take-over, the way a closed window does, and closes its tab. */
    async stopForHandoff({ file, tab }) {
      const { processes } = await loadLive();
      if (!(await stopSession(file.pid, shellChildren(file.pid, processes)))) throw new Error('The session did not stop.');
      if (tab) await closeTab(tab).catch(() => {});
      cached = null;
    },
    startClaude: (cwd, id, prompt) => startClaude(cwd, id, undefined, prompt, 30_000).then((bounds) => flashWindow(bounds)),
    async sendText(id, text) {
      const session = await findLive(id);
      if (!session) throw Object.assign(new Error('This session is not running. Open it first.'), { status: 409 });
      await sendText(session, text);
    },
    async historyFolders() {
      const folders = new Set((await readHistory()).locations);
      for (const saved of Object.values(store.state.sessions)) if (saved.parked?.cwd) folders.add(saved.parked.cwd);
      return [...folders];
    },
  },
});
setInterval(() => latestSnapshot().then(() => cloud.tick()).catch((error) => console.error(`cloud: ${error.message}`)), CLOUD_TICK_MS).unref?.();

/** Reads only the end of a transcript: they grow to many megabytes, and Claude repeats its title often. */
async function claudeTitle(cwd, id) {
  const file = await open(join(PROJECTS_DIR, cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`)).catch(() => null);
  if (!file) return null;
  try {
    const { size } = await file.stat();
    const length = Math.min(size, TRANSCRIPT_TAIL);
    const { buffer } = await file.read(Buffer.alloc(length), 0, length, size - length);
    return lastAiTitle(buffer.toString('utf8'));
  } finally {
    await file.close();
  }
}

/** The last sessions that no longer run, with the title the strip showed for them. */
async function recentSessions() {
  const { live } = await loadLive();
  const running = new Set(live.map(({ file }) => file.sessionId));
  const recent = [];
  for (const session of (await readHistory()).recent) {
    if (recent.length === RECENT_COUNT) break;
    if (running.has(session.id) || store.get(session.id).parked || !SESSION_ID.test(session.id) || !(await isFolder(session.cwd))) continue;
    const saved = store.get(session.id);
    const title = saved.title || saved.seenTitle || (await claudeTitle(session.cwd, session.id)) || session.firstPrompt.slice(0, 60) || session.id.slice(0, 8);
    recent.push({ id: session.id, title, cwd: session.cwd, lastAt: session.lastAt });
  }
  return recent;
}

async function resumeSession(id) {
  const session = typeof id === 'string' && SESSION_ID.test(id) ? (await readHistory()).recent.find((candidate) => candidate.id === id) : null;
  if (!session || !(await isFolder(session.cwd))) return { status: 404, body: { error: 'Unknown session' } };
  flashWindow(await startClaude(session.cwd, session.id));
  return { status: 200, body: { ok: true } };
}

async function startSession(cwd) {
  if (typeof cwd !== 'string' || cwd.length > 1024 || !isAbsolute(cwd) || !(await isFolder(cwd))) {
    return { status: 400, body: { error: 'Bad folder' } };
  }
  flashWindow(await startClaude(cwd));
  return { status: 200, body: { ok: true } };
}

function paintTabs(dark) {
  for (const { tab, color, title } of styledTabs) {
    const look = [title, ...(color ? (dark ? [color, '#ebebeb'] : [lightColor(color), '#000000']) : [])];
    const key = look.join();
    if (painted.get(tab.tty) === key) continue;
    painted.set(tab.tty, key);
    paintTab(tab, ...look).catch(() => painted.delete(tab.tty));
  }
}

/** The remembered tab makes a click immediate; the slow lookup runs only if that tab changed. */
async function focusKnownTab(id) {
  const tab = knownTabs.get(id);
  if (!tab) return null;
  return focusTab(tab).catch(() => null);
}

/** Resolves with the bounds of the next window that a click brings forward. */
function nextFlash() {
  return new Promise((resolve) => {
    const finish = (bounds) => {
      clearTimeout(timer);
      flashWaiters.delete(finish);
      resolve(bounds);
    };
    const timer = setTimeout(() => finish(null), FLASH_WAIT_MS);
    flashWaiters.add(finish);
  });
}

function fileIntoFolderTopic(file) {
  const topic = topicForFolder(store.state.folderTopics, file.cwd);
  if (!topic || store.get(file.sessionId).topic || !store.state.topics.some((candidate) => candidate.id === topic)) return;
  const members = Object.entries(store.state.sessions).filter(([, saved]) => saved.topic === topic).map(([other]) => other);
  store.setOrder(moveIntoTopic(store.state.order, file.sessionId, members));
  store.update(file.sessionId, { topic });
}

/** Sessions in the folder go into the topic of that name: the ones there now without a topic, and every new one. */
async function setFolderTopic(body) {
  if (typeof body.prefix !== 'string' || !isAbsolute(body.prefix)) return { status: 400, body: { error: 'Bad folder' } };
  const prefix = body.prefix.replace(/\/+$/, '') || '/';
  const { name, share } = validateTopicPatch({ name: body.name, ...('share' in body ? { share: body.share } : {}) });
  const topic = store.state.topics.find((candidate) => candidate.name === name) ?? store.addTopic(name);
  if (share) store.updateTopic(topic.id, { share });
  store.state.folderTopics = [...(store.state.folderTopics ?? []).filter((rule) => rule.prefix !== prefix), { prefix, topic: topic.id }];
  const { live } = await loadLive();
  for (const { file } of live) fileIntoFolderTopic(file);
  await store.save();
  return { status: 200, body: { id: topic.id, ...(await freshSnapshotAfterWrite()) } };
}

async function createTopic(body) {
  const { name } = validateTopicPatch({ name: body.name });
  const sessionIds = body.sessionIds ?? [];
  if (!Array.isArray(sessionIds) || !sessionIds.every((id) => typeof id === 'string')) return { status: 400, body: { error: 'Bad sessionIds' } };
  const { live } = await loadLive();
  const liveIds = new Set(live.map(({ file }) => file.sessionId));
  const topic = store.addTopic(name);
  for (const id of sessionIds.filter((candidate) => liveIds.has(candidate))) store.update(id, { topic: topic.id });
  await store.save();
  return { status: 200, body: { id: topic.id, ...(await freshSnapshotAfterWrite()) } };
}

async function restartSessions() {
  const titleOf = (id) => store.get(id).seenTitle || id.slice(0, 8);
  return restartScene(await loadLive(refreshTabs()), store.state.order, titleOf, (file) => hadWork(file));
}

async function liveSessionIds() {
  return new Set((await loadLive(refreshTabs())).live.map(({ file }) => file.sessionId));
}

async function handleApi(req, url) {
  if (req.method === 'GET' && url.pathname === '/api/health') return { status: 200, body: { ok: true } };
  if (req.method === 'GET' && url.pathname === '/api/sessions') {
    // `fresh` asks Terminal again, for a change the app saw itself, such as another app coming to the front.
    if (url.searchParams.has('fresh')) {
      tabListAt = 0;
      cached = null;
    }
    const body = await latestSnapshot();
    // The app says which appearance the Mac shows, so each tab gets the matching version of its session's color.
    const appearance = url.searchParams.get('appearance');
    if (appearance) paintTabs(appearance === 'dark');
    return { status: 200, body };
  }
  if (req.method === 'GET' && url.pathname === '/api/cloud') return { status: 200, body: cloud.status() };
  if (req.method === 'GET' && url.pathname === '/api/flash') return { status: 200, body: { bounds: await nextFlash() } };
  if (req.method === 'GET' && url.pathname === '/api/locations') return { status: 200, body: { locations: await topLocations() } };
  if (req.method === 'GET' && url.pathname === '/api/recent') return { status: 200, body: { sessions: await recentSessions() } };

  if (req.method === 'GET' && url.pathname === '/api/restart-all') return { status: 200, body: restartPlan(await restartSessions()) };

  if (req.method !== 'POST') return { status: 404, body: { error: 'Not found' } };
  const body = await readJson(req);

  if (url.pathname === '/api/order') {
    if (!Array.isArray(body.ids) || !body.ids.every((id) => typeof id === 'string')) return { status: 400, body: { error: 'Bad ids' } };
    // A parked session has a tile too, so it moves like a live one.
    const { live } = await loadLive();
    const parked = Object.keys(store.state.sessions).filter((id) => store.get(id).parked);
    // Moving a tile of the circles makes the order your own: it no longer follows the admin's layout.
    const remote = cloud.remoteIds();
    if (body.ids.some((id) => remote.includes(id))) await cloud.setSettings({ follow: false });
    store.setOrder(applyNewOrder(store.state.order, body.ids, [...live.map(({ file }) => file.sessionId), ...parked, ...remote]));
    await store.save();
    return { status: 200, body: await freshSnapshotAfterWrite() };
  }

  // The app stops its server when it quits.
  if (url.pathname === '/api/stop') {
    setImmediate(stopServer);
    return { status: 200, body: { ok: true } };
  }
  const cloudResult = await cloudRoute(url.pathname, body);
  if (cloudResult) return cloudResult;
  if (url.pathname === '/api/topics') return createTopic(body);
  if (url.pathname === '/api/folder-topic') return setFolderTopic(body);
  if (url.pathname === '/api/start') return startSession(body.cwd);
  if (url.pathname === '/api/resume') return resumeSession(body.id);
  if (url.pathname === '/api/restart-all') {
    const options = { wait: body.wait === true, force: body.force === true, collect: restartSessions, liveIds: liveSessionIds, logFile: join(HOME, 'restart.log') };
    return restartAll(await restartSessions(), options);
  }

  const topicRoute = /^\/api\/topics\/([\w-]+)(?:\/(delete|snooze|wake))?$/.exec(url.pathname);
  if (topicRoute) {
    const [, topicId, topicAction] = topicRoute;
    if (topicAction === 'delete') store.deleteTopic(topicId);
    else if (topicAction) {
      // Snoozes or wakes every session of the topic at once.
      if (!store.state.topics.some((topic) => topic.id === topicId)) return { status: 404, body: { error: 'Not found' } };
      const now = Date.now();
      const snooze = topicAction === 'snooze' ? validatePatch({ ...('snoozeUntil' in body ? { snoozeUntil: body.snoozeUntil } : {}), ...('snoozeRules' in body ? { snoozeRules: body.snoozeRules } : {}) }) : null;
      if (snooze && !Object.keys(snooze).length) return { status: 400, body: { error: 'Bad snooze' } };
      if (snooze?.snoozeRules) snooze.awakeUntil = null;
      const members = Object.entries(store.state.sessions).filter(([, saved]) => saved.topic === topicId);
      for (const [id, saved] of members) {
        store.update(id, snooze ?? { snoozeUntil: null, awakeUntil: ruleSnoozeEnd(saved.snoozeRules, new Date(now)) });
      }
      if (snooze?.snoozeUntil > now) {
        await store.save();
        await parkNow(members.map(([id]) => id));
      }
    } else {
      const patch = validateTopicPatch(body);
      if (!store.updateTopic(topicId, patch)) {
        // A topic of the circles: you can only open or shut it on your own strip.
        if (!('collapsed' in patch)) return { status: 404, body: { error: 'Not found' } };
        store.state.remoteTopics = { ...store.state.remoteTopics, [topicId]: { collapsed: patch.collapsed } };
      }
    }
    await store.save();
    return { status: 200, body: await freshSnapshotAfterWrite() };
  }

  const route = /^\/api\/sessions\/([\w-]+)(?:\/(open|seen|wake|quit|takeover|takeover-cancel|handto|suggest|watch|hide))?$/.exec(url.pathname);
  if (!route) return { status: 404, body: { error: 'Not found' } };
  const [, id, action] = route;
  const now = Date.now();
  const wake = () => ({ snoozeUntil: null, awakeUntil: ruleSnoozeEnd(store.get(id).snoozeRules, new Date(now)) });
  if (action === 'quit') return quitSession(id);
  const remote = cloud.remoteIds().includes(id);
  if (action === 'takeover') return { status: 202, body: await cloud.takeOver(id) };
  if (action === 'takeover-cancel') return { status: 200, body: await cloud.cancelTakeOver(id).then(() => ({ ok: true })) };
  if (action === 'handto') return { status: 200, body: await cloud.handTo(id, String(body.userId ?? '')) };
  if (action === 'suggest') return { status: 200, body: await cloud.suggest(id, body.text) };
  if (action === 'hide') {
    store.state.hidden = [...new Set([...(store.state.hidden ?? []), id])];
    await store.save();
    return { status: 200, body: await freshSnapshotAfterWrite() };
  }
  if (action === 'watch' || (action === 'open' && remote)) {
    const link = cloud.watchLink(id);
    if (!isHeadless) execFile('/usr/bin/open', [link], () => {});
    return { status: 200, body: { url: link } };
  }
  if (action === 'open') {
    // Opening a snoozed tile wakes it: it is back in use.
    if (isSnoozed(store.get(id), now)) {
      store.update(id, wake());
      await store.save();
    }
    if (store.get(id).parked && !(await liveSessionIds()).has(id)) {
      const bounds = await resumeParked(id);
      cached = null;
      if (!bounds) return { status: 404, body: { error: 'This session cannot be resumed.' } };
      if (bounds.starting) return { status: 202, body: { ok: true, starting: true } };
      return markOpened(id, bounds);
    }
    const bounds = await focusKnownTab(id);
    const result = await (bounds ? markOpened(id, bounds) : openSession(id));
    // The next poll then reads the tab that just came forward, so its border shows at once.
    tabListAt = 0;
    cached = null;
    return result;
  }
  const actions = {
    seen: () => ({ lastSeenAt: now }),
    // Ends a one-time snooze, and skips the repeating snooze that holds now.
    wake,
  };
  const patch = actions[action]?.() ?? validatePatch(body);
  if ('notes' in patch) patch.notesAt = now;
  // New rules start fresh: an earlier Wake does not skip them.
  if ('snoozeRules' in patch) patch.awakeUntil = null;
  if ('wip' in patch) {
    const file = patch.wip === null ? null : (await readSessionFiles(SESSIONS_DIR)).find((candidate) => candidate.sessionId === id);
    if (patch.wip !== null && !file) return { status: 404, body: { error: 'This session has ended.' } };
    Object.assign(patch, file ? wipStart(patch.wip, file, now) : { wipAt: null, wipBase: null, wipEndAt: null });
  }
  if (patch.topic && store.get(id).topic !== patch.topic) {
    const members = Object.entries(store.state.sessions).filter(([, saved]) => saved.topic === patch.topic).map(([other]) => other);
    store.setOrder(moveIntoTopic(store.state.order, id, members));
  }
  store.update(id, patch);
  await store.save();
  if (patch.snoozeUntil > now) await parkNow([id]);
  return { status: 200, body: await freshSnapshotAfterWrite() };
}

/** The routes of Roost multiplayer: the account, the circles, and their settings. Null for any other path. */
async function cloudRoute(path, body) {
  // A cloud setting changes what the strip shows: the next poll builds it anew.
  const done = async (result) => {
    cached = null;
    return { status: 200, body: result ?? (await freshSnapshotAfterWrite()) };
  };
  if (path === '/api/cloud/signup') return done(await cloud.signUp(String(body.name ?? ''), { bot: body.bot === true }));
  if (path === '/api/cloud/join') return done({ circle: await cloud.join(body.link) });
  if (path === '/api/cloud/settings') return done(await cloud.setSettings(body));
  if (path === '/api/cloud/photo') return done(await cloud.setPhoto(body.photo ?? null));
  if (path === '/api/cloud/name') return done(await cloud.setName(String(body.name ?? '')));
  if (path === '/api/cloud/invite-preview') return done(await cloud.previewInvite(body.link));
  if (path === '/api/cloud/folder-rule') {
    if (typeof body.prefix !== 'string' || !isAbsolute(body.prefix) || !Array.isArray(body.circles)) return { status: 400, body: { error: 'Bad rule' } };
    return done(await cloud.setFolderRule(body.prefix, body.circles.filter((id) => typeof id === 'string')));
  }
  if (path === '/api/cloud/circles') return done(await cloud.createCircle(String(body.name ?? '')));
  if (path === '/api/cloud/share-strip') return done(await cloud.shareStrip());
  const transcripts = /^\/api\/cloud\/circles\/([\w-]+)\/transcripts$/.exec(path);
  if (transcripts) return done(await cloud.setTranscripts(transcripts[1], body.on === true));
  const removal = /^\/api\/cloud\/circles\/([\w-]+)\/members\/([\w-]+)\/remove$/.exec(path);
  if (removal) return done(await cloud.removeMember(removal[1], removal[2]));
  const plan = /^\/api\/cloud\/circles\/([\w-]+)\/(checkout|portal)$/.exec(path);
  if (plan) return done({ url: await cloud.billing(plan[1], plan[2], body.interval === 'year' ? 'year' : 'month') });
  const circle = /^\/api\/cloud\/circles\/([\w-]+)\/(invite|leave)$/.exec(path);
  if (circle) return done(circle[2] === 'invite' ? { link: await cloud.invite(circle[1], body.permission === 'watch' ? 'watch' : 'takeover') } : await cloud.leave(circle[1]).then(() => cloud.status()));
  const member = /^\/api\/cloud\/circles\/([\w-]+)\/members\/([\w-]+)$/.exec(path);
  if (member) return done(await cloud.setMember(member[1], member[2], body));
  const suggestion = /^\/api\/suggestions\/([\w-]+)\/(send|dismiss)$/.exec(path);
  if (suggestion) return done(await cloud.answerSuggestion(suggestion[1], suggestion[2] === 'send'));
  return null;
}

const server = createServer(async (req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  try {
    if (!isTrustedRequest(req)) return send(403, { error: 'Forbidden' });
    const url = new URL(req.url, `http://${req.headers.host}`);
    const { status, body } = await handleApi(req, url);
    return send(status, body);
  } catch (error) {
    console.error(error.message);
    // The cloud and take-over errors say what to do, so the strip shows them as they are.
    if (Number.isInteger(error.status)) return send(error.status >= 400 && error.status < 600 ? error.status : 500, { error: error.message });
    return send(error instanceof SyntaxError || /^Bad |^Expected|too large/.test(error.message) ? 400 : 500, { error: 'The request failed.' });
  }
});

server.listen(PORT, '127.0.0.1', async () => {
  await writeFile(join(HOME, 'server.pid'), String(process.pid));
  console.log(`roost listens on http://127.0.0.1:${PORT}`);
});
