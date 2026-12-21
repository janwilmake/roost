// Continue On: the same Claude Code session on another account. Claude Code keeps a session's transcript in its
// profile, at `<config folder>/projects/<folder of the cwd>/<session id>.jsonl`, and resumes only from there. Roost copies
// it, with what it refers to, into the other profile and resumes it there with `--resume <id>`. It never moves or changes
// the original, and never reads a token: claude-on.sh picks the profile. Claude Code can ask in the session whether to
// continue it on that account.
//
// The limit: Claude Code runs the StopFailure hook with `error: "rate_limit"` when a turn ends on a usage limit. Roost's
// hook posts it here, and the tile shows it until the session works again.
import { copyFile, cp, mkdir, readdir, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** A profile's config folder: its own, or for personal the folder its sessions folder is in (~/.claude). */
export const configDirOf = (profile) => profile.dir ?? dirname(profile.sessions);

/** The folder Claude Code keeps a working folder's transcripts in, under projects/: each character but a letter or digit is -. */
export const projectFolder = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

const isFile = (path) => stat(path).then((info) => info.isFile(), () => false);
const isFolder = (path) => stat(path).then((info) => info.isDirectory(), () => false);

/** The name of the projects/ folder that holds the session's transcript in the config folder, or null. */
export async function findTranscript(configDir, id, cwd) {
  const projects = join(configDir, 'projects');
  const has = (folder) => isFile(join(projects, folder, `${id}.jsonl`));
  if (await has(projectFolder(cwd))) return projectFolder(cwd);
  // A long path gets a shortened folder name: look for the transcript by its id.
  for (const folder of await readdir(projects).catch(() => [])) if (!folder.startsWith('.') && (await has(folder))) return folder;
  return null;
}

/**
 * Copies the session from one config folder to another, into the same projects/ folder: the transcript, its own folder
 * (subagents, saved tool output) and its file history (/rewind). A copy that is there already, from an earlier move, is
 * replaced: the source holds the conversation as it is now. The source is only read.
 */
export async function copySession(from, to, folder, id) {
  const target = join(to, 'projects', folder);
  await mkdir(target, { recursive: true, mode: 0o700 });
  // A temporary name first, so Claude Code never reads half a transcript.
  const temporary = join(target, `.${id}.jsonl.${process.pid}.tmp`);
  await copyFile(join(from, 'projects', folder, `${id}.jsonl`), temporary);
  await rename(temporary, join(target, `${id}.jsonl`));
  for (const part of [join('projects', folder, id), join('file-history', id)]) {
    if (await isFolder(join(from, part))) await cp(join(from, part), join(to, part), { recursive: true, force: true, preserveTimestamps: true });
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
