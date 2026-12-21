// Chrome and Safari through AppleScript: the claude.ai tabs, and bringing one to the front. Nothing here runs JavaScript
// in a page.
import { run } from './shell.js';
import { parseBounds } from './terminal-app.js';

const BROWSERS = ['Google Chrome', 'Safari'];

// A Chrome or Safari that a person uses: a headless Chrome shows no tabs.
const BROWSER_PROCESS = /^\/\S.*\/(?:Google Chrome|Safari)\.app\/Contents\/MacOS\/(?:Google Chrome|Safari)(?:\s|$)/;

/** Whether Chrome or Safari runs, from the `ps` that Roost already read. */
export function browserRuns(processes) {
  return [...processes.values()].some(({ command }) => BROWSER_PROCESS.test(command) && !command.includes('--headless'));
}

// One bulk request per property. A browser that is not running is skipped, so a list never launches it.
const LIST_TABS = `
const result = { tabs: [], failed: [] };
for (const browser of ${JSON.stringify(BROWSERS)}) {
  try {
    const app = Application(browser);
    if (!app.running()) continue;
    const windows = app.windows;
    const ids = windows.id();
    let urls;
    let titles;
    try {
      [urls, titles] = [windows.tabs.url(), windows.tabs.name()];
    } catch {
      // A window without tabs, such as Safari's Settings, fails the bulk read: read window by window.
      [urls, titles] = [[], []];
      ids.forEach((id, w) => {
        try {
          urls.push(windows[w].tabs.url());
          titles.push(windows[w].tabs.name());
        } catch {
          urls.push([]);
          titles.push([]);
        }
      });
    }
    ids.forEach((windowId, w) => (urls[w] || []).forEach((url, t) => {
      if (/^https:\\/\\/claude\\.ai\\//.test(url || '')) result.tabs.push({ browser, windowId, index: t + 1, url, title: titles[w][t] || '' });
    }));
  } catch (error) {
    // Not installed is no failure; no Automation permission is.
    if (!/can.t be found/i.test(error.message)) result.failed.push({ browser, error: error.message });
  }
}
JSON.stringify(result);
`;

// Selects the first tab whose URL starts with the given one and brings its window to the front. Returns the window's
// bounds, or nothing when no tab has that URL.
const FOCUS = {
  'Google Chrome': `
on run argv
  if application "Google Chrome" is not running then return ""
  tell application "Google Chrome"
    repeat with w in windows
      set i to 0
      repeat with t in tabs of w
        set i to i + 1
        if (URL of t as text) starts with (item 1 of argv) then
          set active tab index of w to i
          set minimized of w to false
          set index of w to 1
          activate
          return bounds of w
        end if
      end repeat
    end repeat
  end tell
  return ""
end run
`,
  Safari: `
on run argv
  if application "Safari" is not running then return ""
  tell application "Safari"
    repeat with w in windows
      try
        repeat with t in tabs of w
          if (URL of t as text) starts with (item 1 of argv) then
            set current tab of w to t
            set miniaturized of w to false
            set index of w to 1
            activate
            return bounds of w
          end if
        end repeat
      end try
    end repeat
  end tell
  return ""
end run
`,
};

/** The claude.ai tabs of every running browser, and the browsers Roost may not read, as JSON. */
export async function listTabs() {
  const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', LIST_TABS], { timeout: 5000 });
  return stdout;
}

/** Brings the tab with the URL to the front in its browser. Returns the window's bounds, or null when the tab is gone. */
export async function focusTab({ browser, url }) {
  const { stdout } = await run('/usr/bin/osascript', ['-e', FOCUS[browser], url], { timeout: 5000 });
  return parseBounds(stdout);
}

/** Opens the URL in the default browser. */
export async function openUrl(url) {
  await run('/usr/bin/open', [url], { timeout: 10_000 });
}
