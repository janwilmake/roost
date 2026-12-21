// A snoozed session does not need its Claude process or its Terminal window, and sixty of them can fill the memory of a
// laptop. Roost closes ("parks") a snoozed session once it is idle, keeps its tile, and resumes it when the snooze ends.
import { setTimeout as delay } from 'node:timers/promises';
import { ruleSnoozes } from './sessions.js';

// A session that has not come back this long after its resume is resumed again, up to MAX_RESUMES times.
export const RESUME_RETRY_MS = 2 * 60_000;
export const MAX_RESUMES = 3;
const RESUME_GAP_MS = 3000;

export const RESUME_PROMPT =
  'Roost closed this session while it was snoozed, and resumed it now that the snooze ended. Its background shells, monitors, session crons and /loop wakeups are gone. ' +
  'If this session had any of them running, start them again now, the same way as before. If none was running, end the turn without doing anything.';

// The snoozeUntil of "until I reopen": the last moment a JavaScript date can hold, so the snooze never ends by itself.
export const UNTIL_REOPENED = 8_640_000_000_000_000;

export function isSnoozed(saved, now) {
  return saved.snoozeUntil > now || (!(saved.awakeUntil > now) && ruleSnoozes(saved.snoozeRules, new Date(now)));
}

/**
 * The live sessions to park now: snoozed, idle, and parkable: in a Terminal tab of their own. A session in a detached
 * `screen` or a background job has no window to close, and a session that works or waits for a permission finishes first.
 */
export function parkCandidates(live, savedOf, now) {
  return live.filter(({ id, file, parkable }) => parkable && file.status === 'idle' && isSnoozed(savedOf(id), now));
}

/** The parked sessions to resume now: awake again, not live, and not resumed a moment ago. */
export function resumeCandidates(sessions, liveIds, now) {
  return Object.entries(sessions)
    .filter(([id, saved]) => saved.parked && !liveIds.has(id) && !isSnoozed(saved, now))
    .filter(([, saved]) => !(now - (saved.parked.resumedAt ?? 0) < RESUME_RETRY_MS))
    .map(([id]) => id);
}

/**
 * Whether a live session that has a parked record came back: it runs in another process than the one Roost stopped. A
 * poll that listed the session just before Roost stopped it still shows that process, which is no return.
 */
export const backFromPark = (parked, file) => parked.pid == null || parked.pid !== file.pid;

/**
 * The sessions that ended since the last poll without Roost closing them: the user quit Claude or closed its window.
 * Each keeps its tile, snoozed until the user opens it again. A session in a `screen` or a background job is not one.
 */
export function closedSessions(before, liveIds, savedOf, skip) {
  return [...before].filter(([id]) => !liveIds.has(id) && !skip.has(id) && !savedOf(id).parked).map(([id, last]) => ({ id, ...last }));
}

/**
 * Whether two polls saw the same sessions in Terminal tabs, with the same folder, account, flags and work. The list is saved
 * only when this changes, and not for each new status time, so a busy strip does not rewrite the state every second.
 */
export function sameOpenSessions(a, b) {
  const key = (map) => JSON.stringify([...map].map(([id, { cwd, account, args, rearm }]) => [id, cwd, account, args, rearm]).sort());
  return key(a) === key(b);
}

/** Runs the resumes one at a time, with a gap, so a morning on which many snoozes end does not open every window at once. */
export function resumeQueue(resume) {
  const queued = new Set();
  let chain = Promise.resolve();
  return (id) => {
    if (queued.has(id)) return;
    queued.add(id);
    chain = chain
      .then(() => resume(id))
      .catch(() => {})
      .then(() => delay(RESUME_GAP_MS))
      .finally(() => queued.delete(id));
  };
}
