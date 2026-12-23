// Continue On: the same Claude Code session on another account. Claude Code keeps a session's transcript in its
// profile, at `<config folder>/projects/<folder of the cwd>/<session id>.jsonl`, and resumes only from there. Roost copies
// it, with what it refers to, into the other profile and resumes it there with `--resume <id>`. It never moves or changes
// the original, and never reads a token: claude-on.sh picks the profile. Claude Code can ask in the session whether to
// continue it on that account.
//
// The limit: Claude Code runs the StopFailure hook with `error: "rate_limit"` when a turn ends on a usage limit. Roost's
// hook posts it here, and the tile shows it until the session works again.
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/** A profile's config folder: its own, or for personal the folder its sessions folder is in (~/.claude). */
export const configDirOf = (profile) => profile.dir ?? dirname(profile.sessions);

/** The folder Claude Code keeps a working folder's transcripts in, under projects/: each character but a letter or digit is -. */
export const projectFolder = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

// A session id, and a projects/ folder name as Claude Code makes them (a shortened one ends in a hash): no path in either.
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOLDER = /^[a-zA-Z0-9-]+$/;

const kindOf = (path) => lstat(path).then((info) => (info.isSymbolicLink() ? 'link' : info.isDirectory() ? 'folder' : info.isFile() ? 'file' : 'other'), () => null);

/** The name of the projects/ folder that holds the session's transcript in the config folder, or null. */
export async function findTranscript(configDir, id, cwd) {
  if (!SESSION_ID.test(id)) return null;
  const projects = join(configDir, 'projects');
  const has = async (folder) => FOLDER.test(folder) && (await kindOf(join(projects, folder, `${id}.jsonl`))) !== null;
  if (await has(projectFolder(cwd))) return projectFolder(cwd);
  // A long path gets a shortened folder name: look for the transcript by its id.
  for (const folder of await readdir(projects).catch(() => [])) if (await has(folder)) return folder;
  return null;
}

/**
 * Copies a folder of plain files and folders. Claude Code links the subagents of an earlier session into one that went to
 * the background: a link to a file in the same projects/ folder (`within`, a real path) is copied as that file. Any other
 * link, or anything else, stops the copy: Roost reads nothing outside the profile.
 */
async function copyTree(source, target, within) {
  await mkdir(target, { mode: 0o700 });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const [from, to] = [join(source, entry.name), join(target, entry.name)];
    if (entry.isDirectory()) await copyTree(from, to, within);
    else if (entry.isFile()) await copyFile(from, to, constants.COPYFILE_EXCL);
    else {
      const real = entry.isSymbolicLink() ? await realpath(from).catch(() => null) : null;
      if (!real?.startsWith(`${within}/`) || (await kindOf(real)) !== 'file') throw new Error(`${from} is a link or no plain file`);
      await copyFile(real, to, constants.COPYFILE_EXCL);
    }
  }
}

/**
 * Copies the session from one config folder to another, into the same projects/ folder: the transcript, its own folder
 * (subagents, saved tool output) and its file history (/rewind). The source is only read, and a link in it stops the copy.
 * Each part is copied under a temporary name first and then renamed, the transcript last: a copy that fails leaves no
 * transcript that a resume would read. A copy that is there already, from an earlier move, is replaced: of the target,
 * only this session's own transcript, folder and file history change.
 */
export async function copySession(from, to, folder, id) {
  if (!SESSION_ID.test(id) || !FOLDER.test(folder)) throw new Error('not a session id and project folder');
  for (const parent of ['projects', join('projects', folder), 'file-history']) {
    const kind = await kindOf(join(from, parent));
    if (kind !== null && kind !== 'folder') throw new Error(`${join(from, parent)} is a link or no folder`);
  }
  const transcript = join('projects', folder, `${id}.jsonl`);
  if ((await kindOf(join(from, transcript))) !== 'file') throw new Error(`${join(from, transcript)} is a link or no file`);
  const folders = [];
  for (const part of [join('projects', folder, id), join('file-history', id)]) {
    const kind = await kindOf(join(from, part));
    if (kind === 'folder') folders.push(part);
    else if (kind !== null) throw new Error(`${join(from, part)} is a link or no folder`);
  }
  const within = await realpath(join(from, 'projects', folder));
  const temporary = (part) => join(to, dirname(part), `.${basename(part)}.roost-${process.pid}`);
  const parts = [...folders, transcript];
  try {
    for (const part of parts) {
      await mkdir(join(to, dirname(part)), { recursive: true, mode: 0o700 });
      await rm(temporary(part), { recursive: true, force: true });
    }
    for (const part of folders) await copyTree(join(from, part), temporary(part), within);
    await copyFile(join(from, transcript), temporary(transcript), constants.COPYFILE_EXCL);
    // Claude Code reads a session only through its transcript, so that comes last. A rename replaces a file, not a folder.
    for (const part of folders) {
      await rm(join(to, part), { recursive: true, force: true });
      await rename(temporary(part), join(to, part));
    }
    await rename(temporary(transcript), join(to, transcript));
  } finally {
    // Only what this copy left under its temporary names: the transcript's and each folder's.
    for (const part of parts) await rm(temporary(part), { recursive: true, force: true });
  }
}

// Claude Code writes what a branch takes over first, each line with the session it comes from.
const BRANCH_HEAD = 512 * 1024;

/**
 * The session that this one is a branch of, or null. On another account Claude Code goes on in a branch of the moved
 * session: the same conversation, under a new id.
 */
export async function branchedFrom(configDir, id, cwd) {
  const folder = await findTranscript(configDir, id, cwd);
  if (!folder) return null;
  const handle = await open(join(configDir, 'projects', folder, `${id}.jsonl`), constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  if (!handle) return null;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(BRANCH_HEAD), 0, BRANCH_HEAD, 0);
    for (const line of buffer.toString('utf8', 0, bytesRead).split('\n')) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (SESSION_ID.test(entry?.forkedFrom?.sessionId ?? '')) return entry.forkedFrom.sessionId;
    }
    return null;
  } finally {
    await handle.close();
  }
}

/** The tile of a moved session for the branch it goes on in: all it had, with the notes the branch wrote since. */
export function tileOfBranch(moved, branch) {
  const { parked, snoozeUntil, moved: mark, publishedPid, ...kept } = moved;
  const own = Object.fromEntries(Object.entries(branch).filter(([key, value]) => value != null && (['notes', 'notesAt', 'brief', 'lastSeenAt', 'publishedPid', 'wip', 'wipAt', 'wipBase', 'wipEndAt'].includes(key) || kept[key] == null)));
  return { ...kept, ...own };
}

/** What the resumed session hears when it had work running: a stop ends it. */
export const continuePrompt = (from, to) =>
  `Roost moved this session from the Claude account ${from} to ${to}, so it was stopped and resumed. Its background shells, monitors, session crons and /loop wakeups are gone. ` +
  'If this session had any of them running, start them again now, the same way as before. If none was running, end the turn without doing anything.';

/**
 * The limit mark from the message of a StopFailure hook: { at, resets, resetsAt }. `resets` is Claude Code's own words
 * after "resets", such as "3pm (Europe/Amsterdam)"; `resetsAt` the time they name, or the one in the older "…|<seconds>".
 */
export function limitMark(message, now, zone = undefined) {
  const text = typeof message === 'string' ? message.slice(0, 1000) : '';
  const resets = /\bresets?\s+(?:at\s+)?([^\n·|]{1,60})/i.exec(text)?.[1].trim() || null;
  const epoch = /\|(\d{10})\b/.exec(text)?.[1];
  return { at: now, resets, resetsAt: epoch ? Number(epoch) * 1000 : resets ? resetTime(resets, now, zone) : null };
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * The moment of a reset time in Claude Code's words: "3pm", "3:30pm (Europe/Amsterdam)", "Dec 24, 5pm (Europe/Amsterdam)".
 * Without a zone it is the Mac's own, as Claude Code writes it. A time without a date is the next one after now. Null when
 * the words are not such a time.
 */
export function resetTime(words, now, zone = undefined) {
  const match = /^(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b\s*(?:\(([^()]+)\))?/i.exec(words);
  if (!match) return null;
  const [, monthName, day, hourText, minute = '0', half, named] = match;
  const month = monthName ? MONTHS.indexOf(monthName.toLowerCase()) : -1;
  if (monthName && month < 0) return null;
  if (Number(hourText) < 1 || Number(hourText) > 12 || Number(minute) > 59) return null;
  const hour = (Number(hourText) % 12) + (half.toLowerCase() === 'pm' ? 12 : 0);
  let parts;
  try {
    // A zone Intl does not know (RangeError) is no time.
    parts = new Intl.DateTimeFormat('en-US', { timeZone: named?.trim() ?? zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  } catch {
    return null;
  }
  const wall = (at) => {
    const value = Object.fromEntries(parts.formatToParts(new Date(at)).map(({ type, value: text }) => [type, Number(text)]));
    return Date.UTC(value.year, value.month - 1, value.day, value.hour, value.minute, value.second);
  };
  // The moment whose wall-clock time in the zone is this one: twice, for a change to or from summer time in between.
  const at = (year, monthIndex, date) => {
    const target = Date.UTC(year, monthIndex, date, hour, Number(minute));
    let guess = target - (wall(target) - target);
    guess += target - wall(guess);
    return guess;
  };
  const today = new Date(wall(now));
  if (monthName) {
    const candidate = at(today.getUTCFullYear(), month, Number(day));
    // "Jan 2" written on Dec 30 is next year's.
    return candidate < now - 86_400_000 ? at(today.getUTCFullYear() + 1, month, Number(day)) : candidate;
  }
  const candidate = at(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return candidate > now ? candidate : at(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + 1);
}

/** True while the mark holds: until the session works again after it, or the time it resets has passed. */
export function limitHolds(limit, { status, statusUpdatedAt }, now) {
  if (!limit) return false;
  if (limit.resetsAt && now >= limit.resetsAt) return false;
  return !(status === 'busy' && (statusUpdatedAt ?? 0) > limit.at);
}
