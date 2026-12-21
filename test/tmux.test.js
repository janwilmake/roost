// tmux in the Terminal adapter: the parts, then list, open and sendText through a fake `tmux` (test/fixtures) that
// records its calls, on a fake process tree and a fake Terminal. Nothing here runs tmux or Terminal.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { parseProcesses } from '../src/sessions.js';
import { otherTabs } from '../src/restart.js';
import { run } from '../src/adapters/shell.js';
import { createTerminal } from '../src/adapters/terminal.js';
import * as terminalApp from '../src/adapters/terminal-app.js';
import { parseTabs } from '../src/adapters/terminal-app.js';
import { appOf, createTmux, findTmux, parseList, placePane, socketOf, tmuxServer } from '../src/adapters/tmux.js';

const FAKE = new URL('./fixtures/fake-tmux.mjs', import.meta.url).pathname;
const STARTED = 'Tue Nov 10 10:42:38 2026';
const ps = (rows) => rows.map(([pid, ppid, tty, command]) => `${pid} ${ppid} ${tty} ${STARTED}     ${command}`).join('\n');
const dir = mkdtempSync(join(tmpdir(), 'roost-tmux-'));
after(() => rmSync(dir, { recursive: true, force: true }));

/** The fake tmux, with its list output; `calls()` reads what it was asked, and empties the record. */
function fakeTmux(list = '') {
  writeFileSync(join(dir, 'list'), list);
  writeFileSync(join(dir, 'calls'), '');
  const tmux = createTmux(FAKE, (file, args, options) => run(file, args, { ...options, env: { ...process.env, ROOST_TEST_TMUX: dir } }));
  const calls = () => {
    const lines = readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    writeFileSync(join(dir, 'calls'), '');
    return lines;
  };
  return { tmux, calls };
}

function fakeApp(output, calls) {
  const record = (name, result) => async (...args) => {
    calls.push([name, ...args]);
    return result;
  };
  return { ...terminalApp, listTabs: async () => output, focusTab: record('focusTab', [1, 2, 3, 4]), runCommand: record('runCommand', [5, 6, 7, 8]), activate: record('activate'), attachBackground: record('attachBackground', [9, 9, 9, 9]) };
}

const TERMINAL = '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal';
// A tmux server on /s/sock with two Claude panes in session $0 and a pane in session $1 that attaches to a background job;
// its one client runs in a Terminal tab on $0. A second server, on /s/gone, does not answer.
const TREE = [
  [300, 1, '??', 'tmux -S /s/sock new -s work'],
  [301, 300, 'ttys010', '-zsh'],
  [302, 301, 'ttys010', 'claude'],
  [303, 300, 'ttys011', '-zsh'],
  [304, 303, 'ttys011', 'claude --model opus'],
  [502, 300, 'ttys012', '-zsh'],
  [503, 502, 'ttys012', '/Users/x/.local/bin/claude attach abcd1234'],
  [500, 1, 'ttys030', 'claude bg-spare --bg-spare /tmp/x.sock'],
  [308, 1, '??', TERMINAL],
  [309, 308, 'ttys005', 'login -pf x'],
  [310, 309, 'ttys005', 'tmux attach -t work'],
  [400, 1, '??', 'tmux -S /s/gone'],
  [401, 400, 'ttys020', 'claude'],
];
const LIST = ['pane 300 301 %1 @1 $0 1 1', 'pane 300 303 %2 @2 $0 0 1', 'pane 300 502 %3 @3 $1 1 1', 'client 310 /dev/ttys005 $0', ''].join('\n');
const file = (sessionId, pid, extra = {}) => ({ sessionId, pid, cwd: '/x', status: 'idle', ...extra });

// --- the parts ---

test('findTmux: tmux on PATH, and none with ROOST_TMUX=0', () => {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'tmux'), '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(findTmux({ PATH: bin }), join(bin, 'tmux'));
  assert.equal(findTmux({ PATH: bin, ROOST_TMUX: '0' }), null);
  assert.equal(createTmux(null), null);
});

test('socketOf: -S, else -L or default in tmux\'s folder; flags after the command do not count', () => {
  const where = { uid: 501, tmpdir: '/private/tmp' };
  assert.equal(socketOf('tmux', where), '/private/tmp/tmux-501/default');
  assert.equal(socketOf('tmux new -s work', where), '/private/tmp/tmux-501/default');
  assert.equal(socketOf('/opt/homebrew/bin/tmux -L work new -s x', where), '/private/tmp/tmux-501/work');
  assert.equal(socketOf('tmux -2uLwork', where), '/private/tmp/tmux-501/work');
  // Every flag of tmux without a value (getopt "2c:CDdf:hlL:NqS:T:uUvV") can come before one with a value.
  assert.equal(socketOf('tmux -qL work', where), '/private/tmp/tmux-501/work');
  assert.equal(socketOf('tmux -dUS /s/sock', where), '/s/sock');
  assert.equal(socketOf('tmux -f /x/tmux.conf -S /s/sock attach', where), '/s/sock');
  assert.equal(socketOf('tmux new -s x -L notaflag', where), '/private/tmp/tmux-501/default');
});

test('tmuxServer: the tmux process above a pane, not a shell that mentions tmux', () => {
  const processes = parseProcesses(ps([...TREE, [600, 1, 'ttys040', '/bin/zsh -c echo tmux'], [601, 600, 'ttys040', 'claude']]));
  assert.equal(tmuxServer(302, processes).pid, 300);
  assert.equal(tmuxServer(503, processes).pid, 300);
  assert.equal(tmuxServer(601, processes), null);
  assert.equal(tmuxServer(500, processes), null);
});

test('parseList and placePane: the client in a Terminal tab, on the pane\'s session first, else one in another app', () => {
  const { panes, clients } = parseList(LIST);
  assert.deepEqual(panes[0], { serverPid: 300, panePid: 301, paneId: '%1', windowId: '@1', sessionId: '$0', shown: true });
  assert.deepEqual(clients, [{ pid: 310, tty: 'ttys005', sessionId: '$0' }]);

  const pane = { socket: '/s/sock', paneId: '%3', windowId: '@3', sessionId: '$1', shown: true };
  const iterm = { pid: 1, tty: 'ttys001', sessionId: '$1', app: '/Applications/iTerm.app' };
  const elsewhere = { pid: 2, tty: 'ttys005', sessionId: '$0', app: '/System/Applications/Utilities/Terminal.app' };
  const tab = { tty: 'ttys005', windowId: 7, index: 1 };
  assert.deepEqual(placePane({ ...pane, clients: [iterm, elsewhere] }, [tab]), { ...pane, client: elsewhere, tab });
  assert.deepEqual(placePane({ ...pane, clients: [elsewhere, iterm] }, []), { ...pane, client: iterm, tab: null });
  assert.deepEqual(placePane({ ...pane, clients: [{ ...iterm, app: null }] }, []), { ...pane, client: null, tab: null });
});

test('appOf: the outermost app above a tmux client, iTerm2 by its bundle id, none over ssh', () => {
  const processes = parseProcesses(ps([
    [700, 1, '??', '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper.app/Contents/MacOS/Code Helper --type=utility'],
    [701, 700, 'ttys050', '-zsh'],
    [702, 701, 'ttys050', 'tmux attach'],
    [710, 1, '??', '/Users/x/Library/Application Support/iTerm2/iTermServer-3.5.4 /Users/x/Library/Application Support/iTerm2/iterm2-daemon-1.socket'],
    [711, 710, 'ttys051', 'login -fp x'],
    [712, 711, 'ttys051', 'tmux a'],
    [720, 1, '??', '/Applications/Ghostty.app/Contents/MacOS/ghostty'],
    [721, 720, 'ttys052', 'tmux a'],
    [730, 1, '??', 'sshd: x@ttys053'],
    [731, 730, 'ttys053', 'tmux a'],
  ]));
  assert.equal(appOf(702, processes), '/Applications/Visual Studio Code.app');
  assert.equal(appOf(712, processes), 'com.googlecode.iterm2');
  assert.equal(appOf(721, processes), '/Applications/Ghostty.app');
  assert.equal(appOf(731, processes), null);
});

// --- through the Terminal adapter ---

test('terminal list: a Claude pane in tmux, and what attaches to a background job in tmux; one question per server', async () => {
  const { tmux, calls } = fakeTmux(LIST);
  const output = ['true', '1\t1\t/dev/ttys005\ttrue\ttrue\twork'].join('\n');
  const terminal = createTerminal(fakeApp(output, []), tmux);
  const files = [file('a', 302), file('b', 304), file('job', 500, { kind: 'bg', jobId: 'abcd1234' }), file('gone', 401)];
  const { entries } = await terminal.list(Promise.resolve({ claude: files, processes: parseProcesses(ps(TREE)) }));
  const [tab] = parseTabs(output).tabs;
  const client = { pid: 310, tty: 'ttys005', sessionId: '$0', app: '/System/Applications/Utilities/Terminal.app' };
  const at = (paneId, windowId, sessionId, shown) => ({ socket: '/s/sock', paneId, windowId, sessionId, shown, client, tab });

  assert.deepEqual(entries.map(({ id, handle }) => [id, handle]), [
    ['a', { tab: null, screenName: null, jobId: null, tmux: at('%1', '@1', '$0', true) }],
    ['b', { tab: null, screenName: null, jobId: null, tmux: at('%2', '@2', '$0', false) }],
    ['job', { tab: null, screenName: null, jobId: 'abcd1234', tmux: at('%3', '@3', '$1', true) }],
    ['gone', { tab: null, screenName: null, jobId: null, tmux: null }],
  ]);
  // The client's tab is the front tab of `a` only, the pane it shows; it never takes the title of the tmux window.
  assert.deepEqual(entries.map(({ front, title }) => [front, title]), [['active', ''], [null, ''], [null, ''], [null, '']]);
  // A pane outlives its window, so Roost does not keep or park it, also when its server does not answer; Quit stops
  // Claude and leaves the pane's shell.
  assert.deepEqual(entries.map(({ openable, ownWindow, parkable, quittable }) => [openable, ownWindow, parkable, quittable]), [
    [true, false, false, true],
    [true, false, false, true],
    [true, false, false, false],
    [false, false, false, false],
  ]);
  const asked = calls();
  assert.equal(asked.length, 2);
  assert.deepEqual(asked.map((args) => args.slice(0, 3)).sort(), [['-S', '/s/gone', 'list-panes'], ['-S', '/s/sock', 'list-panes']]);
  assert.ok(asked[0].includes(';') && asked[0].includes('list-clients'));
});

test('terminal list: tmux is not asked when no session runs in tmux', async () => {
  const { tmux, calls } = fakeTmux(LIST);
  const terminal = createTerminal(fakeApp('true\n1\t1\t/dev/ttys005\ttrue\ttrue\tx', []), tmux);
  await terminal.list(Promise.resolve({ claude: [file('plain', 10)], processes: parseProcesses(ps([[10, 1, 'ttys005', 'claude']])) }));
  assert.deepEqual(calls(), []);
});

test('terminal list: a tmux server that hangs holds a poll for a second at most, and its panes are left out', async () => {
  const { tmux } = fakeTmux(LIST);
  const terminal = createTerminal(fakeApp('true\n', []), tmux);
  const processes = parseProcesses(ps([...TREE, [450, 1, '??', 'tmux -S /s/hung'], [451, 450, 'ttys021', 'claude']]));
  const started = Date.now();
  const { entries } = await terminal.list(Promise.resolve({ claude: [file('a', 302), file('hung', 451)], processes }));
  assert.ok(Date.now() - started < 2500);
  assert.deepEqual(entries.map(({ id, handle }) => [id, Boolean(handle.tmux)]), [['a', true], ['hung', false]]);
});

test('terminal open: selects the pane, moves the client when it shows another session, and brings its tab forward', async () => {
  const { tmux, calls } = fakeTmux();
  const app = [];
  const terminal = createTerminal(fakeApp('false\n', app), tmux);
  const tab = { tty: 'ttys005', windowId: 1, index: 1 };
  const client = { pid: 310, tty: 'ttys005', sessionId: '$0', app: '/System/Applications/Utilities/Terminal.app' };
  const session = (pane, extra = {}) => ({ id: 'a', adapter: 'terminal', file: file('a', 302), handle: { tab: null, screenName: null, jobId: null, tmux: { socket: '/s/sock', windowId: '@1', paneId: '%1', sessionId: '$0', shown: false, ...pane }, ...extra } });

  assert.deepEqual(await terminal.open(session({ client, tab })), [1, 2, 3, 4]);
  assert.deepEqual(calls(), [['-S', '/s/sock', 'select-window', '-t', '@1', ';', 'select-pane', '-t', '%1']]);

  assert.deepEqual(await terminal.open(session({ paneId: '%3', windowId: '@3', sessionId: '$1', client, tab }, { jobId: 'abcd1234' })), [1, 2, 3, 4]);
  assert.deepEqual(calls(), [
    ['-S', '/s/sock', 'select-window', '-t', '@3', ';', 'select-pane', '-t', '%3'],
    ['-S', '/s/sock', 'switch-client', '-c', '/dev/ttys005', '-t', '%3'],
  ]);
  assert.deepEqual(app, [['focusTab', tab], ['focusTab', tab]]);
});

test('terminal open: a client in another app brings that app forward; without a client, a Terminal window attaches', async () => {
  const { tmux, calls } = fakeTmux();
  const app = [];
  const terminal = createTerminal(fakeApp('false\n', app), tmux);
  const session = (pane) => ({ id: 'a', adapter: 'terminal', file: file('a', 302), handle: { tab: null, screenName: null, jobId: null, tmux: { socket: '/s/my sock', windowId: '@1', paneId: '%1', sessionId: '$0', shown: true, tab: null, ...pane } } });

  assert.equal(await terminal.open(session({ client: { pid: 1, tty: 'ttys001', sessionId: '$0', app: '/Applications/iTerm.app' } })), null);
  assert.deepEqual(await terminal.open(session({ client: null })), [5, 6, 7, 8]);
  assert.deepEqual(app, [['activate', '/Applications/iTerm.app'], ['runCommand', `exec '${FAKE}' '-S' '/s/my sock' 'attach-session' '-t' '$0'`]]);
  assert.equal(calls().length, 2);

  // A quick click only goes through tmux for a client in a Terminal tab; the slow open does the rest.
  assert.equal(await terminal.open(session({ client: null }), { quick: true }), null);
  assert.deepEqual(calls(), []);
});

test('terminal sendText: ends copy mode, then types into the pane literally and sends it; an old tmux types it anyway', async () => {
  const { tmux, calls } = fakeTmux();
  const terminal = createTerminal(fakeApp('false\n', []), tmux);
  const send = (socket) => terminal.sendText({ handle: { tab: null, screenName: null, jobId: null, tmux: { socket, paneId: '%2' } } }, '-v first;\nsecond;');
  await send('/s/sock');
  const [reset, call] = calls();
  assert.deepEqual(reset, ['-S', '/s/sock', 'copy-mode', '-q', '-t', '%2']);
  assert.deepEqual(call, ['-S', '/s/sock', 'send-keys', '-t', '%2', '-l', '--', '-v first; second\\;', ';', 'send-keys', '-t', '%2', 'Enter']);
  // As tmux splits its arguments into commands (cmd_parse_from_arguments): one that ends in `;` ends a command, `\;` is a `;`.
  const commands = [[]];
  for (const arg of call.slice(2)) {
    if (!arg.endsWith(';')) commands.at(-1).push(arg);
    else if (arg.endsWith('\\;')) commands.at(-1).push(`${arg.slice(0, -2)};`);
    else {
      if (arg.length > 1) commands.at(-1).push(arg.slice(0, -1));
      commands.push([]);
    }
  }
  assert.deepEqual(commands, [['send-keys', '-t', '%2', '-l', '--', '-v first; second;'], ['send-keys', '-t', '%2', 'Enter']]);

  // tmux before 3.2 has no copy-mode -q.
  await send('/s/old');
  assert.deepEqual(calls().map((args) => args[2]), ['copy-mode', 'send-keys']);
});

test('restart: the Terminal tab of a tmux client is a viewer, so what runs in tmux keeps running', () => {
  const processes = parseProcesses(ps([[20, 19, 'ttys006', '-zsh'], [21, 20, 'ttys006', 'tmux attach -t work'], [30, 29, 'ttys007', '-zsh'], [31, 30, 'ttys007', 'tmux']]));
  const tabs = [{ tty: 'ttys006', title: 'work' }, { tty: 'ttys007', title: 'x' }];
  assert.deepEqual(otherTabs({ tabs, processes }, []).map(({ viewer }) => viewer), [true, true]);
});
