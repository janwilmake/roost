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

// `screen -X` takes about 1,000 bytes a command, and screen 4.0 drops a longer one without a word, so `stuff` types the
// text in pieces. Screen 4.1 and later parse the text again as a command line, where ^X, \r, octal codes and $NAME
// would become control characters or the screen's own variables, so for them each \, ^ and $ is escaped.
const STUFF_BYTES = 256;
const reparses = new Map();

/** Whether this screen parses the text of `-X stuff` again: 4.1 and later, or a version Roost cannot read. */
function screenReparses(bin, exec) {
  if (!reparses.has(bin)) {
    // `screen -v` exits with 1.
    const version = exec(bin, ['-v'], { timeout: 5000 }).catch((error) => error);
    reparses.set(bin, version.then(({ stdout } = {}) => {
      const [, major, minor] = /version (\d+)\.(\d+)/i.exec(stdout ?? '') ?? [];
      return major === undefined || Number(major) > 4 || (Number(major) === 4 && Number(minor) >= 1);
    }));
  }
  return reparses.get(bin);
}

/** Types the text into window 0 of the screen as it is, through `bin`, the screen command. `exec` is for a test. */
export async function stuff(bin, screenName, text, exec = run) {
  const escape = await screenReparses(bin, exec);
  const pieces = [''];
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (bytes + size > STUFF_BYTES) {
      pieces.push('');
      bytes = 0;
    }
    pieces[pieces.length - 1] += char;
    bytes += size;
  }
  for (const piece of pieces) await exec(bin, ['-S', screenName, '-p', '0', '-X', 'stuff', escape ? piece.replace(/[\\^$]/g, '\\$&') : piece]);
}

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
