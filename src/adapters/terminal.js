// The Terminal adapter: a Claude session shows in a Terminal.app tab of its own, in a viewer tab of its detached `screen`
// (a cca agent), or in a tab that attaches to its background job.
import { restartAll, restartPlan, restartScene } from '../restart.js';
import { findScreenName, quitClaude } from './shell.js';
import { runsInT3 } from './t3.js';
import * as terminalApp from './terminal-app.js';

const TABS_MAX_AGE_MS = 1000;
// A poll waits this long for a fresh tab list, then serves the last one, so a slow Terminal never stalls the strip.
const TABS_WAIT_MS = 400;

/** Finds where a session is shown: its own tab, the viewer of its detached `screen`, or the tab that attaches to its background job. */
export function locate(pid, processes, tabs, jobId = null) {
  const process = processes.get(pid);
  if (!process) return { tab: null, screenName: null, jobId: null };
  const tab = tabs.find((candidate) => candidate.tty === process.tty);
  if (tab) return { tab, screenName: null, jobId: null };
  if (jobId) return { tab: findAttachTab(jobId, processes, tabs), screenName: null, jobId };
  const screenName = findScreenName(pid, processes);
  if (!screenName) return { tab: null, screenName: null, jobId: null };
  return { tab: findViewerTab(screenName, processes, tabs), screenName, jobId: null };
}

function findAttachTab(jobId, processes, tabs) {
  const attach = new RegExp(`(?:^|/)claude\\s+attach\\s+${jobId.replace(/[.-]/g, '\\$&')}(?:\\s|$)`);
  for (const process of processes.values()) {
    if (!attach.test(process.command)) continue;
    const tab = tabs.find((candidate) => candidate.tty === process.tty);
    if (tab) return tab;
  }
  return null;
}

function findViewerTab(screenName, processes, tabs) {
  const attach = new RegExp(`^(?:\\S*/)?screen\\s+(?:-\\S+\\s+)*-[a-z]*r\\s+${screenName.replace(/[.-]/g, '\\$&')}(?:\\s|$)`, 'i');
  for (const process of processes.values()) {
    if (!attach.test(process.command)) continue;
    const tab = tabs.find((candidate) => candidate.tty === process.tty);
    if (tab) return tab;
  }
  return null;
}

/** A live entry for a Claude session that Terminal shows where `locate` found it. The Codex adapter makes its own from it. */
export function entry(file, { tab, screenName, jobId }, terminalFront) {
  return {
    id: file.sessionId,
    adapter: 'terminal',
    file,
    handle: { tab, screenName, jobId },
    title: tab && tab.title !== screenName && tab.title !== 'Terminal' ? tab.title : '',
    screenName,
    openable: Boolean(tab || screenName),
    // The selected tab of Terminal's front window: 'active' while Terminal is the front app, else 'last'.
    front: tab?.selected && tab.windowFront ? (terminalFront ? 'active' : 'last') : null,
    // Closing the window ends the session, so Roost keeps its tile and resumes it in a new window. A screen or a
    // background job outlives its window.
    ownWindow: !screenName && !jobId,
    parkable: Boolean(tab) && !screenName && !jobId,
    // Quit stops the session and closes its tab or screen. A background job, or a session in neither, has nothing to close.
    quittable: Boolean(tab || screenName) && !jobId,
  };
}

/** The Terminal adapter. `app` is Terminal.app through AppleScript; a test passes its own. */
export function createTerminal(app = terminalApp) {
  let tabList = null;
  let tabListAt = 0;
  let tabListLoading = null;
  // What each tab was last painted, by tty.
  const painted = new Map();

  function refreshTabs() {
    tabListLoading ??= app
      .listTabs()
      .then(
        (stdout) => ({ stdout }),
        () => ({ stdout: 'false\n', failed: true }),
      )
      .then((result) => {
        tabList = result;
        tabListAt = Date.now();
        tabListLoading = null;
        return result;
      });
    return tabListLoading;
  }

  function currentTabs() {
    if (!tabList) return refreshTabs();
    if (Date.now() - tabListAt <= TABS_MAX_AGE_MS) return tabList;
    const last = tabList;
    return Promise.race([refreshTabs(), new Promise((resolve) => setTimeout(() => resolve(last), TABS_WAIT_MS))]);
  }

  // A restart also closes the other tabs that run something: `windows` is the tab list that `list` returned.
  const scene = ({ sessions, windows, processes, order, titleOf, hadWork }) => restartScene({ live: sessions, processes, tabs: windows }, order, titleOf, hadWork);

  const adapter = {
    name: 'terminal',
    // True when the last tab list failed, so the strip can say that Roost cannot read Terminal.
    failed: false,

    /**
     * Every live Claude session in `shared` (a promise, so the tab list loads meanwhile), where Terminal shows it.
     * `fresh` asks Terminal again instead of serving a list up to a second old. Two processes can resume one session:
     * the entry in a tab wins. `windows` is every tab, for Restart All Sessions.
     */
    async list(shared, { fresh = false } = {}) {
      const [tabOutput, { claude, processes }] = await Promise.all([fresh ? refreshTabs() : currentTabs(), shared]);
      const { terminalFront, tabs } = terminalApp.parseTabs(tabOutput.stdout);
      adapter.failed = Boolean(tabOutput.failed);
      const bySession = new Map();
      for (const file of claude) {
        // Claude Desktop's or T3 Code's own process: that app shows it, never a Terminal tab.
        if (file.entrypoint === 'claude-desktop' || runsInT3(file, processes)) continue;
        const found = entry(file, locate(file.pid, processes, tabs, file.kind === 'bg' ? file.jobId : null), terminalFront);
        const kept = bySession.get(found.id);
        if (!kept || (!kept.handle.tab && found.handle.tab)) bySession.set(found.id, found);
      }
      return { entries: [...bySession.values()], windows: tabs };
    },

    /** Every tab, as `list` reads it, for another adapter whose sessions run in Terminal, such as Codex. */
    async tabs({ fresh = false } = {}) {
      return terminalApp.parseTabs((await (fresh ? refreshTabs() : currentTabs())).stdout);
    },

    /**
     * Brings the session's tab to the front, or opens a window: one that attaches to its background job, or a viewer
     * of its screen. Returns the window's bounds. `quick` only focuses a tab the entry already names, and answers null
     * for anything else, so a click is immediate and the slow lookup runs only when that tab changed.
     */
    async open({ file, handle: { tab, screenName, jobId } }, { quick = false } = {}) {
      if (quick) return tab ? app.focusTab(tab).catch(() => null) : null;
      if (tab) return app.focusTab(tab);
      if (jobId) return app.attachBackground(file.cwd, jobId, file.roostConfigDir ?? null);
      if (screenName) return app.openViewer(screenName);
      throw Object.assign(new Error('This session is not in a Terminal window.'), { status: 409 });
    },

    /** What Restart All Sessions would close and open again, for the question the user answers first. */
    refreshPlan: (held) => restartPlan(scene(held)),

    /** Restart All Sessions: quits Terminal and opens every session in a tab again. `options.again` lists the sessions anew. */
    refresh: (held, { again, ...options }) => restartAll(scene(held), { ...options, collect: async () => scene(await again()) }),

    /** Sets the title of the session's tab, and its colors when given. A tab that already looks so is left alone. */
    paint({ handle: { tab } }, title, background, text) {
      if (!tab) return;
      const look = [title, ...(background ? [background, text] : [])];
      const key = look.join();
      if (painted.get(tab.tty) === key) return;
      painted.set(tab.tty, key);
      app.paintTab(tab, ...look).catch(() => painted.delete(tab.tty));
    },

    sendText: ({ handle }, text) => app.sendText(handle, text),

    /** Closes the session's tab once its Claude process has stopped. */
    async close({ handle: { tab } }) {
      if (tab) await app.closeTab(tab).catch(() => {});
    },

    quit: (session, processes) => quitClaude(session, processes, () => adapter.close(session)),

    /** Opens a new Terminal window that runs Claude in the folder, on the account of `configDir`, and returns its bounds. */
    start: (cwd, { configDir } = {}) => app.startClaude(cwd, undefined, undefined, undefined, undefined, configDir),

    /** Opens a new Terminal window that resumes the session, and returns its bounds. */
    resume: (id, cwd, { args, prompt, timeout, configDir } = {}) => app.startClaude(cwd, id, args, prompt, timeout, configDir),

    /** Opens a new Terminal window that runs `claude login <name>`. */
    login: (name) => app.loginClaude(name),

    /** The next list asks Terminal again, for a change Roost made or saw itself. */
    expire() {
      tabListAt = 0;
    },
  };
  return adapter;
}
