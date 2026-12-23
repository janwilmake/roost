import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { parseProcesses } from '../src/sessions.js';
import { createTerminal, locate } from '../src/adapters/terminal.js';
import * as terminalApp from '../src/adapters/terminal-app.js';
import { cleanTitle, LIST_TABS, parseBounds, parseTabs, workingTabCount } from '../src/adapters/terminal-app.js';
import { screen } from '../src/adapters/screen.js';
import { mergeLists } from '../src/adapters/index.js';
import { restartTargets } from '../src/restart.js';
import * as browserApp from '../src/adapters/browser-app.js';
import { createBrowser, cleanTitle as cleanPageTitle, parseTabs as parseBrowserTabs, remoteControlUrl, sessionOfTab } from '../src/adapters/browser.js';

const STARTED = 'Tue Nov 10 10:42:38 2026';

function ps(rows) {
  return rows.map(([pid, ppid, tty, command]) => `${pid} ${ppid} ${tty} ${STARTED}     ${command}`).join('\n');
}

// --- Terminal.app output ---

test('parseBounds reads window bounds, also on a screen with negative coordinates', () => {
  assert.deepEqual(parseBounds('-471, -1388, 729, -22\n'), [-471, -1388, 729, -22]);
  assert.equal(parseBounds(''), null);
  assert.equal(parseBounds('missing value'), null);
});

test('tab titles lose the spinner glyph', () => {
  assert.equal(cleanTitle('✳ Sense recruitment requests'), 'Sense recruitment requests');
  assert.equal(cleanTitle('◐ Aurinko contact'), 'Aurinko contact');
});

test('parseTabs reads the AppleScript output', () => {
  const { terminalFront, tabs } = parseTabs('true\n42\t1\t/dev/ttys005\ttrue\tfalse\t✳ Hello\n');
  assert.equal(terminalFront, true);
  assert.deepEqual(tabs, [{ windowId: 42, index: 1, tty: 'ttys005', selected: true, windowFront: false, title: 'Hello' }]);
});

test('the tab list keeps a screen viewer that Terminal calls not busy, and drops a finished window on the same tty', () => {
  const windows = [
    { id: 1, tty: '/dev/ttys005', busy: true, processes: ['login', '-zsh', 'claude'] },
    { id: 2, tty: '/dev/ttys007', busy: false, processes: ['login', 'screen'] },
    { id: 3, tty: '/dev/ttys007', busy: false, processes: [] },
    { id: 4, tty: '/dev/ttys008', busy: false, processes: ['login', '-zsh'] },
  ];
  const perTab = (read) => () => windows.map((window) => [read(window)]);
  const terminal = {
    frontmost: () => true,
    windows: {
      id: () => windows.map(({ id }) => id),
      index: () => windows.map((_, index) => index + 1),
      tabs: { tty: perTab(({ tty }) => tty), busy: perTab(({ busy }) => busy), processes: perTab(({ processes }) => processes), selected: perTab(() => true), customTitle: perTab(() => 'x') },
    },
  };
  const { tabs } = parseTabs(runInNewContext(LIST_TABS, { Application: () => terminal }));
  assert.deepEqual(tabs.map(({ windowId }) => windowId), [1, 2]);
});

test('a working Claude tab starts its title with a half circle, an idle one with ✳', () => {
  const output = ['true', '1\t1\tttys001\ttrue\ttrue\t◑ Roost', '2\t1\tttys002\tfalse\tfalse\t✳ MOZA', '3\t1\tttys003\tfalse\tfalse\tnpm run dev'].join('\n');
  assert.equal(workingTabCount(output), 1);
});

// --- where a session is shown ---

test('locate finds the tab of a plain terminal session', () => {
  const processes = parseProcesses(ps([[10, 1, 'ttys005', 'claude']]));
  const tab = { tty: 'ttys005', windowId: 1, index: 1 };
  assert.deepEqual(locate(10, processes, [tab]), { tab, screenName: null, jobId: null, tmux: null });
});

const SCREEN_TREE = [
  [50, 1, '??', '/usr/bin/screen -T screen-256color -dmS agent-3 /bin/zsh -lic exec /bin/bash /x/agent-3.command'],
  [51, 50, 'ttys020', '/bin/bash /x/agent-3.command'],
  [52, 51, 'ttys020', 'claude --dangerously-skip-permissions'],
];

test('locate finds the viewer tab of a cca agent', () => {
  const processes = parseProcesses(ps([...SCREEN_TREE, [60, 2, 'ttys007', '/usr/bin/screen -r agent-3']]));
  const tab = { tty: 'ttys007', windowId: 2, index: 1 };
  assert.deepEqual(locate(52, processes, [tab]), { tab, screenName: 'agent-3', jobId: null, tmux: null });
});

test('locate finds the viewer that Roost opens, which takes the screen over', () => {
  const processes = parseProcesses(ps([...SCREEN_TREE, [60, 2, 'ttys007', '/usr/bin/screen -d -r agent-3']]));
  const tab = { tty: 'ttys007', windowId: 2, index: 1 };
  assert.deepEqual(locate(52, processes, [tab]).tab, tab);
});

test('locate reports a cca agent with no viewer', () => {
  const processes = parseProcesses(ps([...SCREEN_TREE, [60, 2, 'ttys007', '/usr/bin/screen -r agent-30']]));
  assert.deepEqual(locate(52, processes, [{ tty: 'ttys007', windowId: 2, index: 1 }]), { tab: null, screenName: 'agent-3', jobId: null, tmux: null });
});

test('locate finds the tab that attaches to a background session', () => {
  const job = [80, 79, 'ttys042', '/Users/x/.local/share/claude/versions/2.1.328 --session-id e5 --fork-session'];
  const processes = parseProcesses(ps([job, [90, 89, 'ttys009', 'claude attach e5469e7e']]));
  const tab = { tty: 'ttys009', windowId: 3, index: 1 };
  assert.deepEqual(locate(80, processes, [tab], 'e5469e7e'), { tab, screenName: null, jobId: 'e5469e7e', tmux: null });
  assert.deepEqual(locate(80, processes, [], 'e5469e7e'), { tab: null, screenName: null, jobId: 'e5469e7e', tmux: null });
});

test('locate finds a screen whose first flag names it, as roost-host starts them', () => {
  const processes = parseProcesses(ps([
    [40, 1, '??', 'SCREEN -dmS roost-ebaa55e4 bash -lc cd /x && exec claude'],
    [41, 40, 'ttys030', 'claude'],
  ]));
  assert.deepEqual(locate(41, processes, []), { tab: null, screenName: 'roost-ebaa55e4', jobId: null, tmux: null });
});

test('a shell that only mentions screen in its arguments is not a screen session', () => {
  const processes = parseProcesses(ps([
    [70, 1, '??', "/bin/zsh -c eval '/usr/bin/screen -dmS roost-test /bin/sleep 9'"],
    [71, 70, '??', 'claude'],
  ]));
  assert.deepEqual(locate(71, processes, []), { tab: null, screenName: null, jobId: null, tmux: null });
});

// --- the Terminal adapter ---

/** Terminal's tab list as LIST_TABS prints it: [windowId, index, tty, selected, windowFront, title]. */
const tabOutput = (front, rows) => [String(front), ...rows.map((row) => row.join('\t'))].join('\n');
const shared = (rows, files) => Promise.resolve({ claude: files, processes: parseProcesses(ps(rows)) });
const file = (sessionId, pid, extra = {}) => ({ sessionId, pid, cwd: '/x', status: 'idle', ...extra });

function terminalWith(output, calls = []) {
  const record = (name, result) => async (...args) => {
    calls.push([name, ...args]);
    if (result instanceof Error) throw result;
    return result;
  };
  return createTerminal({
    ...terminalApp,
    listTabs: async () => output,
    focusTab: record('focusTab', [1, 2, 3, 4]),
    attachBackground: record('attachBackground', [5, 6, 7, 8]),
    openViewer: record('openViewer', [9, 10, 11, 12]),
  });
}

test('terminal list: each session where locate found it, with its id, title and window facts', async () => {
  const rows = [
    [10, 1, 'ttys005', 'claude'],
    ...SCREEN_TREE,
    [60, 2, 'ttys007', '/usr/bin/screen -r agent-3'],
    [80, 79, 'ttys042', '/x/claude/versions/2.1.328 --session-id e5'],
    [90, 89, 'ttys009', 'claude attach e5469e7e'],
    [41, 40, '??', 'claude'],
  ];
  const output = tabOutput(true, [
    [1, 1, '/dev/ttys005', 'true', 'true', '✳ Plain'],
    [2, 1, '/dev/ttys007', 'false', 'false', 'agent-3'],
    [3, 1, '/dev/ttys009', 'false', 'false', 'Terminal'],
  ]);
  const terminal = terminalWith(output);
  const files = [file('plain', 10), file('cca', 52), file('job', 80, { kind: 'bg', jobId: 'e5469e7e' }), file('loose', 41)];
  const { entries: live, windows } = await terminal.list(shared(rows, files));
  const tabs = parseTabs(output).tabs;
  assert.deepEqual(windows, tabs);

  assert.deepEqual(live.map(({ id, adapter }) => [id, adapter]), [['plain', 'terminal'], ['cca', 'terminal'], ['job', 'terminal'], ['loose', 'terminal']]);
  assert.deepEqual(live.map(({ handle }) => handle), [
    { tab: tabs[0], screenName: null, jobId: null, tmux: null },
    { tab: tabs[1], screenName: 'agent-3', jobId: null, tmux: null },
    { tab: tabs[2], screenName: null, jobId: 'e5469e7e', tmux: null },
    { tab: null, screenName: null, jobId: null, tmux: null },
  ]);
  // A tab titled after its screen, or "Terminal", says nothing about the session.
  assert.deepEqual(live.map(({ title }) => title), ['Plain', '', '', '']);
  assert.deepEqual(live.map(({ screenName }) => screenName), [null, 'agent-3', null, null]);
  assert.deepEqual(live.map(({ openable }) => openable), [true, true, true, false]);
  assert.deepEqual(live.map(({ front }) => front), ['active', null, null, null]);
  // A session whose tab was not found still lives in a window of its own: a closing window loses its tab first.
  assert.deepEqual(live.map(({ ownWindow }) => ownWindow), [true, false, false, true]);
  assert.deepEqual(live.map(({ parkable }) => parkable), [true, false, false, false]);
  // Quit takes a session in a tab or a screen; a background job and a session in neither are refused before anything stops.
  assert.deepEqual(live.map(({ quittable }) => quittable), [true, true, false, false]);
  assert.equal(terminal.failed, false);
});

test('terminal list: the front tab is last while another app is in front, and a failed tab list says so', async () => {
  const { entries: front } = await terminalWith(tabOutput(false, [[1, 1, '/dev/ttys005', 'true', 'true', 'x']])).list(shared([[10, 1, 'ttys005', 'claude']], [file('a', 10)]));
  assert.equal(front[0].front, 'last');

  const terminal = createTerminal({ ...terminalApp, listTabs: async () => Promise.reject(new Error('no Terminal')) });
  const { entries: live } = await terminal.list(shared([[10, 1, 'ttys005', 'claude']], [file('a', 10)]));
  assert.equal(terminal.failed, true);
  assert.deepEqual(live[0].handle, { tab: null, screenName: null, jobId: null, tmux: null });
});

test('terminal list: two processes that resume one session make one entry, the one in a tab', async () => {
  const rows = [[10, 1, 'ttys001', 'claude'], [11, 1, 'ttys002', 'claude'], [12, 1, 'ttys003', 'claude']];
  const output = tabOutput(true, [[1, 1, '/dev/ttys002', 'false', 'false', 'x']]);
  const { entries: live } = await terminalWith(output).list(shared(rows, [file('a', 10), file('b', 12), file('a', 11)]));
  assert.deepEqual(live.map(({ id, file: { pid } }) => [id, pid]), [['a', 11], ['b', 12]]);
});

test('terminal open: focuses the tab, else attaches to the job, else opens a screen viewer', async () => {
  const calls = [];
  const terminal = terminalWith('false\n', calls);
  const tab = { tty: 'ttys005', windowId: 1, index: 1 };
  const session = (handle) => ({ id: 'a', adapter: 'terminal', file: file('a', 10), handle: { tab: null, screenName: null, jobId: null, ...handle } });

  assert.deepEqual(await terminal.open(session({ tab, screenName: 'agent-3' })), [1, 2, 3, 4]);
  assert.deepEqual(await terminal.open(session({ jobId: 'e5469e7e' })), [5, 6, 7, 8]);
  assert.deepEqual(await terminal.open(session({ screenName: 'agent-3' })), [9, 10, 11, 12]);
  await assert.rejects(terminal.open(session({})), { status: 409, message: 'This session is not in a Terminal window.' });
  // A background session on another account attaches on that account's profile.
  await terminal.open({ ...session({ jobId: 'e5469e7e' }), file: file('a', 10, { roostConfigDir: '/h/.claude-team' }) });
  assert.deepEqual(calls, [['focusTab', tab], ['attachBackground', '/x', 'e5469e7e', null], ['openViewer', 'agent-3'], ['attachBackground', '/x', 'e5469e7e', '/h/.claude-team']]);
});

test('terminal open, quick: only a tab it already knows, and null instead of an error', async () => {
  const calls = [];
  const terminal = terminalWith('false\n', calls);
  const tab = { tty: 'ttys005', windowId: 1, index: 1 };
  const session = (handle) => ({ id: 'a', adapter: 'terminal', file: file('a', 10), handle: { tab: null, screenName: null, jobId: null, ...handle } });
  assert.deepEqual(await terminal.open(session({ tab }), { quick: true }), [1, 2, 3, 4]);
  assert.equal(await terminal.open(session({ jobId: 'e5469e7e' }), { quick: true }), null);
  assert.equal(await terminal.open(session({ screenName: 'agent-3' }), { quick: true }), null);
  assert.deepEqual(calls, [['focusTab', tab]]);

  const moved = createTerminal({ ...terminalApp, focusTab: async () => Promise.reject(new Error('This tab now shows another session.')) });
  assert.equal(await moved.open(session({ tab }), { quick: true }), null);
});

test('terminal paint: a tab is painted again only when its look changes', async () => {
  const painted = [];
  const terminal = createTerminal({ ...terminalApp, paintTab: async (...args) => void painted.push(args) });
  const tab = { tty: 'ttys005', windowId: 1, index: 1 };
  terminal.paint({ handle: { tab } }, 'Roost', '#112233', '#ebebeb');
  terminal.paint({ handle: { tab } }, 'Roost', '#112233', '#ebebeb');
  terminal.paint({ handle: { tab: null } }, 'Roost');
  terminal.paint({ handle: { tab } }, 'Roost');
  assert.deepEqual(painted, [[tab, 'Roost', '#112233', '#ebebeb'], [tab, 'Roost']]);
});

// --- the screen adapter ---

test('screen list: a session in a roost screen, a background job, and one in neither', async () => {
  const rows = [
    [40, 1, '??', 'SCREEN -dmS roost-ebaa55e4 bash -lc cd /x && exec claude'],
    [41, 40, 'pts/1', 'claude'],
    [80, 1, '??', 'claude'],
    [90, 1, 'pts/2', 'claude'],
  ];
  const files = [file('s', 41), file('job', 80, { kind: 'bg', jobId: 'e5469e7e' }), file('ssh', 90), file('s', 90)];
  const { entries: live } = await screen.list(shared(rows, files));
  assert.deepEqual(live.map(({ id, adapter, handle }) => [id, adapter, handle]), [
    ['s', 'screen', { screenName: 'roost-ebaa55e4', jobId: null }],
    ['job', 'screen', { screenName: null, jobId: 'e5469e7e' }],
    ['ssh', 'screen', { screenName: null, jobId: null }],
  ]);
  assert.deepEqual(live.map(({ openable, ownWindow, parkable, quittable, front, title }) => [openable, ownWindow, parkable, quittable, front, title]), [
    [true, false, false, true, null, ''],
    [false, false, false, false, null, ''],
    [false, true, false, false, null, ''],
  ]);
  assert.equal(screen.failed, false);
});

test('terminal and screen skip Claude Desktop\'s own process, also when the Desktop adapter is off', async () => {
  const rows = [[10, 1, 'ttys005', 'claude'], [20, 1, '??', 'claude --args-from-env']];
  const files = [file('plain', 10), file('desktop', 20, { entrypoint: 'claude-desktop', hostSessionId: 'local_x' })];
  const terminal = terminalWith(tabOutput(true, [[1, 1, '/dev/ttys005', 'true', 'true', '✳ Plain']]));
  assert.deepEqual((await terminal.list(shared(rows, files))).entries.map(({ id }) => id), ['plain']);
  assert.deepEqual((await screen.list(shared(rows, files))).entries.map(({ id }) => id), ['plain']);
});

test('terminal and screen skip the Claude Code that T3 Code runs, also when the T3 adapter is off; what runs in T3\'s terminal stays', async () => {
  const t3 = '/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta) /Applications/T3 Code (Beta).app/Contents/Resources/app.asar/apps/server/dist/bin.mjs';
  const rows = [[10, 1, 'ttys005', 'claude'], [40, 1, '??', t3], [20, 40, '??', 'claude --output-format stream-json'], [41, 40, 'ttys009', '-zsh'], [30, 41, 'ttys009', 'claude'], [42, 41, 'ttys009', 'node my-agent.js'], [31, 42, 'ttys009', 'claude --output-format stream-json']];
  const files = [file('plain', 10), file('t3', 20, { entrypoint: 'sdk-ts' }), file('in-t3-terminal', 30, { entrypoint: 'cli' }), file('sdk-in-t3-terminal', 31, { entrypoint: 'sdk-ts' })];
  const terminal = terminalWith(tabOutput(true, [[1, 1, '/dev/ttys005', 'true', 'true', '✳ Plain']]));
  const shown = ['plain', 'in-t3-terminal', 'sdk-in-t3-terminal'];
  assert.deepEqual((await terminal.list(shared(rows, files))).entries.map(({ id }) => id), shown);
  assert.deepEqual((await screen.list(shared(rows, files))).entries.map(({ id }) => id), shown);
});

test('screen open: refuses, since there is no screen to show a window on', async () => {
  const session = (handle) => ({ id: 'a', adapter: 'screen', file: file('a', 10), handle: { screenName: null, jobId: null, ...handle } });
  await assert.rejects(screen.open(session({ screenName: 'roost-ebaa55e4' })), (error) => error.message === 'Roost runs without a screen here.' && error.status === undefined);
  await assert.rejects(screen.open(session({ jobId: 'e5469e7e' })), { message: 'Roost runs without a screen here.' });
  await assert.rejects(screen.open(session({})), { status: 409, message: 'This session is not in a Terminal window.' });
  assert.equal(await screen.open(session({ screenName: 'roost-ebaa55e4' }), { quick: true }), null);
});

test('screen refresh: nothing to restart', () => {
  assert.deepEqual(screen.refreshPlan({ sessions: [] }), { running: false, sessions: 0, rearm: 0, busy: [], others: [], viewers: 0 });
  assert.deepEqual(screen.refresh({ sessions: [] }, {}), { status: 409, body: { error: 'No Claude session runs in a Terminal tab.' } });
});

test('terminal refresh: plans from the tabs in `held`, and lists again through `again`', async () => {
  const rows = [[10, 1, 'ttys005', 'claude'], [20, 19, 'ttys006', '-zsh'], [21, 20, 'ttys006', 'npm run dev']];
  const output = tabOutput(true, [
    [1, 1, '/dev/ttys005', 'true', 'true', '✳ Roost'],
    [2, 1, '/dev/ttys006', 'false', 'false', 'dev'],
  ]);
  const terminal = terminalWith(output);
  const loaded = shared(rows, [file('a', 10)]);
  const { entries, windows } = await terminal.list(loaded, { fresh: true });
  const held = { sessions: entries, windows, processes: (await loaded).processes, order: ['a'], titleOf: () => 'Roost', hadWork: () => false };

  assert.deepEqual(terminal.refreshPlan(held), { running: false, sessions: 1, rearm: 0, busy: [], others: ['npm run dev'], viewers: 0 });

  // `again` fails, so the restart ends at its first step, before it stops anything.
  let asked = 0;
  const again = async () => {
    asked += 1;
    throw new Error('test: stop before anything stops');
  };
  const started = terminal.refresh(held, { again, logFile: '/nonexistent-roost-test/restart.log' });
  assert.equal(started.status, 202);
  // The restart is over once another one may start.
  for (let tries = 0; screen.refresh({ sessions: [] }, {}).body.error === 'A restart is already running.' && tries < 100; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(asked, 1);
  assert.deepEqual(screen.refresh({ sessions: [] }, {}).body, { error: 'No Claude session runs in a Terminal tab.' });
});

test('terminal refresh: a session that may not come back where it runs stops the whole restart, before anything stops', async () => {
  const rows = [[10, 1, 'ttys005', 'claude']];
  const output = tabOutput(true, [[1, 1, '/dev/ttys005', 'true', 'true', '✳ Roost']]);
  const terminal = terminalWith(output);
  const loaded = shared(rows, [file('a', 10, { roostAccount: 'max', roostConfigDir: '/h/.claude-max' })]);
  const { entries, windows } = await terminal.list(loaded, { fresh: true });
  const held = { sessions: entries, windows, processes: (await loaded).processes, order: ['a'], titleOf: () => 'Customer work', hadWork: () => false };
  let asked = 0;
  const again = async () => {
    asked += 1;
    throw new Error('test: must not run');
  };
  const refused = terminal.refresh(held, { again, refusals: new Map([['a', '/x requires an account with a DPA.']]), logFile: '/nonexistent-roost-test/restart.log' });
  assert.deepEqual(refused, { status: 409, body: { error: 'Customer work would not come back: /x requires an account with a DPA. Quit it first, then restart.' } });
  assert.equal(asked, 0);
  assert.deepEqual(restartTargets({ live: entries, processes: (await loaded).processes }, ['a'], () => '', () => false).map(({ account, configDir }) => [account, configDir]), [['max', '/h/.claude-max']]);
});

// --- every adapter ---

test('the adapters\' lists merge into one entry per session: the first adapter that lists it wins', () => {
  const entry = (id, adapter) => ({ id, adapter });
  const lists = [
    { entries: [entry('a', 'terminal'), entry('b', 'terminal')], windows: [] },
    { entries: [entry('b', 'browser'), entry('c', 'browser')] },
    { entries: [] },
  ];
  assert.deepEqual(mergeLists(lists), [entry('a', 'terminal'), entry('b', 'terminal'), entry('c', 'browser')]);
});

test('a tile is one per session: a Remote Control tab of a listed session becomes a place to open it', () => {
  const local = { id: 'a', adapter: 'terminal', ownWindow: true };
  const tab = { id: 'session_01X', adapter: 'browser', bridge: 'a' };
  const chat = { id: 'chat_1', adapter: 'browser', bridge: null };
  // A bridge to a session no adapter lists keeps its own tile.
  const orphan = { id: 'session_02Y', adapter: 'browser', bridge: 'gone' };
  const lists = [{ entries: [local] }, { entries: [tab, chat, orphan] }];
  assert.deepEqual(mergeLists(lists), [{ ...local, alsoOpenIn: [tab] }, chat, orphan]);
  // The owner wins whatever the adapter order.
  assert.deepEqual(mergeLists([...lists].reverse()), [chat, orphan, { ...local, alsoOpenIn: [tab] }]);
  assert.equal(local.alsoOpenIn, undefined);
});

// --- the browser adapter ---

test('a claude.ai tab names its session: Claude Code on the web or Remote Control, or a chat', () => {
  assert.deepEqual(sessionOfTab('https://claude.ai/code/session_01HpJnkC924twAVMnKy5LUwm'), { id: 'session_01HpJnkC924twAVMnKy5LUwm', url: 'https://claude.ai/code/session_01HpJnkC924twAVMnKy5LUwm' });
  assert.deepEqual(sessionOfTab('https://claude.ai/code/session_01Hp?tab=diff#x'), { id: 'session_01Hp', url: 'https://claude.ai/code/session_01Hp' });
  assert.deepEqual(sessionOfTab('https://claude.ai/chat/0F1E2D3C-4B5A-6978-8796-a5b4c3d2e1f0'), { id: 'chat_0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0', url: 'https://claude.ai/chat/0F1E2D3C-4B5A-6978-8796-a5b4c3d2e1f0' });
  for (const url of ['https://claude.ai/new', 'https://claude.ai/code', 'https://claude.ai/chat/not-a-uuid', 'https://evil.example/https://claude.ai/chat/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0', 'https://claude.ai.evil.example/code/session_01X']) {
    assert.equal(sessionOfTab(url), null, url);
  }
});

test('a page title loses the " - Claude" that claude.ai adds', () => {
  assert.equal(cleanPageTitle('Plan the launch - Claude'), 'Plan the launch');
  assert.equal(cleanPageTitle('Fix the flaky test – Claude Code'), 'Fix the flaky test');
  assert.equal(cleanPageTitle('Claude'), '');
  assert.equal(cleanPageTitle('Claude Shannon biography'), 'Claude Shannon biography');
});

test('the browser tab list: tabs with clean titles, and a short reason per browser Roost may not read', () => {
  const output = JSON.stringify({
    tabs: [{ browser: 'Google Chrome', windowId: '91', index: 2, url: 'https://claude.ai/chat/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0', title: 'Plan - Claude' }],
    failed: [
      { browser: 'Safari', error: 'Error: Not authorized to send Apple events to Safari. (-1743)' },
      { browser: 'Google Chrome', error: 'Error: something else' },
    ],
  });
  assert.deepEqual(parseBrowserTabs(output), {
    tabs: [{ browser: 'Google Chrome', windowId: '91', index: 2, url: 'https://claude.ai/chat/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0', title: 'Plan' }],
    reasons: ['Roost may not read the tabs of Safari: allow it in System Settings > Privacy & Security > Automation.', 'Roost cannot read the tabs of Google Chrome.'],
  });
});

const CHAT_URL = 'https://claude.ai/chat/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
const browserTab = (url, title = 'x', browser = 'Google Chrome') => ({ browser, windowId: 1, index: 1, url, title });

function browserWith(listed, calls = [], runs = true) {
  return createBrowser({
    browserRuns: () => runs,
    listTabs: async () => (calls.push(['listTabs']), listed instanceof Error ? Promise.reject(listed) : JSON.stringify(listed)),
    focusTab: async (handle) => (calls.push(['focusTab', handle]), handle.url === CHAT_URL ? [1, 2, 3, 4] : null),
    openUrl: async (url) => void calls.push(['openUrl', url]),
  });
}

test('browser list: one entry per tab session, without a session file, and a bridge for a Remote Control tab', async () => {
  const tabs = [
    browserTab(CHAT_URL, 'Plan - Claude'),
    browserTab('https://claude.ai/code/session_01A', 'Roost - Claude', 'Safari'),
    browserTab('https://claude.ai/code/session_01B?x=1', 'Web'),
    browserTab(`${CHAT_URL}?again`, 'Plan again - Claude'),
    browserTab('https://claude.ai/new', 'Claude'),
  ];
  const browser = browserWith({ tabs, failed: [] });
  const { entries } = await browser.list(shared([], [file('local-a', 10, { bridgeSessionId: 'session_01A' }), file('local-b', 11)]), { fresh: true });
  assert.deepEqual(entries.map(({ id, title, bridge, handle }) => [id, title, bridge, handle]), [
    ['chat_0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0', 'Plan', null, { browser: 'Google Chrome', url: CHAT_URL }],
    ['session_01A', 'Roost', 'local-a', { browser: 'Safari', url: 'https://claude.ai/code/session_01A' }],
    ['session_01B', 'Web', null, { browser: 'Google Chrome', url: 'https://claude.ai/code/session_01B' }],
  ]);
  const [chat] = entries;
  assert.deepEqual(chat.file, { sessionId: chat.id, pid: null, status: 'idle', statusUpdatedAt: null, cwd: null, name: null });
  assert.deepEqual([chat.adapter, chat.openable, chat.ownWindow, chat.parkable, chat.quittable, chat.front], ['browser', true, false, false, false, null]);
  assert.equal(chat.icon, 'claude');
  assert.equal(browser.failed, false);
  assert.equal(browser.reason, null);
});

test('browser list: a browser Roost may not read says why, and a failed list is empty', async () => {
  const denied = browserWith({ tabs: [browserTab(CHAT_URL)], failed: [{ browser: 'Safari', error: 'Not authorized to send Apple events to Safari. (-1743)' }] });
  const { entries } = await denied.list(shared([], []), { fresh: true });
  assert.equal(entries.length, 1);
  assert.equal(denied.failed, true);
  assert.match(denied.reason, /Automation/);

  const broken = browserWith(new Error('osascript: timeout'));
  assert.deepEqual((await broken.list(shared([], []), { fresh: true })).entries, []);
  assert.equal(broken.failed, true);
});

test('browser list: no osascript while neither Chrome nor Safari runs', async () => {
  const calls = [];
  const browser = browserWith({ tabs: [browserTab(CHAT_URL)], failed: [] }, calls, false);
  assert.deepEqual((await browser.list(shared([], []), { fresh: true })).entries, []);
  assert.deepEqual(calls, []);
  assert.equal(browser.failed, false);
});

test('Chrome or Safari runs when ps shows the app, not a headless Chrome or a helper', () => {
  const runs = (command) => browserApp.browserRuns(parseProcesses(ps([[10, 1, '??', command]])));
  assert.equal(runs('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --restart'), true);
  assert.equal(runs('/Applications/Safari.app/Contents/MacOS/Safari'), true);
  assert.equal(runs('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new --remote-debugging-port=0'), false);
  assert.equal(runs('/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer)'), false);
  assert.equal(runs('/bin/zsh -c open -a Safari'), false);
});

test('browser open: brings the tab forward, or opens its URL when the tab is gone; quick only focuses', async () => {
  const calls = [];
  const browser = browserWith({ tabs: [], failed: [] }, calls);
  const open = (url) => ({ handle: { browser: 'Google Chrome', url } });
  assert.deepEqual(await browser.open(open(CHAT_URL)), [1, 2, 3, 4]);
  assert.equal(await browser.open(open('https://claude.ai/code/session_01B')), null);
  assert.equal(await browser.open(open('https://claude.ai/code/session_01C'), { quick: true }), null);
  assert.deepEqual(calls, [
    ['focusTab', { browser: 'Google Chrome', url: CHAT_URL }],
    ['focusTab', { browser: 'Google Chrome', url: 'https://claude.ai/code/session_01B' }],
    ['openUrl', 'https://claude.ai/code/session_01B'],
    ['focusTab', { browser: 'Google Chrome', url: 'https://claude.ai/code/session_01C' }],
  ]);
});

test('browser starts: a new chat, and a new Claude Code on the web session', async () => {
  const calls = [];
  const browser = browserWith({ tabs: [], failed: [] }, calls);
  assert.deepEqual(browser.starts.map(({ id, label }) => [id, label]), [['chat', 'New chat'], ['code', 'New Claude Code on the web session']]);
  for (const start of browser.starts) await start.run();
  assert.deepEqual(calls, [['openUrl', 'https://claude.ai/new'], ['openUrl', 'https://claude.ai/code']]);
});

test('a Remote Control id becomes only a claude.ai/code URL', () => {
  assert.equal(remoteControlUrl('session_01HpJnkC924twAVMnKy5LUwm'), 'https://claude.ai/code/session_01HpJnkC924twAVMnKy5LUwm');
  for (const bad of [null, undefined, 42, '', 'session_', 'session_01/../x', 'session_01?x=1', 'https://evil.example/session_01', 'session_01\n', 'chat_01', `session_${'a'.repeat(101)}`]) {
    assert.equal(remoteControlUrl(bad), null, String(bad));
  }
});
