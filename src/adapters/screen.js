// The screen adapter, for Roost without a screen on a server (roost-host) or with ROOST_HEADLESS=1: each session runs in a
// detached `screen`, the way the cca agents do. Nothing here opens, focuses or paints a window; a teammate opens the session
// through Watch or Take over.
import { restartAll, restartPlan } from '../restart.js';
import { claudeCommand } from '../accounts.js';
import { findScreenName, quitClaude, quote, run, START_ARGS } from './shell.js';
import { runsInT3 } from './t3.js';

const refused = (message) => Object.assign(new Error(message), { status: 409 });

/** Starts Claude in a detached screen named after the session, so Roost finds it like a cca agent. */
async function startClaude(cwd, resumeId = '', args = START_ARGS, prompt = '', configDir = null) {
  const name = `roost-${(resumeId || Math.random().toString(16).slice(2)).slice(0, 8)}`;
  const command = ['cd', quote(cwd), '&&', 'exec', ...claudeCommand(configDir), ...args.map(quote), ...(resumeId ? ['--resume', quote(resumeId)] : []), ...(prompt ? [quote(prompt)] : [])].join(' ');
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
      // Claude Desktop's or T3 Code's own process: that app shows it, never a screen.
      if (bySession.has(file.sessionId) || file.entrypoint === 'claude-desktop' || runsInT3(file, processes)) continue;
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
        quittable: Boolean(screenName),
      });
    }
    return { entries: [...bySession.values()] };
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
  start: (cwd, { configDir } = {}) => startClaude(cwd, undefined, undefined, undefined, configDir),
  resume: (id, cwd, { args, prompt, configDir } = {}) => startClaude(cwd, id, args, prompt, configDir),
};
