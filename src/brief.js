// The handoff brief: a short state of a session's work that any session can start from, whatever its model, app or
// account. A session writes it on request (the roost skill, "The handoff brief") and posts it to the local API; Roost
// keeps it next to the notes, in the session's record in ~/.roost/state.json. Only the local API stores one: the Roost
// connector of cloud chats takes no brief.

/** A brief is markdown of at most this many characters. */
export const MAX_BRIEF = 8192;

/** A prompt that Roost types into a session is at most this long. */
export const MAX_SEND = 4000;

/**
 * A brief counts as current while the session's last turn ended at most this long after it was written: the turn that
 * writes it ends a moment after it.
 */
export const BRIEF_GRACE_MS = 2 * 60_000;

/** What Roost types into a session to ask for its brief. One line: a newline would send it early. */
export const BRIEF_PROMPT =
  'Roost asks for your handoff brief. Write it now, as the roost skill says under "The handoff brief": Goal, Done, Decisions, Open items, Branch and files, Next step, plain and short. Post it to Roost, then end the turn.';

/**
 * The brief from a request body: trimmed markdown, or null to remove it. Throws on anything else. It goes into another
 * app's terminal or prompt box, so it keeps line breaks and tabs and no other control character, such as Esc.
 */
export function validBrief(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > MAX_BRIEF) throw new Error('Bad brief');
  const text = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim();
  if (!text) throw new Error('Bad brief');
  return text;
}

/** Whether the brief tells where the work stands now: there is one, and no turn ended well after it. */
export function briefIsCurrent(brief, { statusUpdatedAt } = {}) {
  if (!brief?.at) return false;
  return brief.at >= (statusUpdatedAt ?? 0) - BRIEF_GRACE_MS;
}

/** The first prompt of a session that continues another one's work in another app. */
export function continueInPrompt(title, brief) {
  return (
    `Roost moved this work here from the session "${title}". Its handoff brief follows. ` +
    'Read it, check the branch and files it names, then say in one or two lines where the work stands and what comes next, and wait.\n\n' +
    brief
  );
}
