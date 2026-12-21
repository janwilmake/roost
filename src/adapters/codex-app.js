// Codex as Roost starts and opens it: `codex` in a new Terminal window (or a detached screen without one), and the codex://
// links of the Codex app. A test swaps this module for a fake.
import { execFile } from 'node:child_process';
import { quote, run } from './shell.js';
import { runCommand } from './terminal-app.js';

/**
 * The shell command that starts Codex in the folder, or in the home folder. With `promptFile`, the text of that file is
 * Codex's first prompt: the shell reads it, so the prompt itself is never part of the command.
 */
export const startCommand = (cwd, promptFile = null, exec = false) =>
  [...(cwd ? ['cd', quote(cwd), '&&'] : []), ...(exec ? ['exec'] : []), 'codex', ...(promptFile ? [`"$(cat ${quote(promptFile)})"`] : [])].join(' ');

/** Starts Codex in a new Terminal window and returns its bounds, or, `headless`, in a detached screen. */
export async function startCodex(cwd, headless = false, promptFile = null) {
  if (!headless) return runCommand(startCommand(cwd, promptFile));
  await run('screen', ['-dmS', `roost-codex-${Math.random().toString(16).slice(2, 10)}`, 'bash', '-lc', startCommand(cwd, promptFile, true)]);
  return null;
}

/** Opens a codex:// link, which brings the Codex app forward. */
export function openUrl(url) {
  return new Promise((resolve, reject) => execFile('/usr/bin/open', [url], (error) => (error ? reject(error) : resolve())));
}
