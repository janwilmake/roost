// The screen adapter, for Roost without a screen on a server (roost-host) or with ROOST_HEADLESS=1: each session runs in a
// detached `screen`, the way the cca agents do. Nothing here opens, focuses or paints a window; a teammate opens the session
// through Watch or Take over.
import { endWindow, restartAll, restartPlan, screenWindow, shellChildren, stopSession } from '../restart.js';
import { quote, run, START_ARGS } from './shell.js';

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
 * Quit, for a session in a tab or in a screen: stops Claude and its background shells, then closes its window. A screen
 * that Roost started (roost-…) ends with its session. Another tool's screen, such as a cca agent's, may run a launcher
 * that keeps the window open after Claude, so that window ends too.
 */
export async function quitClaude({ file, handle: { tab = null, screenName, jobId } }, processes, closeWindow) {
  if (jobId || !(tab || screenName)) throw refused('Only a session in a Terminal tab or in a screen can be quit from Roost.');
  const window = screenName && !screenName.startsWith('roost-') ? screenWindow(file.pid, processes) : [];
  if (!(await stopSession(file.pid, shellChildren(file.pid, processes)))) throw refused('The session did not stop.');
  if (window.length && !(await endWindow(window))) throw refused(`The session stopped, but its screen ${screenName} still runs.`);
  await closeWindow();
}

/** Starts Claude in a detached screen named after the session, so Roost finds it like a cca agent. */
async function startClaude(cwd, resumeId = '', args = START_ARGS, prompt = '') {
  const name = `roost-${(resumeId || Math.random().toString(16).slice(2)).slice(0, 8)}`;
  const command = ['cd', quote(cwd), '&&', 'exec', 'claude', ...args.map(quote), ...(resumeId ? ['--resume', quote(resumeId)] : []), ...(prompt ? [quote(prompt)] : [])].join(' ');
  await run('screen', ['-dmS', name, 'bash', '-lc', command]);
  return null;
}

export const screen = {
  name: 'screen',
  // There is no window list to fail.
  failed: false,

  /** Every live Claude session, with the screen or background job it runs in. One entry per session: the first process. */
  async list(shared) {
    const { claude, processes } = await shared;
    const bySession = new Map();
    for (const file of claude) {
      if (bySession.has(file.sessionId)) continue;
      const jobId = file.kind === 'bg' ? file.jobId : null;
      const screenName = jobId ? null : findScreenName(file.pid, processes);
      bySession.set(file.sessionId, {
        id: file.sessionId,
        adapter: 'screen',
        file,
        handle: { screenName, jobId },
        title: '',
        screenName,
        openable: Boolean(screenName),
        front: null,
        ownWindow: !screenName && !jobId,
        parkable: false,
      });
    }
    return [...bySession.values()];
  },

  async open({ handle }, { quick = false } = {}) {
    if (quick) return null;
    if (!handle.screenName && !handle.jobId) throw refused('This session is not in a Terminal window.');
    throw new Error('Roost runs without a screen here.');
  },

  // A session in a screen keeps running through anything a restart does, so there is nothing to restart.
  refreshPlan: () => restartPlan({ targets: [], others: [] }),
  refresh: (held, options) => restartAll({ targets: [], others: [] }, options),

  /** Types a line into the session's screen, and sends it. */
  async sendText({ handle: { screenName } }, text) {
    if (!screenName) throw new Error('This session is not in a screen.');
    await run('screen', ['-S', screenName, '-p', '0', '-X', 'stuff', `${text.replace(/\s*\n\s*/g, ' ')}\r`]);
  },

  quit: (session, processes) => quitClaude(session, processes, async () => {}),
  start: (cwd) => startClaude(cwd),
  resume: (id, cwd, { args, prompt } = {}) => startClaude(cwd, id, args, prompt),
};
