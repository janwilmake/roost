// How the adapters run commands, the process list that every adapter reads, and what the Terminal and screen adapters share.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { endWindow, screenWindow, shellChildren, stopSession } from '../restart.js';

const execFileAsync = promisify(execFile);
// Roost can be launched from inside a Claude Code session. Terminal and every session in it would then inherit
// that session's CLAUDE* variables, and Claude Code takes a session started with them for a child session that it keeps
// out of ~/.claude/sessions, so Roost could not see it.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CLAUDE')));
export const run = (file, args, options = {}) => execFileAsync(file, args, { env, ...options });

export const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;

/**
 * Text that Roost types into a terminal, as one line of plain characters: a line break or a tab becomes a space, and
 * every other control character (Esc, a carriage return, the C1 codes) goes. So the text can neither send early nor
 * make a key sequence, such as the end of a bracketed paste.
 */
export const oneLine = (text) => text.replace(/\s*[\r\n]\s*/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f]/g, (char) => (char === '\t' ? ' ' : ''));

// The flags a session from the + tile starts with. None by default; the app passes its claudeArgs setting.
export const START_ARGS = (process.env.ROOST_CLAUDE_ARGS ?? '').split(/\s+/).filter(Boolean);

/** Every process with its parent, tty, start time and command line, as `parseProcesses` reads it. */
export async function listProcesses() {
  const { stdout } = await run(process.platform === 'darwin' ? '/bin/ps' : 'ps', ['-axww', '-o', 'pid=,ppid=,tty=,lstart=,command='], { maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

/** The detached `screen` that a process runs in: the name of the screen among its ancestors, or null. */
export function findScreenName(pid, processes) {
  const seen = new Set();
  for (let current = processes.get(pid); current && !seen.has(current.pid); current = processes.get(current.ppid)) {
    seen.add(current.pid);
    // Anchored to the executable: a parent shell can mention `screen` in its own arguments.
    const match = /^(?:\S*\/)?screen\s+(?:.*?\s)?-[a-z]*S\s+([\w.-]+)/i.exec(current.command);
    if (match) return match[1];
  }
  return null;
}

const refused = (message) => Object.assign(new Error(message), { status: 409 });

/**
 * Quit, for a session in a tab or in a screen (an entry with `quittable`): stops Claude and its background shells, then
 * closes its window. A screen that Roost started (roost-…) ends with its session. Another tool's screen, such as a cca
 * agent's, may run a launcher that keeps the window open after Claude, so that window ends too.
 */
export async function quitClaude({ file, handle: { screenName } }, processes, closeWindow) {
  const window = screenName && !screenName.startsWith('roost-') ? screenWindow(file.pid, processes) : [];
  if (!(await stopSession(file.pid, shellChildren(file.pid, processes)))) throw refused('The session did not stop.');
  if (window.length && !(await endWindow(window))) throw refused(`The session stopped, but its screen ${screenName} still runs.`);
  await closeWindow();
}
