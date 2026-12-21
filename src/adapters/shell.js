// How the adapters run commands, and the process list that every adapter reads.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
// Roost can be launched from inside a Claude Code session. Terminal and every session in it would then inherit
// that session's CLAUDE* variables, and Claude Code takes a session started with them for a child session that it keeps
// out of ~/.claude/sessions, so Roost could not see it.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CLAUDE')));
export const run = (file, args, options = {}) => execFileAsync(file, args, { env, ...options });

export const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;

// The flags a session from the + tile starts with. None by default; the app passes its claudeArgs setting.
export const START_ARGS = (process.env.ROOST_CLAUDE_ARGS ?? '').split(/\s+/).filter(Boolean);

/** Every process with its parent, tty, start time and command line, as `parseProcesses` reads it. */
export async function listProcesses() {
  const { stdout } = await run(process.platform === 'darwin' ? '/bin/ps' : 'ps', ['-axww', '-o', 'pid=,ppid=,tty=,lstart=,command='], { maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}
