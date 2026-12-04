// Terminal.app on a Mac; a detached `screen` on a server or with ROOST_HEADLESS=1.
const headless = process.env.ROOST_HEADLESS === '1' || process.platform !== 'darwin';
const impl = headless ? await import('./terminal-headless.js') : await import('./terminal.js');

export const {
  attachBackground,
  closeIdleWindows,
  closeTab,
  focusTab,
  launchTerminal,
  listProcesses,
  listTabs,
  openViewer,
  paintTab,
  quitTerminal,
  sendText,
  startClaude,
  terminalRunning,
} = impl;
export const isHeadless = headless;
