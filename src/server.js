import { createServer } from 'node:http';
import { mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { basename, isAbsolute, join, resolve } from 'node:path';
import {
  applyNewOrder,
  defaultAvatar,
  deriveStatus,
  wipChange,
  wipStart,
  isSameProcess,
  mergeOrder,
  moveIntoTopic,
  topicForFolder,
  parseProcesses,
  lastAiTitle,
  ruleSnoozeEnd,
  ruleSnoozes,
  summarizeHistory,
  waitingForUs,
  waitingForTeam,
  inProgress,
  deadlines,
  lightColor,
  restartArgs,
  forgotten,
} from './sessions.js';
import { backFromPark, closedSessions, isSnoozed, MAX_RESUMES, parkCandidates, RESUME_PROMPT, resumeCandidates, resumeQueue, sameOpenSessions, UNTIL_REOPENED } from './park.js';
import { openStore, validatePatch, validateTopicPatch } from './store.js';
import { accountList, accountOf, currentProfiles, dpaMark, dpaMarkOf, dpaMarks, labelOf, listProfiles, LOGIN_NAME, PERSONAL, readProfileSessions, refusal, setAccountLabels, setDefaultLabel, writeLoginName } from './accounts.js';
import { shellChildren, stopSession } from './restart.js';
import { branchedFrom, configDirOf, continuePrompt, copySession, findTranscript, limitHolds, limitMark, tileOfBranch } from './continue-on.js';
import { limitUntil, placeFor, surelyFree } from './limit-move.js';
import { shareMemory } from './share.js';
import { savedUsage, usageOf } from './usage.js';
import { adapterOf, adapters, browserOn, codexOn, desktopOn, ICONS, isHeadless, main, mergeLists, t3On } from './adapters/index.js';
import { remoteControlUrl } from './adapters/browser.js';
import { listProcesses, oneLine } from './adapters/shell.js';
import { createCloud } from './cloud.js';
import { applyTiles, approvePage, createMcp, forgetTile, grokBotCommand, page, PAGE_HEADERS } from './mcp.js';
import { photoDataUrl } from './photo.js';
import { BRIEF_PROMPT, briefIsCurrent, continueInPrompt, MAX_SEND, validBrief } from './brief.js';
import * as clipboard from './clipboard.js';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const PORT = Number(process.env.ROOST_PORT ?? 4777);
const HOME = process.env.ROOST_HOME ?? join(homedir(), '.roost');
const HISTORY_FILE = process.env.ROOST_HISTORY_FILE ?? join(homedir(), '.claude', 'history.jsonl');
const LOCATION_COUNT = 5;
const RECENT_COUNT = 10;
const PROJECTS_DIR = join(homedir(), '.claude', 'projects');
const TRANSCRIPT_TAIL = 256 * 1024;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY = 1024 * 1024;
const FLASH_WAIT_MS = 25_000;
// How long Continue On waits for a session to write the handoff brief it asked for: well within the strip's 120 seconds.
const BRIEF_WAIT_MS = Number(process.env.ROOST_BRIEF_WAIT_MS ?? 90_000);
const flashWaiters = new Set();

const store = await openStore(HOME);
setDefaultLabel(store.state.defaultLabel);
setAccountLabels(store.state.accountLabels);
// A label set before Roost wrote login-name, or while it could not.
listProfiles()
  .then((profiles) => Promise.all(profiles.filter(({ name, label }) => label !== name).map((profile) => writeLoginName(profile))))
  .catch((error) => console.error(`accounts: a login-name could not be written: ${error.message}`));
const CLOUD_TICK_MS = 3000;

// The live sessions of the last list, so a click can reach a session without listing again.
let known = new Map();
// Each session without a session file as an adapter last listed it, so a click on a tab that just closed opens it again.
const lastListed = new Map();
// The live sessions, with the title and color each should show in its window.
let styled = [];

/**
 * The live sessions of every adapter. The live Claude session files and `ps` are read once, for all adapters, while each
 * adapter reads its own windows. `fresh` asks each adapter for a new window list.
 */
/** The adapters that list sessions now: the browser only once the user turned it on, Claude Desktop and T3 Code once they are there. */
function activeAdapters() {
  return adapters.filter(
    (adapter) =>
      (adapter.name !== 'browser' || browserOn(store.state.browser)) &&
      (adapter.name !== 'desktop' || desktopOn()) &&
      (adapter.name !== 't3' || t3On()) &&
      (adapter.name !== 'codex' || codexOn()) &&
      (adapter.name !== 'mcp' || Object.keys(store.state.mcp ?? {}).length > 0),
  );
}

/**
 * Whether an id is the Remote Control id of a session on a Mac: one Roost remembers (also of your other machines), or
 * one that the last list shows, also a Desktop session's. Notes from the Roost connector never land on such a session.
 */
function isBridge(id) {
  if (store.state.bridges?.[id]) return true;
  for (const session of known.values()) if (session.file.bridgeSessionId === id || session.bridges?.includes(id)) return true;
  return false;
}

// The tiles that chats and cloud sessions set through the Roost connector, after the browser: an open tab of the
// session is its tile.
adapters.push(createMcp({ store, isBridge, openUrl: (url) => openInBrowser(url), openGrokBot }));

async function loadLive({ fresh = false } = {}) {
  const shared = Promise.all([currentProfiles().then(readProfileSessions), listProcesses()]).then(([files, psOutput]) => {
    const processes = parseProcesses(psOutput);
    return { claude: files.filter((file) => isSameProcess(file, processes)), processes };
  });
  // Another adapter that fails shows nothing, and never keeps main's sessions from showing.
  const listOf = (adapter) => (adapter === main ? adapter.list(shared, { fresh }) : adapter.list(shared, { fresh }).catch(() => ({ entries: [] })));
  const listing = activeAdapters();
  const [lists, { processes }] = await Promise.all([Promise.all(listing.map(listOf)), shared]);
  const live = mergeLists(lists);
  known = new Map(live.map((session) => [session.id, session]));
  for (const session of live) if (session.file.pid === null) lastListed.set(session.id, session);
  // `windows`: main's own window list, which its refresh reads.
  return { live, processes, windows: lists[listing.indexOf(main)].windows, terminalFailed: main.failed };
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
// What the last poll knew of each session in a window of its own, to keep its tile when it ends. It is saved: a restart of the
// computer ends the sessions and Roost at once, so the sessions it finds gone when it starts again keep their tiles too.
let lastInTabs = new Map(Object.entries(store.state.open ?? {}));
// Sessions the user quits from Roost: they end without a tile.
const quitting = new Set();
const PARK_RETRY_MS = 10 * 60_000;
// Saved bridge and browser times change at most this often, and old ones are forgotten at most this often.
const SEEN_EVERY_MS = 3600_000;
let prunedAt = 0;

/**
 * Closes a snoozed, idle session and its window. The tile stays, and the session resumes when the snooze ends. `extra`
 * goes into the parked record, such as Continue On's resumedAt. Returns whether it stopped.
 */
async function park(session, processes, extra = null) {
  const { id, file } = session;
  parking.add(id);
  try {
    const shells = shellChildren(file.pid, processes);
    // A session snoozed while Claude works stops mid-turn, so it resumes with the prompt to start that work again.
    const rearm = hadWork(file, processes) || file.status !== 'idle';
    // `pid`: a poll that listed the session just before the stop still shows this process live, which is not a return.
    const parked = { cwd: file.cwd, account: file.roostAccount, pid: file.pid, args: restartArgs(processes.get(file.pid)?.command ?? ''), rearm, since: file.statusUpdatedAt ?? Date.now(), at: Date.now(), ...extra };
    store.update(id, { parked });
    await store.save();
    if (!(await stopSession(file.pid, shells))) {
      parkFailedAt.set(id, Date.now());
      store.update(id, { parked: null });
      await store.save();
      return false;
    }
    // The session has stopped: a window that does not close leaves its parked record as it is.
    await Promise.resolve(adapterOf(session).close?.(session)).catch((error) => console.error(`park: close: ${error.message}`));
    cached = null;
    return true;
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
      .filter(({ id, parkable }) => ids.includes(id) && parkable && !parking.has(id) && isSnoozed(store.get(id), now))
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
  // It comes back on the account it ran on, or not at all: it stays snoozed until the user opens it, and hears why.
  const { profile, error } = await profileFor(saved.parked.account, saved.parked.cwd);
  if (error) {
    store.update(id, { parked: { ...saved.parked, attempts: 0 }, snoozeUntil: UNTIL_REOPENED });
    await store.save();
    return { refused: error };
  }
  await store.save();
  // Without saved flags (a session restored after a crash), it starts with the flags of the + tile.
  const { from, rearm } = saved.parked;
  const prompt = rearm ? (from ? continuePrompt(labelOf(from, await currentProfiles()), profile.label) : RESUME_PROMPT) : '';
  return main.resume(id, saved.parked.cwd, { args: saved.parked.args ?? undefined, prompt, timeout: 30_000, configDir: profile.dir });
}

/**
 * The profile of the account to start a session on, or why not: an account that is not there, or a folder that is
 * marked "DPA required" on an account without a DPA. No account is personal.
 */
async function profileFor(account, cwd) {
  const name = account ?? PERSONAL;
  // The pins as they are now, not as the strip's cache last read them: a login can have moved to another plan.
  const profile = (await listProfiles()).find((candidate) => candidate.name === name);
  if (!profile) return { error: `There is no Claude account called ${name} on this Mac.` };
  const why = await refusal(profile, cwd, store.state.dpaFolders);
  return why ? { error: why } : { profile };
}

/** Ends a session and drops its tile: a running one stops through its adapter; a parked one is forgotten. */
async function quitSession(id) {
  const { live, processes } = await loadLive();
  const running = live.find((session) => session.id === id);
  if (running && !running.quittable) return { status: 409, body: { error: 'Only a session in a Terminal tab or in a screen can be quit from Roost.' } };
  quitting.add(id);
  try {
    // A refusal (409) reaches the client through the request handler.
    if (running) await adapterOf(running).quit(running, processes);
    lastInTabs.delete(id);
    store.update(id, { parked: null, snoozeUntil: null });
    await store.save();
  } finally {
    quitting.delete(id);
  }
  cached = null;
  return { status: 200, body: await freshSnapshotAfterWrite() };
}

// Sessions that Continue On moves now: one move at a time.
const moving = new Set();

/**
 * Continue On: ends the session on its account and resumes the same conversation on another one, in the same folder.
 * Its transcript is copied into the other profile first; the original stays. A folder that requires a DPA takes no
 * account without one, and a move from an account with a DPA to one without needs `confirmDpaDowngrade: true`.
 */
async function continueOn(id, body) {
  const { account, via, start, confirmDpaDowngrade, stayParked } = body ?? {};
  if (via != null) return continueInApp(id, via, start, confirmDpaDowngrade === true);
  if (!SESSION_ID.test(id)) return { status: 404, body: { error: 'Not found' } };
  if (typeof account !== 'string' || !LOGIN_NAME.test(account)) return { status: 400, body: { error: 'Bad account' } };
  if (moving.has(id) || parking.has(id) || resuming.has(id)) return { status: 409, body: { error: 'Roost is closing, opening or moving this session already.' } };
  moving.add(id);
  try {
    return await moveSession(id, account, confirmDpaDowngrade === true, stayParked === true);
  } finally {
    moving.delete(id);
  }
}

/**
 * Continue On ▸ another app: a new session of that app in the same folder, which starts from this session's handoff
 * brief. A brief that is missing or older than the last turn is asked for first, through Send; when none comes within
 * BRIEF_WAIT_MS, it answers 202 with `asked`, and Continue On again takes the brief. The app counts as one without a
 * DPA: a folder that requires one refuses it before anything else, and a session on an account with a DPA needs
 * `confirmDpaDowngrade: true` once nothing else stands in the way. This session keeps running in its own app.
 */
async function continueInApp(id, via, startId, confirmed) {
  if (typeof via !== 'string' || typeof startId !== 'string') return { status: 400, body: { error: 'Bad app' } };
  const start = activeAdapters().find((adapter) => adapter.name === via)?.starts?.find((candidate) => candidate.id === startId && candidate.folder === true);
  if (!start) return { status: 404, body: { error: 'Unknown app' } };
  if (moving.has(id)) return { status: 409, body: { error: 'Roost is moving this session already.' } };
  moving.add(id);
  try {
    const session = await findLive(id);
    const saved = store.get(id);
    const parked = !session && saved.parked ? saved.parked : null;
    if (!session && !parked) return { status: 404, body: { error: 'This session has ended.' } };
    const file = session?.file ?? { cwd: parked.cwd, roostAccount: parked.account, statusUpdatedAt: parked.since };
    const app = start.app ?? start.label;
    if (session?.adapter === via) return { status: 400, body: { error: `This session runs in ${app} already.` } };
    if (!file.cwd || !(await isFolder(file.cwd))) return { status: 409, body: { error: 'This session has no folder to continue in.' } };
    const refused = await otherAppRefusal(file.cwd);
    if (refused) return { status: 409, body: { error: refused } };
    if (session && isWorking(session.file)) return { status: 409, body: { error: 'Claude is in the middle of a turn in this session. Continue once the turn has ended.' } };
    let brief = saved.brief;
    const current = briefIsCurrent(brief, file);
    if (!current && !(session && canSend(session))) return { status: 409, body: { error: 'This session has no handoff brief from after its last turn, and Roost cannot ask it for one. Ask it to write its handoff brief, then try again.' } };
    const account = file.roostAccount ? accountOf(file.roostAccount, await listProfiles()) : null;
    if (account?.dpa && !confirmed) {
      return { status: 409, body: { confirm: 'dpa', error: `${account.label} has a DPA, and Roost cannot tell which account ${app} uses. Confirm that this session's handoff brief goes to ${app}.` } };
    }
    if (!current) {
      const asked = Date.now();
      const sendError = await adapterOf(session).sendText(session, BRIEF_PROMPT).then(() => null, (error) => error);
      if (sendError) return { status: 409, body: { error: sendError.message } };
      brief = await briefSince(id, asked);
      // The strip waits 120 seconds for an answer: it gets one before that, and the session goes on writing.
      if (!brief) return { status: 202, body: { asked: true, app, message: `Roost asked this session for its handoff brief, and it has not posted one yet. Continue On ▸ ${app} again once it has.` } };
    }
    const prompt = continueInPrompt(saved.title || saved.seenTitle || id.slice(0, 8), brief.text);
    // The file lets Codex read the prompt in its shell, without the prompt in the command.
    const promptFile = briefFile(id);
    await mkdir(join(HOME, 'briefs'), { recursive: true, mode: 0o700 });
    await writeFile(promptFile, prompt, { mode: 0o600 });
    if (start.prompt) {
      const bounds = await start.run(file.cwd, { prompt, promptFile });
      if (Array.isArray(bounds)) flashWindow(bounds);
      return { status: 200, body: { ok: true, app, clipboard: false } };
    }
    // The app first: one that does not start leaves the clipboard as it was.
    const bounds = await start.run(file.cwd);
    if (Array.isArray(bounds)) flashWindow(bounds);
    const copied = await clipboard.copy(prompt).then(() => true, () => false);
    const where = copied ? 'so Roost put the brief on the clipboard, in place of what was on it: paste it into the new session.' : `and Roost could not put the brief on the clipboard. It is in ${promptFile}.`;
    return { status: 200, body: { ok: true, app, clipboard: copied, message: `${app} takes no first prompt from Roost, ${where}` } };
  } finally {
    moving.delete(id);
  }
}

/** The first prompt that Continue On gives another app, in a file only this user can read. `id` is a route's [\w-]+. */
const briefFile = (id) => join(HOME, 'briefs', `${id}.md`);

/** The session's brief once it is written at or after `since`, or null when none comes in time. */
async function briefSince(id, since) {
  for (const end = Date.now() + BRIEF_WAIT_MS; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 250))) {
    const brief = store.get(id).brief;
    if (brief?.at >= since) return brief;
  }
  return null;
}

/**
 * `stayParked`: a snoozed or closed session moves without opening, for `roost move`. `notice`: { from, to, at } when Roost
 * moves it by itself, for the tile to say.
 */
async function moveSession(id, account, confirmed, stayParked = false, notice = null) {
  // The pins as they are now: a login can have moved to another plan.
  const profiles = await listProfiles();
  const target = profiles.find(({ name }) => name === account);
  if (!target) return { status: 400, body: { error: `There is no Claude account called ${account} on this Mac.` } };
  const { live, processes } = await loadLive({ fresh: true });
  const running = live.find((session) => session.id === id);
  const saved = store.get(id);
  const parked = !running && saved.parked ? saved.parked : null;
  if (!parked && (!running || running.adapter !== main.name || running.file.pid == null)) return { status: 404, body: { error: 'Only a Claude Code session in a Terminal window, tmux or a screen can continue on another account.' } };
  if (running?.handle?.jobId) return { status: 409, body: { error: 'A background session cannot continue on another account: attach to it, or stop it and resume it there.' } };
  // A stop mid-turn would lose the turn: the user ends it first.
  if (running && ['busy', 'waiting'].includes(running.file.status)) return { status: 409, body: { error: 'Claude is in the middle of a turn in this session. Continue On once the turn has ended, or press Esc in the session first.' } };
  const from = (running ? running.file.roostAccount : parked.account) ?? PERSONAL;
  const cwd = running ? running.file.cwd : parked.cwd;
  if (from === account) return { status: 400, body: { error: `This session runs on ${target.label} already.` } };
  const source = profiles.find(({ name }) => name === from);
  if (!source) return { status: 409, body: { error: `The account this session ran on, ${from}, is no longer on this Mac.` } };
  if (!(await isFolder(cwd))) return { status: 409, body: { error: `The session's folder ${cwd} is not there.` } };
  // The folder rule first: no confirmation overrides it.
  const why = await refusal(target, cwd, store.state.dpaFolders);
  if (why) return { status: 409, body: { error: why } };
  if ((source.dpa || source.unclear) && !target.dpa && !confirmed) {
    return { status: 409, body: { confirm: 'dpa', error: `${source.label} ${source.dpa ? 'has a DPA' : 'may have a DPA: Roost cannot tell its plan,'} and ${target.label} has none. Confirm that this conversation, with the files Claude read in it, moves from ${source.label} to ${target.label}.` } };
  }
  const folder = await findTranscript(configDirOf(source), id, cwd);
  if (!folder) return { status: 409, body: { error: `Roost found no transcript of this session in ${join(configDirOf(source), 'projects')}, so it cannot move it.` } };

  // Parked on its own account until the copy is there, so a crash in between brings it back where it was; `resumedAt`
  // keeps the poll from resuming it during the copy.
  if (running) {
    if (!(await park(running, processes, { resumedAt: Date.now() }))) return { status: 409, body: { error: 'Claude did not stop, so the session stays on its account.' } };
  } else {
    store.update(id, { parked: { ...parked, resumedAt: Date.now(), attempts: 0 } });
  }
  const stays = Boolean(parked) && stayParked;
  // It moves to be used: a snooze ends, as with Open.
  store.update(id, stays ? { limit: null } : { limit: null, snoozeUntil: null, awakeUntil: ruleSnoozeEnd(saved.snoozeRules, new Date()) });
  await store.save();
  const copyError = await copySession(configDirOf(source), configDirOf(target), folder, id).then(() => null, (error) => error);
  if (copyError) {
    if (stays) store.update(id, { parked });
    else await resumeParked(id);
    await store.save();
    cached = null;
    return { status: 500, body: { error: `Roost could not copy the session to ${target.label} (${copyError.message}), so it ${stays ? 'stays' : 'resumed it'} on ${source.label}.` } };
  }
  // The folder's memory goes along, as far as the DPA border lets it; without it the session still works.
  const personal = profiles.find(({ dir }) => !dir);
  if (target.dir && personal) await shareMemory(personal, target, folder).catch((error) => console.error(`move: memory: ${error.message}`));
  if (stays) {
    store.update(id, { parked: { ...parked, account, from }, moved: account, limitMove: null });
    await store.save();
    cached = null;
    return { status: 200, body: { ok: true, parked: true } };
  }
  store.update(id, { parked: { ...store.get(id).parked, account, from, attempts: 0 }, moved: account, limitMove: notice });
  await store.save();
  const bounds = await resumeParked(id);
  cached = null;
  if (bounds?.refused) return { status: 409, body: { error: bounds.refused } };
  if (Array.isArray(bounds)) flashWindow(bounds);
  return { status: 200, body: await freshSnapshotAfterWrite() };
}

/** A turn that ended on a usage limit, from Roost's StopFailure hook: the tile shows it until the session works again. */
async function markLimit(id, body) {
  const message = body?.message;
  if (!SESSION_ID.test(id)) return { status: 404, body: { error: 'Not found' } };
  if (message != null && typeof message !== 'string') return { status: 400, body: { error: 'Bad message' } };
  store.update(id, { limit: limitMark(message, Date.now()) });
  await store.save();
  cached = null;
  return { status: 200, body: { ok: true } };
}

// How long a tile says that Roost moved it to another account by itself.
const LIMIT_NOTICE_MS = 3600_000;
// How long a click waits for the usage of the logins before it takes the saved one.
const CLICK_WAIT_MS = 5000;
// A headless server (the tests, a server without a Mac) starts no Claude to ask.
const askUsage = isHeadless ? savedUsage : usageOf;

/** Where the parked session goes when its account is at its limit (placeFor), with `from` and `until`; null: nowhere. */
async function placeAtLimit(id, clicked) {
  const { parked, limit } = store.get(id);
  const profiles = await listProfiles();
  const from = profiles.find(({ name }) => name === (parked.account ?? PERSONAL));
  if (!from || profiles.length < 2) return null;
  // The session's own mark also knows a limit that the usage does not name, such as one of a single model. A mark that
  // Roost took from the usage says nothing new.
  const marked = !limit?.fromUsage && limit?.resetsAt > Date.now() ? limit.resetsAt : null;
  if (clicked && !marked && surelyFree(await savedUsage(from), Date.now())) return null;
  const usage = async (profile) => {
    if (!clicked) return askUsage(profile);
    const late = delay(CLICK_WAIT_MS, null, { ref: false });
    return (await Promise.race([askUsage(profile), late])) ?? savedUsage(profile);
  };
  const until = limitUntil(await usage(from), Date.now()) ?? marked;
  if (!until) return null;
  const allowed = [];
  for (const profile of profiles) if (profile !== from && !(await refusal(profile, parked.cwd, store.state.dpaFolders))) allowed.push(profile);
  const others = await Promise.all(allowed.map(async (profile) => ({ profile, usage: await usage(profile) })));
  const place = placeFor(from, until, others, Date.now());
  return place && { ...place, from, until };
}

// One return per session: a click and the poll can ask for the same one at once.
const returning = new Map();

const awake = (id) => ({ snoozeUntil: null, awakeUntil: ruleSnoozeEnd(store.get(id).snoozeRules, new Date()) });

/**
 * A parked session comes back, when its snooze ends or on a click (`clicked`): on its own account, or when that one is at
 * its usage limit on another of the same kind, as Continue On moves it. When only other accounts have room, it does not
 * open: it answers `{ ask, from }`, and sleeps until an account of its kind has room again. `stay` resumes it on its own
 * account all the same. A click ends the snooze only once it is clear where the session opens, so no poll takes it over.
 */
async function bringBack(id, { clicked = false, stay = false } = {}) {
  if (stay) {
    await returning.get(id)?.catch(() => {});
    store.update(id, awake(id));
    return resumeParked(id);
  }
  if (!returning.has(id)) returning.set(id, comeBack(id, clicked).finally(() => returning.delete(id)));
  return returning.get(id);
}

/** A click on a session that Roost closes or moves now: awake, it opens at the first poll after that. */
async function wakeSoon(id) {
  store.update(id, awake(id));
  await store.save();
}

async function comeBack(id, clicked) {
  const resume = () => {
    if (clicked) store.update(id, awake(id));
    return resumeParked(id);
  };
  // A start that runs, or ran and is tried again, has its account already: a second one would copy a session in use.
  if (resuming.has(id) || !store.get(id).parked || (store.get(id).parked.attempts ?? 0) > 0) return resume();
  if (moving.has(id) || parking.has(id)) {
    if (clicked) await wakeSoon(id);
    return { starting: true };
  }
  moving.add(id);
  try {
    const snooze = () => JSON.stringify([store.get(id).snoozeUntil, store.get(id).awakeUntil, store.get(id).snoozeRules]);
    const before = snooze();
    // Without an answer it comes back as it always did.
    const place = await placeAtLimit(id, clicked).catch((error) => console.error(`limit: ${error.message}`));
    // The user can have quit it, or snoozed or woken it, while Claude Code answered: that counts.
    const saved = store.get(id);
    if (!saved.parked || snooze() !== before || (!clicked && isSnoozed(saved, Date.now()))) return { starting: true };
    if (place?.ask) {
      if (!(saved.limit?.resetsAt > Date.now())) store.update(id, { limit: { at: Date.now(), resets: null, resetsAt: place.until, fromUsage: true } });
      if (!isSnoozed(saved, Date.now())) store.update(id, { snoozeUntil: place.retry });
      await store.save();
      cached = null;
      return { ask: place.ask, from: place.from };
    }
    if (place?.move) {
      const { name } = place.move;
      const moved = await moveSession(id, name, false, false, { from: place.from.name, to: name, at: Date.now() });
      if (moved.status === 200) return { moved: true };
      // The copy failed, and it came back on its own account.
      if (moved.status === 500) return { starting: true };
      if (store.get(id).parked?.account === name) return { refused: moved.body.error };
      // Nothing moved, such as a session without a transcript.
      console.error(`limit: ${moved.body.error}`);
    }
  } finally {
    moving.delete(id);
  }
  return resume();
}

// A click may have resumed the session while it waited in the queue.
const queueResume = resumeQueue((id) => (resumeCandidates({ [id]: store.get(id) }, new Set(), Date.now()).length ? bringBack(id) : null));

// A moved session that Claude has not branched within a day of its start goes on under its own id: a later branch is the user's.
const BRANCH_AFTER_MS = 86_400_000;

/** The tile of a session that Continue On moved goes to the branch Claude Code made of it there. Returns whether one did. */
async function followBranches(live, liveIds, now) {
  let changed = false;
  for (const { id, file } of live) {
    if (!store.get(id).moved || !(now - file.startedAt > BRANCH_AFTER_MS)) continue;
    store.update(id, { moved: null });
    changed = true;
  }
  const gone = Object.entries(store.state.sessions).filter(([id, saved]) => saved.moved && !liveIds.has(id) && !parking.has(id));
  if (!gone.length) return changed;
  const accounts = new Set(gone.map(([, saved]) => saved.moved));
  const profiles = await currentProfiles();
  for (const { id, file } of live) {
    const profile = file.roostAccount && accounts.has(file.roostAccount) ? profiles.find(({ name }) => name === file.roostAccount) : null;
    const from = profile ? await branchedFrom(configDirOf(profile), id, file.cwd).catch(() => null) : null;
    if (!from || from === id || liveIds.has(from) || store.get(from).moved !== file.roostAccount) continue;
    store.state.sessions[id] = tileOfBranch(store.get(from), store.get(id));
    delete store.state.sessions[from];
    lastInTabs.delete(from);
    for (const bridge of Object.values(store.state.bridges ?? {})) if (bridge.owner === from) bridge.owner = id;
    const order = store.state.order.filter((one) => one !== id);
    store.setOrder(order.includes(from) ? order.map((one) => (one === from ? id : one)) : store.state.order);
    changed = true;
  }
  return changed;
}

async function snapshot() {
  const { live: listed, processes, terminalFailed } = await loadLive();
  // A connector tile removed or expired while the list ran is gone: nothing of it is written back.
  const live = listed.filter((session) => session.adapter !== 'mcp' || store.state.mcp?.[session.id]);
  const now = Date.now();
  let changed = false;

  const liveIds = new Set(live.map(({ id }) => id));
  // Every Remote Control session Roost sees, with its local session: its tab never becomes a tile of its own, also after
  // that session ended, was quit, or came back without Remote Control.
  const bridges = (store.state.bridges ??= {});
  const remember = (bridgeId, owner) => {
    const bridge = bridges[bridgeId];
    if (bridge?.owner === owner && now - bridge.seenAt < SEEN_EVERY_MS) return;
    bridges[bridgeId] = { owner, seenAt: now };
    changed = true;
  };
  // The tab of your session on another machine is a place of its remote tile, not a tile of its own.
  for (const [id, bridgeId] of cloud.remoteBridges()) remember(bridgeId, id);
  for (const { id, file, bridges: shownIn = [] } of live) {
    if (file.bridgeSessionId) remember(file.bridgeSessionId, id);
    for (const bridgeId of shownIn) remember(bridgeId, id);
    // A session without a session file, such as a browser tab, is forgotten 30 days after it was last listed.
    if (file.pid === null && !(now - (store.get(id).listedAt ?? 0) < SEEN_EVERY_MS)) {
      store.update(id, { listedAt: now });
      changed = true;
    }
  }
  if (!(now - prunedAt < SEEN_EVERY_MS)) {
    prunedAt = now;
    const old = forgotten(store.state, liveIds, now);
    for (const id of old.sessions) delete store.state.sessions[id];
    for (const id of old.bridges) delete bridges[id];
    if (old.sessions.length) store.setOrder(store.state.order.filter((id) => !old.sessions.includes(id)));
    changed ||= old.sessions.length + old.bridges.length > 0;
  }
  if (await followBranches(live, liveIds, now)) changed = true;
  for (const { id, file } of live) {
    const saved = store.get(id);
    if (saved.parked && backFromPark(saved.parked, file)) {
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
  // Every session in a window of its own, also when its tab was not found: a closed window loses its tab a moment
  // before Claude exits, and a session missing here when it ends would lose its tile.
  const inTabs = new Map(
    live
      .filter(({ ownWindow }) => ownWindow)
      .map(({ id, file }) => [id, { cwd: file.cwd, account: file.roostAccount, args: restartArgs(processes.get(file.pid)?.command ?? ''), rearm: hadWork(file, processes), since: file.statusUpdatedAt ?? now }]),
  );
  if (!sameOpenSessions(lastInTabs, inTabs)) {
    store.state.open = Object.fromEntries(inTabs);
    changed = true;
  }
  lastInTabs = inTabs;
  for (const candidate of parkCandidates(live, store.get, now)) {
    const { id } = candidate;
    if (!parking.has(id) && !(now - (parkFailedAt.get(id) ?? 0) < PARK_RETRY_MS)) park(candidate, processes).catch((error) => console.error(`park: ${error.message}`));
  }
  for (const id of resumeCandidates(store.state.sessions, liveIds, now)) queueResume(id);
  // A parked session keeps its tile: the strip shows it from what Roost saved when it closed it.
  const parkedTiles = Object.entries(store.state.sessions)
    .filter(([id, saved]) => saved.parked && !liveIds.has(id))
    .map(([id, saved]) => ({
      id,
      // The adapter that resumes it.
      adapter: main.name,
      file: { sessionId: id, pid: null, status: 'idle', statusUpdatedAt: saved.parked.since, cwd: saved.parked.cwd, name: saved.seenTitle, startedAt: null, roostAccount: saved.parked.account ?? PERSONAL },
      parked: true,
    }));
  const tiles = [...live.filter(({ id }) => !bridges[id]), ...parkedTiles];

  const ordered = new Set(store.state.order);
  const merged = mergeOrder(store.state.order, tiles.map(({ id }) => id));
  if (merged.length !== store.state.order.length) {
    store.setOrder(merged);
    // A new session in a folder with a topic rule joins that topic.
    for (const { id, file } of live) {
      if (!ordered.has(id)) fileIntoFolderTopic(file);
    }
    changed = true;
  }

  const topicIds = new Set(store.state.topics.map((topic) => topic.id));
  const profiles = await currentProfiles();
  const rank = new Map(store.state.order.map((id, index) => [id, index]));
  const toPaint = [];
  const sessions = tiles
    .sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity))
    .map((session) => {
      const { id, adapter, file, title: shownTitle = '', screenName = null, openable = false, front = null, parked = false } = session;
      let saved = store.get(id);
      // A woken session ignores its repeating snooze until that snooze would have ended.
      const snoozedByRule = !(saved.awakeUntil > now) && ruleSnoozes(saved.snoozeRules, new Date(now));
      const facts = { rawStatus: file.status, statusUpdatedAt: file.statusUpdatedAt, now };
      const beingWatched = front === 'active';
      if (beingWatched && file.status === 'idle' && deriveStatus({ ...facts, lastSeenAt: saved.lastSeenAt }) === 'needs-me') {
        store.update(id, { lastSeenAt: now });
        saved = store.get(id);
        changed = true;
      }
      if (saved.limit && !limitHolds(saved.limit, file, now)) {
        store.update(id, { limit: null });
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
      const title = saved.title || shownTitle || file.name || id.slice(0, 8);
      // Seen in Roost, or in the session's own app, such as Claude Desktop.
      const lastSeenAt = Math.max(saved.lastSeenAt ?? 0, session.seenAt ?? 0);
      // The Recent menu shows this title once the session has ended.
      if (saved.seenTitle !== title) {
        store.update(id, { seenTitle: title });
        saved = store.get(id);
        changed = true;
      }
      if (!parked) toPaint.push({ session, color: saved.color, title: saved.photo || !saved.emoji ? title : `${saved.emoji} ${title}` });
      // The session's page on claude.ai while Remote Control is on: "Open in Browser" opens it, also without a tab.
      const rcUrl = parked ? null : remoteControlUrl(file.bridgeSessionId);
      return {
        id,
        pid: file.pid,
        title,
        autoTitle: shownTitle || file.name || '',
        folder: basename(file.cwd ?? ''),
        cwd: file.cwd ?? null,
        status: deriveStatus({ ...facts, snoozeUntil: saved.snoozeUntil, snoozedByRule, wip: wipText != null, lastSeenAt }),
        // What a snoozed tile shows under the cursor: its status as if it were awake.
        awakeStatus: deriveStatus({ ...facts, wip: wipText != null, lastSeenAt }),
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
        // The picture until the user sets one, served at /api/icons/<icon>.
        icon: session.icon ?? null,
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
        // The Claude account whose profile runs it: { name, dpa }. Null for a session of no profile, such as a browser tab.
        account: accountOf(file.roostAccount, profiles),
        // A Claude Code session that Roost can end and resume: POST /api/sessions/<id>/continue-on moves it to another account.
        canContinueOn: Boolean(file.roostAccount) && (parked || (adapter === main.name && !session.handle?.jobId)),
        // The last turn ended on the account's usage limit: { at, resets, resetsAt }, until the session works again.
        limit: saved.limit ?? null,
        // Roost moved it by itself as it came back, because its account was at its limit: { from, to, at }, for an hour.
        limitMove: saved.limitMove && now - saved.limitMove.at < LIMIT_NOTICE_MS ? { from: labelOf(saved.limitMove.from, profiles), to: labelOf(saved.limitMove.to, profiles), at: saved.limitMove.at } : null,
        // The adapter that shows the session, such as terminal, screen or browser.
        via: adapter,
        // Other adapters that show it too, such as the browser for a session that Remote Control shows on claude.ai.
        alsoOpenIn: (session.alsoOpenIn ?? []).map((place) => place.adapter),
        // Set by a chat or a cloud session through the Roost connector: the menu has Remove.
        mcp: Boolean(store.state.mcp?.[id]),
        rcUrl,
        // Roost can type /remote-control into it: POST /api/sessions/<id>/remote-control.
        rcCanStart: !parked && !rcUrl && canTypeRemoteControl(session, now),
        // Roost can type a prompt into it: POST /api/sessions/<id>/send.
        canSend: !parked && canSend(session),
        // When the session last wrote its handoff brief, and whether no turn ended well after that.
        briefAt: saved.brief?.at ?? null,
        briefCurrent: briefIsCurrent(saved.brief, file),
        screenName,
        parked,
        openable: openable || parked,
        front,
      };
    });

  styled = toPaint;
  if (changed) await store.save();
  // The circles add their sessions and topics, and what they ask of yours.
  const shown = cloud.decorate({ sessions, topics: store.state.topics, order: store.state.order });
  return {
    sessions: shown.sessions,
    topics: shown.topics,
    terminalFailed,
    // Why an adapter cannot list its sessions, such as a browser that Roost may not read.
    adapters: activeAdapters().map(({ name, failed, reason = null }) => ({ name, failed, reason })),
    // Whether the claude.ai tabs in Chrome and Safari are tiles: POST /api/browser { on } switches it.
    browser: browserOn(store.state.browser),
    // Every Claude account on the Mac, for the + menu and the Accounts menu, and the folders that require a DPA.
    accounts: accountList(profiles),
    dpaFolders: dpaMarks(store.state.dpaFolders).map(({ path }) => path),
    // What the + menu can start besides a session in a folder.
    // A start with a folder names its app, which Continue On offers for another session's work.
    starts: activeAdapters().flatMap(({ name, starts = [] }) => starts.map(({ id, label, folder, app }) => ({ via: name, id, label, folder: folder === true, app: folder === true ? (app ?? label) : null }))),
    cloud: cloud.status(),
    headless: isHeadless,
  };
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
  const { live } = await loadLive({ fresh: true });
  return live.find((session) => session.id === id) ?? null;
}

/** Opens the session through its own adapter, or through `via`, another adapter that shows it too (`alsoOpenIn`). */
async function openSession(id, via = null) {
  const found = await findLive(id);
  // A session without a session file that left the list, such as a closed tab, opens again as it was last listed: the
  // browser opens its URL.
  const session = via ? found?.alsoOpenIn?.find((place) => place.adapter === via) : (found ?? lastListed.get(id));
  // No tab yet: the browser opens the session's Remote Control page by its URL.
  const rcUrl = via === 'browser' && found && !session ? remoteControlUrl(found.file.bridgeSessionId) : null;
  if (rcUrl) return markOpened(id, await openInBrowser(rcUrl));
  if (!session) return { status: 404, body: { error: via && found ? `This session is not open in the ${via}.` : 'This session has ended.' } };
  try {
    return markOpened(id, await adapterOf(session).open(session));
  } catch (error) {
    if (error.status === 409) return { status: 409, body: { error: error.message } };
    throw error;
  }
}

/**
 * Opens a claude.ai page: through the browser adapter while it is on, which brings `tab` to the front when there is
 * one, else with `open`.
 */
async function openInBrowser(url, tab = null) {
  const browser = activeAdapters().find((adapter) => adapter.name === 'browser');
  if (browser) return browser.open(tab ?? { handle: { browser: null, url } });
  if (!isHeadless) execFile('/usr/bin/open', [url], () => {});
  return null;
}

/** Opens a Grok Bot link: only Grok Bot itself or a conversation's link, as grokBotCommand allows. */
async function openGrokBot(url) {
  const command = grokBotCommand(url);
  if (command && !isHeadless) execFile(...command, () => {});
  return null;
}

/** Your session on another machine: its Remote Control page, in its tab when the browser lists one. */
async function openRemoteControl(id) {
  const bridgeId = cloud.remoteBridges().get(id);
  const url = remoteControlUrl(bridgeId);
  if (!url) return null;
  const { live } = await loadLive({ fresh: true });
  await openInBrowser(url, live.find((session) => session.adapter === 'browser' && session.id === bridgeId));
  return { status: 200, body: { url } };
}

// When Roost last typed /remote-control into each session. Until the session shows Remote Control or this time passes, it
// does not type it again: the first time, Claude asks to confirm, and a second command would land in that question.
const rcSentAt = new Map();
const RC_COOLDOWN_MS = 60_000;

/** A running session in a Terminal tab, a screen or a tmux pane, whose adapter can type into it: Send. */
function canSend(session) {
  return session.file.pid !== null && Boolean(session.handle?.tab || session.handle?.screenName || session.handle?.tmux) && Boolean(adapterOf(session)?.sendText);
}

/**
 * Claude is not waiting for a prompt: it works, asks a question, runs a shell command, or has a status Roost does not
 * know. Typed text would land in that turn, answer the question or go to the shell.
 */
function isWorking(file) {
  return file.status !== 'idle' || Boolean(file.waitingFor);
}

/**
 * Why Roost does not type this prompt, or null. Claude Code runs a prompt that starts with `!` as a shell command, with
 * no permission asked, so Roost never sends one: it checks the line as the adapters type it.
 */
function promptRefusal(text) {
  return oneLine(text).trim().startsWith('!') ? 'A prompt that starts with ! runs as a shell command in Claude Code, without asking, so Roost does not send it.' : null;
}

/** A running session in a Terminal tab, a screen or a tmux pane, which Roost may type /remote-control into now. */
function canTypeRemoteControl(session, now) {
  return canSend(session) && !(now - (rcSentAt.get(session.id) ?? 0) < RC_COOLDOWN_MS);
}

/**
 * Send: types a prompt into a session and sends it, as if the user typed it. Only from the local API: never from the
 * circles or the Roost connector. Refused while Claude works or asks a question.
 */
async function sendToSession(id, text) {
  if (typeof text !== 'string' || !oneLine(text).trim() || text.length > MAX_SEND) return { status: 400, body: { error: 'Bad text' } };
  const refused = promptRefusal(text);
  if (refused) return { status: 400, body: { error: refused } };
  const session = await findLive(id);
  if (!session || !canSend(session)) return { status: 409, body: { error: 'Roost can only type into a running session in a Terminal tab, a screen or a tmux pane.' } };
  if (isWorking(session.file)) return { status: 409, body: { error: 'Claude is in the middle of a turn in this session, or asks a question. Send once it waits for you.' } };
  try {
    await adapterOf(session).sendText(session, text.trim());
  } catch (error) {
    return { status: 409, body: { error: error.message } };
  }
  return { status: 200, body: { ok: true } };
}

/**
 * Stores the session's handoff brief, or removes it with null, with the copy that Continue On left for another app. A
 * teammate's tile of the circles takes none.
 */
async function setBrief(id, body) {
  if (cloud.remoteIds().includes(id)) return { status: 404, body: { error: 'Not found' } };
  const text = validBrief(body?.brief);
  store.update(id, { brief: text === null ? null : { text, at: Date.now() } });
  if (text === null) await rm(briefFile(id), { force: true });
  await store.save();
  cached = null;
  return { status: 200, body: { ok: true } };
}

/**
 * What an orchestrator reads in one call: every running session on this Mac, with its notes and handoff brief, never a
 * transcript. A teammate's session of the circles is not in it, and neither is a tile of the Roost connector: notes that
 * come from the cloud never land on a session on the Mac, and the orchestrator types what it reads into them.
 */
async function overview() {
  const { sessions } = await latestSnapshot();
  return {
    sessions: sessions
      .filter((tile) => !tile.remote && !tile.parked && tile.via !== 'mcp' && !store.state.mcp?.[tile.id])
      .map((tile) => {
        const brief = store.get(tile.id).brief ?? null;
        return {
          id: tile.id,
          title: tile.title,
          app: tile.via,
          account: tile.account?.name ?? null,
          status: tile.status,
          cwd: tile.cwd,
          canSend: tile.canSend,
          notes: tile.notes,
          notesAt: tile.notesAt,
          brief: brief?.text ?? null,
          briefAt: brief?.at ?? null,
          briefCurrent: tile.briefCurrent,
        };
      }),
  };
}

/** Types /remote-control into an idle session, which turns Remote Control on, and brings it forward for Claude's question. */
async function turnOnRemoteControl(id) {
  const session = await findLive(id);
  // Typed again, the command opens a panel to disconnect.
  if (session && remoteControlUrl(session.file.bridgeSessionId)) return { status: 409, body: { error: 'Remote Control is already on.' } };
  if (session && rcSentAt.has(id) && !canTypeRemoteControl(session, Date.now())) return { status: 409, body: { error: 'Roost just asked for Remote Control. Answer Claude in the session window.' } };
  if (!session || !canTypeRemoteControl(session, Date.now())) return { status: 409, body: { error: 'Roost can only turn on Remote Control in a running session in a Terminal tab or a screen.' } };
  const adapter = adapterOf(session);
  // While Claude works or asks a question, the text would land in that turn or answer the question.
  if (session.file.status !== 'idle' || session.file.waitingFor) return { status: 409, body: { error: 'Claude is busy in this session. Turn on Remote Control once it waits for you.' } };
  try {
    await adapter.sendText(session, '/remote-control');
  } catch (error) {
    return { status: 409, body: { error: error.message } };
  }
  rcSentAt.set(id, Date.now());
  // The first time, Claude asks to confirm in its window: bring it forward. Without a window (a server), nothing opens.
  flashWindow(await adapter.open(session).catch(() => null));
  return { status: 200, body: await freshSnapshotAfterWrite() };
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
    /** The projects folder of the account a session runs on, or ran on when it was closed; null for the default login's. */
    async projectsDir(id) {
      const account = store.get(id).parked?.account ?? known.get(id)?.file.roostAccount ?? PERSONAL;
      const profile = account === PERSONAL ? null : (await currentProfiles()).find(({ name }) => name === account);
      return profile ? join(configDirOf(profile), 'projects') : null;
    },
    /** Stops a session for a take-over, the way a closed window does, and closes its window. */
    async stopForHandoff(session) {
      const { processes } = await loadLive();
      const { pid } = session.file;
      if (!(await stopSession(pid, shellChildren(pid, processes)))) throw new Error('The session did not stop.');
      await adapterOf(session).close?.(session);
      cached = null;
    },
    async startClaude(cwd, id, prompt) {
      const { error } = await profileFor(PERSONAL, cwd);
      if (error) throw Object.assign(new Error(error), { status: 409 });
      flashWindow(await main.resume(id, cwd, { prompt, timeout: 30_000 }));
    },
    async sendText(id, text) {
      const session = await findLive(id);
      if (!session) throw Object.assign(new Error('This session is not running. Open it first.'), { status: 409 });
      const adapter = adapterOf(session);
      if (!adapter.sendText) throw Object.assign(new Error('This session cannot take a prompt from Roost.'), { status: 409 });
      const refused = promptRefusal(text);
      if (refused) throw Object.assign(new Error(refused), { status: 409 });
      await adapter.sendText(session, text);
    },
    /** Stores the tiles the connector picked up; the next poll shows them. */
    async applyTiles(tiles) {
      await applyTiles(store, tiles, { isBridge, photo: (url) => photoDataUrl(url) });
      cached = null;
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
  const running = new Set(live.map(({ id }) => id));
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
  // The Recent menu lists the sessions of ~/.claude/history.jsonl: personal ones.
  const { error } = await profileFor(PERSONAL, session.cwd);
  if (error) return { status: 409, body: { error } };
  flashWindow(await main.resume(session.id, session.cwd));
  return { status: 200, body: { ok: true } };
}

/** Why another app may not start in the folder, or null: Roost cannot tell its account, so it counts as one without a DPA. */
async function otherAppRefusal(cwd) {
  const covered = await dpaMarkOf(store.state.dpaFolders, cwd);
  return covered ? `${covered.at} requires a Claude account with a DPA (Team or Enterprise). Roost cannot tell which account another app uses, so it did not start it. Start Claude there on a Team or Enterprise account.` : null;
}

/**
 * Starts a session in a folder through main, or one of another adapter's `starts`, such as a new chat in the browser, or a
 * Claude Desktop or T3 Code session, which also takes the folder.
 */
async function startSession({ cwd, via, id, account }) {
  const goodFolder = async () => typeof cwd === 'string' && cwd.length <= 1024 && isAbsolute(cwd) && (await isFolder(cwd));
  if (via && cwd != null) {
    const refused = (await goodFolder()) && (await otherAppRefusal(cwd));
    if (refused) return { status: 409, body: { error: refused } };
  }
  if (via) {
    const start = activeAdapters().find((adapter) => adapter.name === via)?.starts?.find((candidate) => candidate.id === id);
    if (!start) return { status: 404, body: { error: 'Unknown start' } };
    if (cwd != null && !(await goodFolder())) return { status: 400, body: { error: 'Bad folder' } };
    await start.run(cwd ?? null);
    return { status: 200, body: { ok: true } };
  }
  if (!(await goodFolder())) {
    return { status: 400, body: { error: 'Bad folder' } };
  }
  if (account != null && (typeof account !== 'string' || !LOGIN_NAME.test(account))) return { status: 400, body: { error: 'Bad account' } };
  const { profile, error } = await profileFor(account, cwd);
  if (error) return { status: 409, body: { error } };
  flashWindow(await main.start(cwd, { configDir: profile.dir }));
  return { status: 200, body: { ok: true } };
}

/** Marks a folder "DPA required", or takes the mark off: a session starts there only on a Team or Enterprise account. */
async function setDpaFolder({ path, on }) {
  if (typeof path !== 'string' || path.length > 1024 || !isAbsolute(path) || typeof on !== 'boolean') return { status: 400, body: { error: 'Bad folder' } };
  const mark = await dpaMark(path).catch(() => null);
  if (on && !mark) return { status: 400, body: { error: 'Bad folder' } };
  // The mark of this very folder, by any of its paths or by its file id; a mark on a folder around it stays.
  const self = new Set([resolve(path), mark?.path]);
  const kept = [];
  for (const candidate of dpaMarks(store.state.dpaFolders)) if (!self.has((await dpaMarkOf([candidate], path))?.at)) kept.push(candidate);
  store.state.dpaFolders = on ? [...kept, mark] : kept;
  await store.save();
  return { status: 200, body: await freshSnapshotAfterWrite() };
}

/**
 * The label of an account on the tiles and in the menus, kept in state.json: `defaultLabel` for the default login
 * (~/.claude, id `personal`), `accountLabels` by name for the others. The id stays the same wherever Roost stores or takes
 * an account. Null, or the account's own name, takes the label off.
 */
async function setAccountLabel({ account, label }) {
  if (label != null && (typeof label !== 'string' || !LOGIN_NAME.test(label))) return { status: 400, body: { error: 'A label has lowercase letters, digits and -, such as work.' } };
  const profiles = await listProfiles();
  if (!profiles.some(({ name }) => name === account)) return { status: 404, body: { error: 'There is no such Claude account on this Mac.' } };
  const taken = label && profiles.some((other) => other.name !== account && (other.name === label || other.label === label));
  if (taken) return { status: 400, body: { error: `${label} is the name of another account on this Mac.` } };
  const saved = label && label !== account ? label : null;
  if (account === PERSONAL) store.state.defaultLabel = saved;
  else {
    const { [account]: _, ...others } = store.state.accountLabels ?? {};
    store.state.accountLabels = saved ? { ...others, [account]: saved } : others;
  }
  await store.save();
  setDefaultLabel(store.state.defaultLabel);
  setAccountLabels(store.state.accountLabels);
  try {
    await writeLoginName((await listProfiles()).find(({ name }) => name === account));
  } catch (error) {
    return { status: 500, body: { error: `Roost shows the label, but could not write login-name for claude @${label ?? account}: ${error.message}` } };
  }
  return { status: 200, body: await freshSnapshotAfterWrite() };
}

/** Opens Terminal with `claude login <name>`, which claude-team-proxy turns into a new profile. Roost sees no token. */
async function addAccount({ name }) {
  if (typeof name !== 'string' || !LOGIN_NAME.test(name)) return { status: 400, body: { error: 'A name has lowercase letters, digits and -, such as hyre.' } };
  if (!main.login) return { status: 409, body: { error: `Roost runs without Terminal here. Run: claude login ${name}` } };
  flashWindow(await main.login(name));
  return { status: 200, body: { ok: true } };
}

/** Opens Terminal with `roost accounts`: the emails and the usage go to the user's own window, never through the server. */
async function showAccounts() {
  if (!main.showAccounts) return { status: 409, body: { error: 'Roost runs without Terminal here. Run: roost accounts' } };
  flashWindow(await main.showAccounts(fileURLToPath(new URL('../bin/roost.js', import.meta.url))));
  return { status: 200, body: { ok: true } };
}

/** Gives each session's window its title, and its color in the version for the Mac's appearance. */
function paintWindows(dark) {
  for (const { session, color, title } of styled) {
    adapterOf(session).paint?.(session, title, ...(color ? (dark ? [color, '#ebebeb'] : [lightColor(color), '#000000']) : []));
  }
}

/** The session as the last list found it makes a click immediate; the slow lookup runs only if its window changed. */
async function openKnown(id) {
  const session = known.get(id);
  return session ? adapterOf(session).open(session, { quick: true }) : null;
}

/** The next list of every adapter reads its windows again. */
function expireWindows() {
  for (const adapter of adapters) adapter.expire?.();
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
  const liveIds = new Set(live.map(({ id }) => id));
  const topic = store.addTopic(name);
  for (const id of sessionIds.filter((candidate) => liveIds.has(candidate))) store.update(id, { topic: topic.id });
  await store.save();
  return { status: 200, body: { id: topic.id, ...(await freshSnapshotAfterWrite()) } };
}

/** The sessions that the main adapter holds now, with what its refresh reads: processes, strip order, titles and work. */
async function heldSessions() {
  const { live, processes, windows } = await loadLive({ fresh: true });
  const titleOf = (id) => store.get(id).seenTitle || id.slice(0, 8);
  return { sessions: live.filter(({ adapter }) => adapter === main.name), windows, processes, order: store.state.order, titleOf, hadWork: (file) => hadWork(file) };
}

async function liveSessionIds() {
  return new Set((await loadLive({ fresh: true })).live.map(({ id }) => id));
}

async function handleApi(req, url) {
  if (req.method === 'GET' && url.pathname === '/api/health') return { status: 200, body: { ok: true } };
  if (req.method === 'GET' && url.pathname === '/api/sessions') {
    // `fresh` reads the windows again, for a change the app saw itself, such as another app coming to the front.
    if (url.searchParams.has('fresh')) {
      expireWindows();
      cached = null;
    }
    const body = await latestSnapshot();
    // The app says which appearance the Mac shows, so each tab gets the matching version of its session's color.
    const appearance = url.searchParams.get('appearance');
    if (appearance) paintWindows(appearance === 'dark');
    return { status: 200, body };
  }
  if (req.method === 'GET' && url.pathname === '/api/cloud') return { status: 200, body: cloud.status() };
  if (req.method === 'GET' && url.pathname === '/api/flash') return { status: 200, body: { bounds: await nextFlash() } };
  if (req.method === 'GET' && url.pathname === '/api/locations') return { status: 200, body: { locations: await topLocations() } };
  if (req.method === 'GET' && url.pathname === '/api/recent') return { status: 200, body: { sessions: await recentSessions() } };

  if (req.method === 'GET' && url.pathname === '/api/restart-all') return { status: 200, body: main.refreshPlan(await heldSessions()) };
  if (req.method === 'GET' && url.pathname === '/api/overview') return { status: 200, body: await overview() };
  const briefRoute = req.method === 'GET' && /^\/api\/sessions\/([\w-]+)\/brief$/.exec(url.pathname);
  if (briefRoute) {
    const brief = store.get(briefRoute[1]).brief;
    return brief ? { status: 200, body: { brief: brief.text, at: brief.at } } : { status: 404, body: { error: 'This session has no handoff brief.' } };
  }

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
    store.setOrder(applyNewOrder(store.state.order, body.ids, [...live.map(({ id }) => id), ...parked, ...remote]));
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
  if (url.pathname === '/api/start') return startSession(body);
  if (url.pathname === '/api/dpa-folder') return setDpaFolder(body);
  if (url.pathname === '/api/accounts/login') return addAccount(body);
  if (url.pathname === '/api/accounts/show') return showAccounts();
  if (url.pathname === '/api/accounts/default-label') return setAccountLabel({ account: PERSONAL, label: body.label });
  if (url.pathname === '/api/accounts/label') return setAccountLabel(body);
  if (url.pathname === '/api/browser') {
    if (typeof body.on !== 'boolean') return { status: 400, body: { error: 'Bad on' } };
    store.state.browser = body.on;
    await store.save();
    expireWindows();
    return { status: 200, body: await freshSnapshotAfterWrite() };
  }
  if (url.pathname === '/api/resume') return resumeSession(body.id);
  if (url.pathname === '/api/restart-all') {
    const held = await heldSessions();
    // A session runs in a folder that requires a DPA on an account without one: a restart would resume it there.
    const refusals = new Map();
    for (const { id, file } of held.sessions) {
      const { error } = await profileFor(file.roostAccount, file.cwd);
      if (error) refusals.set(id, error);
    }
    const refuse = async ({ account, cwd }) => (await profileFor(account, cwd)).error ?? null;
    const options = { wait: body.wait === true, force: body.force === true, again: heldSessions, liveIds: liveSessionIds, logFile: join(HOME, 'restart.log'), refusals, refuse };
    return main.refresh(held, options);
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

  const route = /^\/api\/sessions\/([\w-]+)(?:\/(open|seen|wake|quit|takeover|takeover-cancel|handto|suggest|watch|hide|remote-control|remove|continue-on|limit|send|brief|ask-brief))?$/.exec(url.pathname);
  if (!route) return { status: 404, body: { error: 'Not found' } };
  const [, id, action] = route;
  const now = Date.now();
  const wake = () => ({ snoozeUntil: null, awakeUntil: ruleSnoozeEnd(store.get(id).snoozeRules, new Date(now)) });
  if (action === 'quit') return quitSession(id);
  if (action === 'continue-on') return continueOn(id, body);
  if (action === 'limit') return markLimit(id, body);
  if (action === 'send') return sendToSession(id, body?.text);
  if (action === 'ask-brief') return sendToSession(id, BRIEF_PROMPT);
  if (action === 'brief') return setBrief(id, body);
  if (action === 'remove') {
    // A tile of the Roost connector leaves until the chat or session sets it again.
    if (!forgetTile(store, id)) return { status: 404, body: { error: 'Only a tile that a chat or cloud session set can be removed.' } };
    await store.save();
    return { status: 200, body: await freshSnapshotAfterWrite() };
  }
  if (action === 'remote-control') return turnOnRemoteControl(id);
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
  // Your own session on another machine opens in the browser while Remote Control is on there; else Watch.
  const rcOpened = action === 'open' && remote ? await openRemoteControl(id) : null;
  if (rcOpened) return rcOpened;
  if (action === 'watch' || (action === 'open' && remote)) {
    const link = cloud.watchLink(id);
    if (!isHeadless) execFile('/usr/bin/open', [link], () => {});
    return { status: 200, body: { url: link } };
  }
  if (action === 'open') {
    if (store.get(id).parked && !(await liveSessionIds()).has(id)) {
      // Continue On resumes it on the other account once the copy is there. A return that runs answers this click too.
      if (moving.has(id) && !returning.has(id)) {
        await wakeSoon(id);
        return { status: 202, body: { ok: true, starting: true } };
      }
      const bounds = await bringBack(id, { clicked: true, stay: body.stay === true });
      cached = null;
      if (bounds?.ask) {
        const { label: from } = bounds.from;
        const others = bounds.ask.map(({ name, label, dpa, unclear }) => ({ name, label, dpa, ...(unclear ? { unclear } : {}) }));
        return { status: 409, body: { limit: { from, accounts: others }, error: `${from} is at its usage limit. Only ${others.map(({ label, dpa, unclear }) => `${label} (${dpa ? 'DPA' : unclear ? 'plan unclear' : 'no DPA'})`).join(', ')} can take this session now. That is not surely the same kind of account, so Roost does not move it by itself. Use Continue On, or open it on ${from} with { "stay": true }.` } };
      }
      if (bounds?.moved) {
        store.update(id, { lastSeenAt: Date.now() });
        await store.save();
        return { status: 200, body: await freshSnapshotAfterWrite() };
      }
      if (bounds?.refused) return { status: 409, body: { error: bounds.refused } };
      if (!bounds) return { status: 404, body: { error: 'This session cannot be resumed.' } };
      if (bounds.starting) return { status: 202, body: { ok: true, starting: true } };
      return markOpened(id, bounds);
    }
    // Opening a snoozed tile wakes it: it is back in use.
    if (isSnoozed(store.get(id), now)) {
      store.update(id, wake());
      await store.save();
    }
    // `via` opens the session in another adapter that shows it too, such as its Remote Control tab in the browser.
    const via = typeof body.via === 'string' ? body.via : null;
    const bounds = via ? null : await openKnown(id);
    const result = await (bounds ? markOpened(id, bounds) : openSession(id, via));
    // The next poll then reads the tab that just came forward, so its border shows at once.
    expireWindows();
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
    // A session without a session file, such as a browser tab, has the fields its adapter filled.
    const file = patch.wip === null ? null : ((await currentProfiles().then(readProfileSessions)).find((candidate) => candidate.sessionId === id) ?? known.get(id)?.file);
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
  if (path === '/api/cloud/join') return done({ circle: await cloud.join(body.link, { mine: body.mine === true }) });
  if (path === '/api/cloud/settings') return done(await cloud.setSettings(body));
  if (path === '/api/cloud/photo') return done(await cloud.setPhoto(body.photo ?? null));
  if (path === '/api/cloud/name') return done(await cloud.setName(String(body.name ?? '')));
  if (path === '/api/cloud/invite-preview') return done(await cloud.previewInvite(body.link));
  if (path === '/api/cloud/mcp/disconnect') {
    // The tiles on the strip go too.
    const status = await cloud.mcpDisconnect();
    for (const id of Object.keys(store.state.mcp ?? {})) forgetTile(store, id);
    await store.save();
    return done(status);
  }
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

// --- The approve page of the Roost connector ---
// claude.ai's sign-in links here. Any site can send a browser to it, so loading it changes nothing: only Approve, posted
// from the page itself with its one-time nonce and this origin, approves.

// Each page shown: nonce -> { request, client, redirectHost, issuedAt, expires }.
const approveNonces = new Map();
const NONCE_MS = 10 * 60_000;
// An Approve this soon after the page showed is a click meant for another page (double-clickjacking): ask again.
const APPROVE_AFTER_MS = 1500;
const REQUEST_ID = /^[0-9a-f]{48}$/;

function sendPage(res, status, title, html, headers = {}) {
  res.writeHead(status, { ...PAGE_HEADERS, ...headers });
  res.end(page(title, html));
}

/** What a failed call to roostmac.com means for the person on the page. */
function sendApproveError(res, error) {
  if (error.status === 401) return sendPage(res, 401, 'Sign in first', "<p>Roost on this Mac is not signed in. Right-click the rooster, choose Circles › Sign In…, then open the link from Claude again.</p>");
  if (error.status === 404) return sendPage(res, 404, 'Start again from Claude', '<p>This request is unknown or has expired.</p>');
  if (error.status === 409) return sendPage(res, 409, 'Approved already', '<p>This request was approved already. If Claude does not show Roost as connected, start again from Claude.</p>');
  return sendPage(res, 502, 'Roost could not reach roostmac.com', '<p>Check the connection, then open the link from Claude again.</p>');
}

async function readForm(req) {
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 4096) throw new Error('Body too large');
  }
  return new URLSearchParams(text);
}

/** The question, with a new one-time nonce. */
function showApprovePage(res, { request, client, redirectHost }) {
  const now = Date.now();
  for (const [key, entry] of approveNonces) if (entry.expires < now || approveNonces.size > 100) approveNonces.delete(key);
  const nonce = randomBytes(24).toString('hex');
  approveNonces.set(nonce, { request, client, redirectHost, issuedAt: now, expires: now + NONCE_MS });
  // same-origin, not no-referrer: with no-referrer the browser sends `Origin: null` with the form.
  res.writeHead(200, { ...PAGE_HEADERS, 'referrer-policy': 'same-origin' });
  return res.end(approvePage({ request, nonce, client, redirectHost }));
}

async function mcpApprove(req, res, url) {
  if (req.method === 'GET') {
    const request = url.searchParams.get('request') ?? '';
    if (!REQUEST_ID.test(request)) return sendPage(res, 400, 'This link does not work', '<p>Start again from Claude.</p>');
    let info;
    try {
      info = await cloud.mcpRequest(request);
    } catch (error) {
      return sendApproveError(res, error);
    }
    if (info.approved) return sendApproveError(res, { status: 409 });
    return showApprovePage(res, { request, client: String(info.client ?? 'An app'), redirectHost: String(info.redirectHost ?? '') });
  }
  if (req.method !== 'POST') return sendPage(res, 405, 'Not here', '<p>Start again from Claude.</p>');
  // Only this page may post: its origin, never another site's, and the nonce it carries, once.
  const fetchSite = req.headers['sec-fetch-site'];
  const sameOrigin = req.headers.origin === `http://${req.headers.host}` && (!fetchSite || fetchSite === 'same-origin');
  if (!sameOrigin || !(req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')) {
    return sendPage(res, 403, 'Not approved', '<p>Approve only on the page Roost shows. Start again from Claude.</p>');
  }
  const form = await readForm(req);
  const request = form.get('request') ?? '';
  const entry = approveNonces.get(form.get('nonce') ?? '');
  approveNonces.delete(form.get('nonce') ?? '');
  if (!entry || entry.request !== request || entry.expires < Date.now()) return sendPage(res, 403, 'This page has expired', '<p>Open the link from Claude again.</p>');
  if (form.get('action') === 'deny') return sendPage(res, 200, 'Not connected', '<p>Nothing was approved. You can close this page.</p>');
  if (form.get('action') !== 'approve') return sendPage(res, 400, 'Not approved', '<p>Start again from Claude.</p>');
  if (Date.now() - entry.issuedAt < APPROVE_AFTER_MS) return showApprovePage(res, entry);
  let next;
  try {
    next = await cloud.mcpApprove(request);
  } catch (error) {
    return sendApproveError(res, error);
  }
  // The continue URL carries a one-time secret: it goes to this browser and nowhere else, not even a log.
  res.writeHead(303, { location: next, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  return res.end();
}

const server = createServer(async (req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  try {
    // The approve page is HTML and takes a form, so it has its own checks; the host check is the same.
    if ([`127.0.0.1:${PORT}`, `localhost:${PORT}`].includes(req.headers.host) && /^\/mcp-approve(\?|$)/.test(req.url)) {
      return await mcpApprove(req, res, new URL(req.url, `http://${req.headers.host}`));
    }
    if (!isTrustedRequest(req)) return send(403, { error: 'Forbidden' });
    const url = new URL(req.url, `http://${req.headers.host}`);
    const icon = req.method === 'GET' && /^\/api\/icons\/([\w-]+)$/.exec(url.pathname);
    if (icon && Object.hasOwn(ICONS, icon[1])) {
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=86400' });
      return res.end(await readFile(ICONS[icon[1]]));
    }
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
