// The Terminal adapter: a Claude session shows in a Terminal.app tab of its own, in a viewer tab of its detached `screen`
// (a cca agent), in a tmux pane, or in a tab that attaches to its background job.
import { restartAll, restartPlan, restartScene } from '../restart.js';
import { findScreenName, quitClaude } from './shell.js';
import { runsInT3 } from './t3.js';
import * as terminalApp from './terminal-app.js';
import { createTmux, placePane, tmuxServer } from './tmux.js';

const TABS_MAX_AGE_MS = 1000;
// A poll waits this long for a fresh tab list, then serves the last one, so a slow Terminal never stalls the strip.
const TABS_WAIT_MS = 400;

/**
 * Finds where a session is shown: its own tab, its tmux pane, the viewer of its detached `screen`, or the tab or tmux pane
 * that attaches to its background job. `panes` is what tmux `panes` found, by pid.
 */
export function locate(pid, processes, tabs, jobId = null, panes = new Map()) {
  const none = { tab: null, screenName: null, jobId: null, tmux: null };
  const process = processes.get(pid);
  if (!process) return none;
  const tab = tabs.find((candidate) => candidate.tty === process.tty);
  if (tab) return { ...none, tab };
  if (jobId) {
    const attached = attachers(jobId, processes);
    const viewer = attached.map((attach) => tabs.find((candidate) => candidate.tty === attach.tty)).find(Boolean);
    const pane = viewer ? null : attached.map((attach) => panes.get(attach.pid)).find(Boolean);
    return { ...none, jobId, tab: viewer ?? null, tmux: pane ? placePane(pane, tabs) : null };
  }
  if (panes.has(pid)) return { ...none, tmux: placePane(panes.get(pid), tabs) };
  const screenName = findScreenName(pid, processes);
  if (!screenName) return none;
  return { ...none, tab: findViewerTab(screenName, processes, tabs), screenName };
}

/** The `claude attach <job>` processes of a background job. */
export function attachers(jobId, processes) {
  const attach = new RegExp(`(?:^|/)claude\\s+attach\\s+${jobId.replace(/[.-]/g, '\\$&')}(?:\\s|$)`);
  return [...processes.values()].filter((process) => attach.test(process.command));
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
export function entry(file, { tab, screenName, jobId, tmux = null }, terminalFront) {
  // The tab of the tmux client counts as the session's front tab only while the client shows the session's pane.
  const front = tab ?? (tmux?.tab && tmux.shown && tmux.client.sessionId === tmux.sessionId ? tmux.tab : null);
  return {
    id: file.sessionId,
    adapter: 'terminal',
    file,
    handle: { tab, screenName, jobId, tmux },
    title: tab && tab.title !== screenName && tab.title !== 'Terminal' ? tab.title : '',
    screenName,
    openable: Boolean(tab || screenName || tmux || jobId),
    // The selected tab of Terminal's front window: 'active' while Terminal is the front app, else 'last'.
    front: front?.selected && front.windowFront ? (terminalFront ? 'active' : 'last') : null,
    // Closing the window ends the session, so Roost keeps its tile and resumes it in a new window. A screen, a tmux pane or
    // a background job outlives its window.
    ownWindow: !screenName && !jobId && !tmux,
    parkable: Boolean(tab) && !screenName && !jobId,
    // Quit stops the session and closes its tab or screen; in tmux the pane's shell stays. A background job, or a session
    // in none of these, has nothing to close.
    quittable: Boolean(tab || screenName || tmux) && !jobId,
  };
}

/**
 * The Terminal adapter. `app` is Terminal.app through AppleScript, and `tmux` what createTmux makes, null without tmux; a
 * test passes its own.
 */
export function createTerminal(app = terminalApp, tmux = createTmux()) {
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
      // Claude Desktop's or T3 Code's own process: that app shows it, never a Terminal tab.
      const shown = claude.filter((file) => file.entrypoint !== 'claude-desktop' && !runsInT3(file, processes));
      const jobOf = (file) => (file.kind === 'bg' ? file.jobId : null);
      // tmux is asked only about a process in a tmux pane: a Claude session, or what attaches to a background job.
      const pids = shown.flatMap((file) => (jobOf(file) ? attachers(file.jobId, processes).map(({ pid }) => pid) : [file.pid]));
      const panes = tmux ? await tmux.panes(pids, processes) : new Map();
      const bySession = new Map();
      for (const file of shown) {
        const found = entry(file, locate(file.pid, processes, tabs, jobOf(file), panes), terminalFront);
        // A pane outlives its window also when its server did not answer, or the pane just closed: no tile to keep.
        if (tmux && !found.handle.tab && !found.handle.tmux && tmuxServer(file.pid, processes)) found.ownWindow = false;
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
     * Brings the session's tab or tmux pane to the front, or opens a window: one that attaches to its background job, or a
     * viewer of its screen. Returns the window's bounds. `quick` only focuses a tab the entry already names, also through
     * tmux, and answers null for anything else, so a click is immediate and the slow lookup runs only when that tab changed.
     */
    async open({ file, handle: { tab, screenName, jobId, tmux: pane = null } }, { quick = false } = {}) {
      if (quick && pane?.tab) return tmux.open(pane, app).catch(() => null);
      if (quick) return tab ? app.focusTab(tab).catch(() => null) : null;
      if (tab) return app.focusTab(tab);
      if (pane) return tmux.open(pane, app);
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

    sendText: ({ handle }, text) => (handle.tmux && !handle.tab ? tmux.sendText(handle.tmux, text) : app.sendText(handle, text)),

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
    showAccounts: (cli) => app.showAccounts(cli),

    /** The next list asks Terminal again, for a change Roost made or saw itself. */
    expire() {
      tabListAt = 0;
    },
  };
  return adapter;
}
