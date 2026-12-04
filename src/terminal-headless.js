// Roost without a screen, on a server: a session runs in a detached `screen`, the way the cca agents do.
// Nothing here opens, focuses or paints a window; a teammate opens the session through Watch or Take over.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CLAUDE')));
const run = (file, args, options = {}) => execFileAsync(file, args, { env, ...options });
const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
const START_ARGS = (process.env.ROOST_CLAUDE_ARGS ?? '').split(/\s+/).filter(Boolean);
const noWindow = async () => {
  throw new Error('Roost runs without a screen here.');
};

export const headless = true;

export async function listProcesses() {
  const { stdout } = await run('ps', ['-axww', '-o', 'pid=,ppid=,tty=,lstart=,command='], { maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

/** No Terminal: the first line says Terminal is not in front, and no tab follows. */
export async function listTabs() {
  return 'false\n';
}

/** Starts Claude in a detached screen named after the session, so Roost finds it like a cca agent. */
export async function startClaude(cwd, resumeId = '', args = START_ARGS, prompt = '') {
  const name = `roost-${(resumeId || Math.random().toString(16).slice(2)).slice(0, 8)}`;
  const command = ['cd', quote(cwd), '&&', 'exec', 'claude', ...args.map(quote), ...(resumeId ? ['--resume', quote(resumeId)] : []), ...(prompt ? [quote(prompt)] : [])].join(' ');
  await run('screen', ['-dmS', name, 'bash', '-lc', command]);
  return null;
}

/** Types a line into a session in a screen, and sends it. */
export async function sendText({ screenName }, text) {
  if (!screenName) throw new Error('This session is not in a screen.');
  await run('screen', ['-S', screenName, '-p', '0', '-X', 'stuff', `${text.replace(/\s*\n\s*/g, ' ')}\r`]);
}

export const focusTab = noWindow;
export const openViewer = noWindow;
export const attachBackground = noWindow;
export async function paintTab() {}
export async function closeTab() {
  return 'closed';
}
export async function closeIdleWindows() {}
export async function launchTerminal() {}
export async function quitTerminal() {}
export async function terminalRunning() {
  return false;
}
