// Terminal.app through AppleScript: the tab list, and what Roost does to one tab or to the app.
import { claudeCommand } from '../accounts.js';
import { oneLine, quote, run, START_ARGS, stuff } from './shell.js';

// One bulk request per property: asking tab by tab takes seconds with a dozen windows.
export const LIST_TABS = `
const terminal = Application('Terminal');
const windows = terminal.windows;
// frontmost() is false for every window while another app is in front; index 1 is the top window either way.
const [ids, order, ttys, busy, running, selected, titles] = [windows.id(), windows.index(), windows.tabs.tty(), windows.tabs.busy(), windows.tabs.processes(), windows.tabs.selected(), windows.tabs.customTitle()];
const rows = [String(terminal.frontmost())];
ids.forEach((id, w) => ttys[w].forEach((tty, t) => {
  // A finished window keeps reporting a tty that a live window may now use. A \`screen -r\` viewer that replaced its shell
  // is not busy either, but Terminal still lists its process.
  if (busy[w][t] || running[w][t].includes('screen')) rows.push([id, t + 1, tty, selected[w][t], order[w] === 1, titles[w][t]].join('\\t'));
}));
rows.join('\\n');
`;

const FOCUS_TAB = `
on run argv
  tell application "Terminal"
    set w to window id (item 1 of argv as integer)
    set t to tab (item 2 of argv as integer) of w
    if tty of t is not (item 3 of argv) then error "This tab now shows another session."
    set miniaturized of w to false
    set selected tab of w to t
    set index of w to 1
    activate
    return bounds of w
  end tell
end run
`;

// -d takes the screen over from a viewer that Roost did not find; without it, screen refuses and the window is dead.
const OPEN_VIEWER = `
on run argv
  tell application "Terminal"
    do script ("exec /usr/bin/screen -d -r " & quoted form of (item 1 of argv))
    activate
    return bounds of front window
  end tell
end run
`;

const PAINT_TAB = `
on run argv
  tell application "Terminal"
    set t to tab ((item 2 of argv) as integer) of window id ((item 1 of argv) as integer)
    if tty of t is not (item 3 of argv) then return
    set custom title of t to item 4 of argv
    if (count of argv) < 10 then return
    set background color of t to {(item 5 of argv) as integer, (item 6 of argv) as integer, (item 7 of argv) as integer}
    set ink to {(item 8 of argv) as integer, (item 9 of argv) as integer, (item 10 of argv) as integer}
    set normal text color of t to ink
    set bold text color of t to ink
    set cursor color of t to ink
  end tell
end run`;

const RUN_COMMAND = `
on run argv
  tell application "Terminal"
    do script (item 1 of argv)
    activate
    return bounds of front window
  end tell
end run
`;

// The same in a window as wide as the table of accounts, so no line of it wraps.
const SHOW_ACCOUNTS = `
on run argv
  tell application "Terminal"
    set t to do script (item 1 of argv)
    if (number of columns of t) < 140 then set number of columns of t to 140
    activate
    return bounds of front window
  end tell
end run
`;

// A window that only holds idle shells closes without Terminal asking first.
const CLOSE_IDLE_WINDOWS = `
tell application "Terminal"
  repeat with w in (get every window)
    try
      if (busy of every tab of w) does not contain true then close w
    end try
  end repeat
end tell
`;

// Closes the tab of a session that has ended: its window when the tab is the only one, else the tab's shell exits.
const CLOSE_TAB = `
on run argv
  tell application "Terminal"
    set w to window id ((item 1 of argv) as integer)
    set t to tab ((item 2 of argv) as integer) of w
    if tty of t is not (item 3 of argv) then return "moved"
    if busy of t then return "busy"
    if (count of tabs of w) is 1 then
      close w
    else
      do script "exit" in t
    end if
    return "closed"
  end tell
end run
`;

// Types a line into a session's tab and sends it, the way a person types a prompt.
const SEND_TEXT = `
on run argv
  tell application "Terminal"
    set t to tab ((item 2 of argv) as integer) of window id ((item 1 of argv) as integer)
    if tty of t is not (item 3 of argv) then error "This tab now shows another session."
    do script (item 4 of argv) in t
  end tell
end run
`;

export async function listTabs() {
  const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', LIST_TABS], { timeout: 5000 });
  return stdout;
}

/** Brings the tab to the front and returns the window's bounds. */
export async function focusTab(tab) {
  const { stdout } = await run('/usr/bin/osascript', ['-e', FOCUS_TAB, String(tab.windowId), String(tab.index), `/dev/${tab.tty}`], { timeout: 5000 });
  return parseBounds(stdout);
}

/**
 * Opens a new Terminal window that runs Claude in the folder, resumes a session and sends a first prompt if given, and
 * returns its bounds. `configDir` starts it on that account's profile; null is personal.
 */
export async function startClaude(cwd, resumeId = '', args = START_ARGS, prompt = '', timeout = 5000, configDir = null) {
  const command = ['cd', quote(cwd), '&&', ...claudeCommand(configDir), ...args.map(quote), ...(resumeId ? ['--resume', quote(resumeId)] : []), ...(prompt ? [quote(prompt)] : [])].join(' ');
  const { stdout } = await run('/usr/bin/osascript', ['-e', RUN_COMMAND, command], { timeout });
  return parseBounds(stdout);
}

/** Opens a new Terminal window that runs the command, and returns its bounds. */
export async function runCommand(command) {
  const { stdout } = await run('/usr/bin/osascript', ['-e', RUN_COMMAND, command], { timeout: 5000 });
  return parseBounds(stdout);
}

/** Sets a tab's title, and paints its background and text in two "#rrggbb" colors when given. Terminal takes 16-bit channels. */
export async function paintTab(tab, title, background, text) {
  const channels = (background ? [background, text] : []).flatMap((hex) => [1, 3, 5].map((start) => String(parseInt(hex.slice(start, start + 2), 16) * 257)));
  await run('/usr/bin/osascript', ['-e', PAINT_TAB, String(tab.windowId), String(tab.index), `/dev/${tab.tty}`, title, ...channels], { timeout: 5000 });
}

/** Opens a new Terminal window that attaches to a background Claude session, on its account's profile, and returns its bounds. */
export async function attachBackground(cwd, jobId, configDir = null) {
  const command = ['cd', quote(cwd), '&&', ...claudeCommand(configDir), 'attach', quote(jobId)].join(' ');
  const { stdout } = await run('/usr/bin/osascript', ['-e', RUN_COMMAND, command], { timeout: 5000 });
  return parseBounds(stdout);
}

/** Closes the tab once nothing runs in it, and says what happened: closed, busy, or moved (the tab shows another tty now). */
export async function closeTab(tab) {
  const { stdout } = await run('/usr/bin/osascript', ['-e', CLOSE_TAB, String(tab.windowId), String(tab.index), `/dev/${tab.tty}`], { timeout: 5000 });
  return stdout.trim();
}

const PROXY = 'https://github.com/janwilmake/claude-team-proxy';

/**
 * `claude login <name>` for the shell, once the `claude` there is claude-team-proxy's (the script with its `__statusline`
 * command). Plain Claude Code would take `login <name>` as the first prompt of a new session.
 */
export function loginCommand(name) {
  const proxy = 'p=$(command -v claude); [ -f "$p" ] && [ "$(head -c 2 "$p")" = "#!" ] && grep -q __statusline "$p"';
  return `if ${proxy}; then claude login ${quote(name)}; else echo ${quote(`Add Account needs claude-team-proxy: ${PROXY}`)}; fi`;
}

/** Opens a new Terminal window that runs `claude login <name>`: claude-team-proxy adds the login, and Roost sees no token. */
export async function loginClaude(name) {
  const { stdout } = await run('/usr/bin/osascript', ['-e', RUN_COMMAND, loginCommand(name)], { timeout: 5000 });
  return parseBounds(stdout);
}

/** Opens a new Terminal window that runs `roost accounts`, from this Roost and its own node, and returns its bounds. */
export async function showAccounts(cli) {
  const { stdout } = await run('/usr/bin/osascript', ['-e', SHOW_ACCOUNTS, `clear; ${quote(process.execPath)} ${quote(cli)} accounts`], { timeout: 5000 });
  return parseBounds(stdout);
}

/** Brings a Mac app forward by its bundle path or bundle id, such as the iTerm2 or Ghostty that shows a tmux session. */
export async function activate(app) {
  await run('/usr/bin/open', [app.startsWith('/') ? '-a' : '-b', app], { timeout: 5000 });
}

export async function launchTerminal() {
  await run('/usr/bin/open', ['-a', 'Terminal'], { timeout: 30_000 });
}

export async function closeIdleWindows() {
  await run('/usr/bin/osascript', ['-e', CLOSE_IDLE_WINDOWS], { timeout: 20_000 });
}

/** Asks Terminal to quit. When a window still runs something, Terminal asks the user first, so this does not wait for the answer. */
export async function quitTerminal() {
  await run('/usr/bin/osascript', ['-e', 'tell application "Terminal" to quit'], { timeout: 5000 }).catch(() => {});
}

export async function terminalRunning() {
  // An answer that fails counts as running, so a restart waits rather than opening sessions in a Terminal that quits.
  const answer = await run('/usr/bin/osascript', ['-e', 'application "Terminal" is running'], { timeout: 5000 }).catch(() => ({ stdout: 'true' }));
  return answer.stdout.trim() === 'true';
}

/** Opens a window attached to the screen session and returns its bounds. */
export async function openViewer(screenName) {
  const { stdout } = await run('/usr/bin/osascript', ['-e', OPEN_VIEWER, screenName], { timeout: 5000 });
  return parseBounds(stdout);
}

/** Types a line into a session, in its tab or its screen, and sends it. */
export async function sendText({ tab, screenName }, text) {
  const line = oneLine(text);
  if (tab) return void (await run('/usr/bin/osascript', ['-e', SEND_TEXT, String(tab.windowId), String(tab.index), `/dev/${tab.tty}`, line], { timeout: 5000 }));
  if (screenName) return stuff('/usr/bin/screen', screenName, `${line}\r`);
  throw new Error('This session is not in a Terminal tab or a screen.');
}

export function parseTabs(output) {
  const [frontmostLine, ...rows] = output.split('\n');
  const tabs = rows
    .map((row) => row.split('\t'))
    .filter((cols) => cols.length >= 5)
    .map(([windowId, index, tty, selected, windowFront, ...title]) => ({
      windowId: Number(windowId),
      index: Number(index),
      tty: tty.replace('/dev/', ''),
      selected: selected === 'true',
      windowFront: windowFront === 'true',
      title: cleanTitle(title.join('\t')),
    }));
  return { terminalFront: frontmostLine.trim() === 'true', tabs };
}

// Claude Code prefixes the tab title with a spinner glyph that changes every frame.
export function cleanTitle(title) {
  return title.replace(/^[^\p{L}\p{N}]+/u, '').trim();
}

/** Reads AppleScript's "left, top, right, bottom". Returns null for anything else. */
export function parseBounds(output) {
  const bounds = output.trim().split(/,\s*/).map(Number);
  return bounds.length === 4 && bounds.every(Number.isFinite) ? bounds : null;
}

// Claude Code starts the tab title with ✳ while idle, and with a turning half circle while it works.
const WORKING_TITLE = /^[◐◓◑◒]/u;

/** How many Terminal tabs show a Claude session that works now, from the raw tab list. */
export function workingTabCount(tabOutput) {
  return tabOutput.split('\n').slice(1).filter((row) => WORKING_TITLE.test(row.split('\t').slice(5).join('\t'))).length;
}
