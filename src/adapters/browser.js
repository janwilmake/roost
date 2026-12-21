// The browser adapter: each claude.ai tab in Chrome or Safari is a tile. A Claude Code session on the web, or a local
// session that Remote Control shows there, has a claude.ai/code/session_… tab; a chat has a claude.ai/chat/<uuid> tab.
import * as browserApp from './browser-app.js';

// The tab list is read again when the last one is older than this. Until then a poll gets the last one.
const TABS_MAX_AGE_MS = 2000;

const CODE_TAB = /^https:\/\/claude\.ai\/code\/(session_[A-Za-z0-9]+)(?:[/?#]|$)/;
const CHAT_TAB = /^https:\/\/claude\.ai\/chat\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i;

/** The session a claude.ai tab shows, as { id, url }, or null for any other page. A chat's id is chat_<uuid>. */
export function sessionOfTab(url) {
  const code = CODE_TAB.exec(url);
  if (code) return { id: code[1], url: `https://claude.ai/code/${code[1]}` };
  const chat = CHAT_TAB.exec(url);
  if (chat) return { id: `chat_${chat[1].toLowerCase()}`, url: `https://claude.ai/chat/${chat[1]}` };
  return null;
}

const BRIDGE_ID = /^session_[A-Za-z0-9]{1,100}$/;

/** The claude.ai page of a Remote Control session, from its bridgeSessionId; null for anything else. */
export function remoteControlUrl(bridgeId) {
  return typeof bridgeId === 'string' && BRIDGE_ID.test(bridgeId) ? `https://claude.ai/code/${bridgeId}` : null;
}

/** The page title without the " - Claude" that claude.ai adds. */
export function cleanTitle(title) {
  return String(title ?? '').replace(/\s*[-–—|]\s*Claude(?: Code)?\s*$/, '').replace(/^Claude(?: Code)?$/, '').trim();
}

/** Reads listTabs' JSON: the tabs, and a short reason for each browser that Roost may not read. */
export function parseTabs(output) {
  const { tabs = [], failed = [] } = JSON.parse(output);
  return {
    tabs: tabs.map(({ browser, windowId, index, url, title }) => ({ browser, windowId, index, url, title: cleanTitle(title) })),
    reasons: failed.map(({ browser, error }) =>
      /-1743|not authori[sz]ed/i.test(error) ? `Roost may not read the tabs of ${browser}: allow it in System Settings > Privacy & Security > Automation.` : `Roost cannot read the tabs of ${browser}.`,
    ),
  };
}

/** The browser adapter. `app` is Chrome and Safari through AppleScript; a test passes its own. */
export function createBrowser(app = browserApp) {
  let tabList = null;
  let tabListAt = 0;
  let tabListLoading = null;

  function refreshTabs() {
    tabListLoading ??= app
      .listTabs()
      .then(parseTabs)
      .catch(() => ({ tabs: [], reasons: ['Roost cannot read the browser tabs.'] }))
      .then((result) => {
        tabList = result;
        tabListAt = Date.now();
        tabListLoading = null;
        return result;
      });
    return tabListLoading;
  }

  // The last list while a new one loads, so a slow browser never stalls the strip.
  function currentTabs(fresh) {
    if (fresh || !tabList) return refreshTabs();
    if (Date.now() - tabListAt > TABS_MAX_AGE_MS) refreshTabs();
    return tabList;
  }

  const adapter = {
    name: 'browser',
    // True when a browser's tabs could not be read; `reason` says why. Terminal's error banner ignores it.
    failed: false,
    reason: null,

    /**
     * One entry per claude.ai session that a tab shows; the first tab wins. A tab of a local session that Remote Control
     * shows is a `bridge` to that session: its session file names the tab's session as bridgeSessionId.
     */
    async list(shared, { fresh = false } = {}) {
      const { claude, processes } = await shared;
      // No browser runs: no osascript, and the next list after one starts waits for its tabs.
      if (!app.browserRuns(processes)) {
        tabList = null;
        Object.assign(adapter, { failed: false, reason: null });
        return { entries: [] };
      }
      const { tabs, reasons } = await currentTabs(fresh);
      adapter.failed = reasons.length > 0;
      adapter.reason = reasons.join(' ') || null;
      const bridged = new Map(claude.filter((file) => file.bridgeSessionId).map((file) => [file.bridgeSessionId, file.sessionId]));
      const entries = new Map();
      for (const tab of tabs) {
        const session = sessionOfTab(tab.url);
        if (!session || entries.has(session.id)) continue;
        const { id, url } = session;
        entries.set(id, {
          id,
          adapter: 'browser',
          // There is no Claude session file: the status is unknown, so the tile shows as idle.
          file: { sessionId: id, pid: null, status: 'idle', statusUpdatedAt: null, cwd: null, name: null },
          handle: { browser: tab.browser, url },
          title: tab.title,
          // The picture until the user sets one: the claude.ai icon, which the server serves at /api/icons/claude.
          icon: 'claude',
          bridge: bridged.get(id) ?? null,
          screenName: null,
          openable: true,
          front: null,
          // A closed tab simply drops its tile: nothing to park, quit or resume.
          ownWindow: false,
          parkable: false,
          quittable: false,
        });
      }
      return { entries: [...entries.values()] };
    },

    /**
     * Brings the tab and its window to the front, and returns the window's bounds. When the tab is gone, opens the URL in
     * the default browser. `quick` only focuses the tab, and answers null when it is gone.
     */
    async open({ handle }, { quick = false } = {}) {
      // A handle without a browser is only a URL: no tab to look for.
      const bounds = handle.browser ? await app.focusTab(handle).catch(() => null) : null;
      if (bounds || quick) return bounds;
      await app.openUrl(handle.url);
      return null;
    },

    // New sessions that the + menu can offer. They open in the default browser.
    starts: [
      { id: 'chat', label: 'New chat', run: () => app.openUrl('https://claude.ai/new') },
      { id: 'code', label: 'New Claude Code on the web session', run: () => app.openUrl('https://claude.ai/code') },
    ],

    /** The next list asks the browsers again. */
    expire() {
      tabListAt = 0;
    },
  };
  return adapter;
}
