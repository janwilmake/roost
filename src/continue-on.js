// Continue On: the same Claude Code session on another account. Claude Code keeps a session's transcript in its
// profile, at `<config folder>/projects/<folder of the cwd>/<session id>.jsonl`, and resumes only from there. Roost copies
// it, with what it refers to, into the other profile and resumes it there with `--resume <id>`. It never moves or changes
// the original, and never reads a token: claude-on.sh picks the profile. Claude Code can ask in the session whether to
// continue it on that account.
//
// The limit: Claude Code runs the StopFailure hook with `error: "rate_limit"` when a turn ends on a usage limit. Roost's
// hook posts it here, and the tile shows it until the session works again.
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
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

/** Copies a folder of plain files and folders. A link, or anything else, stops the copy: Roost reads nothing outside the profile. */
async function copyTree(source, target) {
  await mkdir(target, { mode: 0o700 });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const [from, to] = [join(source, entry.name), join(target, entry.name)];
    if (entry.isDirectory()) await copyTree(from, to);
    else if (entry.isFile()) await copyFile(from, to, constants.COPYFILE_EXCL);
    else throw new Error(`${from} is a link or no plain file`);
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
  const temporary = (part) => join(to, dirname(part), `.${basename(part)}.roost-${process.pid}`);
  const parts = [...folders, transcript];
  try {
    for (const part of parts) {
      await mkdir(join(to, dirname(part)), { recursive: true, mode: 0o700 });
      await rm(temporary(part), { recursive: true, force: true });
    }
    for (const part of folders) await copyTree(join(from, part), temporary(part));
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

/** What the resumed session hears when it had work running: a stop ends it. */
export const continuePrompt = (from, to) =>
  `Roost moved this session from the Claude account ${from} to ${to}, so it was stopped and resumed. Its background shells, monitors, session crons and /loop wakeups are gone. ` +
  'If this session had any of them running, start them again now, the same way as before. If none was running, end the turn without doing anything.';

/**
 * The limit mark from the message of a StopFailure hook: { at, resets, resetsAt }. `resets` is Claude Code's own words
 * after "resets", such as "3pm (Europe/Amsterdam)"; `resetsAt` the time when the message carries one ("…|<seconds>").
 */
export function limitMark(message, now) {
  const text = typeof message === 'string' ? message.slice(0, 1000) : '';
  const resets = /\bresets?\s+(?:at\s+)?([^\n·|]{1,60})/i.exec(text)?.[1].trim() || null;
  const epoch = /\|(\d{10})\b/.exec(text)?.[1];
  return { at: now, resets, resetsAt: epoch ? Number(epoch) * 1000 : null };
}

/** True while the mark holds: until the session works again after it, or the time it resets has passed. */
export function limitHolds(limit, { status, statusUpdatedAt }, now) {
  if (!limit) return false;
  if (limit.resetsAt && now >= limit.resetsAt) return false;
  return !(status === 'busy' && (statusUpdatedAt ?? 0) > limit.at);
}
