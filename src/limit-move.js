// The right account when a snoozed session comes back: its own, unless that one is at its usage limit. Then another login
// of the same kind (both with a DPA, or both without) takes it by itself; for a login of the other kind Roost asks.
// The usage is what Claude Code answers for each login (usage.js). It stays in here: the strip hears of a limit, never
// of a percentage.

// A login whose usage is older than this can be out of use or logged out: Roost moves nothing there by itself.
export const KNOWN_MS = 10 * 60_000;
// Below this a click takes a saved answer (KNOWN_MS) as it is, and does not wait for a new one.
const NEAR_LIMIT = 80;

const limitsOf = (usage) => [usage?.session, usage?.week].filter(Boolean);

/** When the login can work again, or null when it is not at its limit. Its usage only goes down at a reset. */
export function limitUntil(usage, now) {
  const full = limitsOf(usage).filter(({ percent, resetsAt }) => percent >= 100 && resetsAt > now);
  return full.length ? Math.max(...full.map(({ resetsAt }) => resetsAt)) : null;
}

/** Whether a saved usage is new enough, and low enough, to open a session on without asking again. */
export const surelyFree = (usage, now) => Boolean(usage) && now - usage.at < KNOWN_MS && limitsOf(usage).every(({ percent }) => percent < NEAR_LIMIT);

/** How full a login is: the fuller of its limits, without those that have reset since. */
const fullness = (usage, now) => Math.max(0, ...limitsOf(usage).filter(({ resetsAt }) => !(resetsAt <= now)).map(({ percent }) => percent));

/** Both have a DPA, or both have none. A login whose plan is unclear is of no kind: it may have one. */
const sameKind = (a, b) => !a.unclear && !b.unclear && Boolean(a.dpa) === Boolean(b.dpa);

/**
 * Where a session goes whose account `from` is at its limit until `until`. `others` are the logins its folder takes, each
 * { profile, usage }. One of the same kind with room: `{ move }`, the one with the most room, then the first in the list.
 * Only others with room: `{ ask: [profile...], retry }`, where `retry` is the first moment that its own account or one of
 * the same kind has room again. Null: no login has room, and it comes back on its own account.
 */
export function placeFor(from, until, others, now) {
  const known = others.filter(({ profile, usage }) => profile.name !== from.name && usage && now - usage.at < KNOWN_MS);
  const free = known
    .filter(({ usage }) => limitUntil(usage, now) === null)
    .sort((a, b) => fullness(a.usage, now) - fullness(b.usage, now))
    .map(({ profile }) => profile);
  const same = free.find((profile) => sameKind(profile, from));
  if (same) return { move: same };
  if (!free.length) return null;
  return { ask: free, retry: Math.min(until, ...known.filter(({ profile }) => sameKind(profile, from)).map(({ usage }) => limitUntil(usage, now))) };
}
