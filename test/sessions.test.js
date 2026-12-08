import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyNewOrder, parseBounds, cleanTitle, deriveStatus, isSameProcess, locate, mergeOrder, parseProcesses, parseTabs, summarizeHistory, lastAiTitle, waitingForUs, ruleSnoozes, ruleSnoozeEnd, moveIntoTopic, isShownSession, wipStart, wipChange, WIP_MAX_MS, waitingForTeam, inProgress, deadlines, restartArgs, workingTabCount, lightColor, topicForFolder } from '../src/sessions.js';
import { validatePatch, validateTopicPatch } from '../src/store.js';
import { otherTabs, screenWindow, shellChildren } from '../src/restart.js';

const NOW = 1_000_000;
const STARTED = 'Tue Nov 10 10:42:38 2026';

function ps(rows) {
  return rows.map(([pid, ppid, tty, command]) => `${pid} ${ppid} ${tty} ${STARTED}     ${command}`).join('\n');
}

test('status: only busy is working, and a running shell command is its own state', () => {
  assert.equal(deriveStatus({ rawStatus: 'busy', now: NOW }), 'working');
  assert.equal(deriveStatus({ rawStatus: 'shell', now: NOW }), 'shell');
});

test('status: idle needs me until I saw it', () => {
  assert.equal(deriveStatus({ rawStatus: 'idle', statusUpdatedAt: 500, lastSeenAt: 400, now: NOW }), 'needs-me');
  assert.equal(deriveStatus({ rawStatus: 'idle', statusUpdatedAt: 500, lastSeenAt: 600, now: NOW }), 'quiet');
});

test('status: waiting and unknown values always need me', () => {
  assert.equal(deriveStatus({ rawStatus: 'waiting', statusUpdatedAt: 500, lastSeenAt: 600, now: NOW }), 'needs-me');
  assert.equal(deriveStatus({ rawStatus: 'brand-new', now: NOW }), 'needs-me');
});

test('status: snooze wins until it expires', () => {
  assert.equal(deriveStatus({ rawStatus: 'waiting', snoozeUntil: NOW + 1, now: NOW }), 'snoozed');
  assert.equal(deriveStatus({ rawStatus: 'waiting', snoozeUntil: NOW - 1, now: NOW }), 'needs-me');
});

test('a stale file that names a reused pid is not live', () => {
  const processes = parseProcesses(ps([[10, 1, 'ttys001', 'claude']]));
  const startedMs = new Date(STARTED).getTime();
  assert.equal(isSameProcess({ pid: 10, startedAt: startedMs + 3000 }, processes), true);
  assert.equal(isSameProcess({ pid: 10, startedAt: startedMs - 3_600_000 }, processes), false);
  assert.equal(isSameProcess({ pid: 11 }, processes), false);
});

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

test('locate finds the tab of a plain terminal session', () => {
  const processes = parseProcesses(ps([[10, 1, 'ttys005', 'claude']]));
  const tab = { tty: 'ttys005', windowId: 1, index: 1 };
  assert.deepEqual(locate(10, processes, [tab]), { tab, screenName: null, jobId: null });
});

const SCREEN_TREE = [
  [50, 1, '??', '/usr/bin/screen -T screen-256color -dmS agent-3 /bin/zsh -lic exec /bin/bash /x/agent-3.command'],
  [51, 50, 'ttys020', '/bin/bash /x/agent-3.command'],
  [52, 51, 'ttys020', 'claude --dangerously-skip-permissions'],
];

test('locate finds the viewer tab of a cca agent', () => {
  const processes = parseProcesses(ps([...SCREEN_TREE, [60, 2, 'ttys007', '/usr/bin/screen -r agent-3']]));
  const tab = { tty: 'ttys007', windowId: 2, index: 1 };
  assert.deepEqual(locate(52, processes, [tab]), { tab, screenName: 'agent-3', jobId: null });
});

test('locate reports a cca agent with no viewer', () => {
  const processes = parseProcesses(ps([...SCREEN_TREE, [60, 2, 'ttys007', '/usr/bin/screen -r agent-30']]));
  assert.deepEqual(locate(52, processes, [{ tty: 'ttys007', windowId: 2, index: 1 }]), { tab: null, screenName: 'agent-3', jobId: null });
});

test('locate finds the tab that attaches to a background session', () => {
  const job = [80, 79, 'ttys042', '/Users/x/.local/share/claude/versions/2.1.328 --session-id e5 --fork-session'];
  const processes = parseProcesses(ps([job, [90, 89, 'ttys009', 'claude attach e5469e7e']]));
  const tab = { tty: 'ttys009', windowId: 3, index: 1 };
  assert.deepEqual(locate(80, processes, [tab], 'e5469e7e'), { tab, screenName: null, jobId: 'e5469e7e' });
  assert.deepEqual(locate(80, processes, [], 'e5469e7e'), { tab: null, screenName: null, jobId: 'e5469e7e' });
});

test('locate finds a screen whose first flag names it, as roost-host starts them', () => {
  const processes = parseProcesses(ps([
    [40, 1, '??', 'SCREEN -dmS roost-ebaa55e4 bash -lc cd /x && exec claude'],
    [41, 40, 'ttys030', 'claude'],
  ]));
  assert.deepEqual(locate(41, processes, []), { tab: null, screenName: 'roost-ebaa55e4', jobId: null });
});

test('a shell that only mentions screen in its arguments is not a screen session', () => {
  const processes = parseProcesses(ps([
    [70, 1, '??', "/bin/zsh -c eval '/usr/bin/screen -dmS roost-test /bin/sleep 9'"],
    [71, 70, '??', 'claude'],
  ]));
  assert.deepEqual(locate(71, processes, []), { tab: null, screenName: null, jobId: null });
});

test('history gives folders by session count and sessions by last use, without agent slots', () => {
  const line = (project, sessionId, timestamp, display = 'x') => JSON.stringify({ project, sessionId, timestamp, display });
  const history = [
    line('/w/a', '1', 10, 'first prompt'), line('/w/a', '1', 50),
    line('/w/b', '2', 20), line('/w/b', '3', 30),
    line('/Users/x/.claude/agents/agent-1', '4', 99), line('/Users/x/.claude/agents/agent-1', '5', 98),
    'not json', '',
  ].join('\n');
  const { locations, recent } = summarizeHistory(history);
  assert.deepEqual(locations, ['/w/b', '/w/a']);
  assert.deepEqual(recent.map(({ id }) => id), ['1', '3', '2']);
  assert.deepEqual(recent[0], { id: '1', cwd: '/w/a', firstPrompt: 'first prompt', lastAt: 50 });
});

test('the last AI title in a transcript wins, and a cut-off line is skipped', () => {
  const text = '{"type":"ai-title","aiTitle":"Old"}\n{"type":"ai-title","aiTitle":"New \\"one\\""}\n{"type":"ai-title","aiTitle":"Cut';
  assert.equal(lastAiTitle(text), 'New "one"');
  assert.equal(lastAiTitle('nothing here'), null);
});

test('the badge counts the header, or else the items waiting for you', () => {
  assert.equal(waitingForUs('Waiting for us: 2 · Waiting for them: 5\nAbout: x'), 2);
  assert.equal(waitingForUs('Acme — Waiting for us: 1\nGlobex — Waiting for us: 3'), 4);
  assert.equal(waitingForUs('About: x\nWaiting for you:\n- a\n- b\nWaiting for others:\n- c'), 2);
  assert.equal(waitingForUs('About: nothing waits'), 0);
  assert.equal(waitingForUs(null), 0);
  assert.equal(waitingForUs('Late: 1 · Waiting for us: 4 · Waiting for them: 2'), 1);
  assert.equal(waitingForUs('Acme — Late: 0 · Waiting for us: 3\nGlobex — Late: 2 · Waiting for us: 1'), 2);
});

test('new sessions go at the end, and ended sessions keep their place', () => {
  assert.deepEqual(mergeOrder(['a', 'gone', 'b'], ['b', 'new', 'a']), ['a', 'gone', 'b', 'new']);
});

test('a reorder ignores unknown ids and keeps ended sessions', () => {
  assert.deepEqual(applyNewOrder(['a', 'gone', 'b'], ['b', 'evil', 'a'], ['a', 'b']), ['b', 'a', 'gone']);
});

test('topic fields are validated', () => {
  assert.deepEqual(validateTopicPatch({ name: '  Customers ', collapsed: true, id: 'x' }), { name: 'Customers', collapsed: true });
  assert.throws(() => validateTopicPatch({ name: '   ' }));
  assert.throws(() => validateTopicPatch({ collapsed: 'yes' }));
  assert.deepEqual(validatePatch({ topic: null }), { topic: null });
  assert.throws(() => validatePatch({ topic: 5 }));
  assert.deepEqual(validatePatch({ color: '#3c1612' }), { color: '#3c1612' });
  assert.deepEqual(validatePatch({ color: null }), { color: null });
  assert.throws(() => validatePatch({ color: 'red' }));
});

test('validatePatch keeps only known fields and rejects bad values', () => {
  assert.deepEqual(validatePatch({ title: 'x', description: 'y', lastSeenAt: 5 }), { title: 'x' });
  assert.throws(() => validatePatch({ photo: 'javascript:alert(1)' }));
  assert.throws(() => validatePatch({ snoozeUntil: 'soon' }));
  assert.deepEqual(validatePatch({ photo: null, snoozeUntil: null }), { photo: null, snoozeUntil: null });
  assert.deepEqual(validatePatch({ notes: '  Waits for the client. ' }), { notes: 'Waits for the client.' });
  assert.throws(() => validatePatch({ notes: 'x'.repeat(3001) }));
});

test('repeating snoozes follow the local week, and end on the first hour they no longer hold', () => {
  const wednesday10 = new Date(2026, 10, 11, 10, 30);
  const wednesday20 = new Date(2026, 10, 11, 20, 0);
  const saturday = new Date(2026, 10, 14, 12, 0);
  assert.equal(ruleSnoozes(['workday'], wednesday10), true);
  assert.equal(ruleSnoozes(['workday'], wednesday20), false);
  assert.equal(ruleSnoozes(['week'], saturday), false);
  assert.equal(ruleSnoozes(['weekend'], saturday), true);
  assert.equal(ruleSnoozeEnd(['workday'], wednesday10), new Date(2026, 10, 11, 18, 0).getTime());
  assert.equal(ruleSnoozeEnd(['weekend'], saturday), new Date(2026, 10, 16, 0, 0).getTime());
  assert.equal(ruleSnoozeEnd(['week', 'weekend'], saturday), null);
  assert.equal(deriveStatus({ rawStatus: 'waiting', snoozedByRule: true, now: NOW }), 'snoozed');
  assert.deepEqual(validatePatch({ snoozeRules: ['week', 'week'] }), { snoozeRules: ['week'] });
  assert.throws(() => validatePatch({ snoozeRules: ['always'] }));
});

test('a session that joins a topic moves to the end of that topic, and the topic keeps its place', () => {
  assert.deepEqual(moveIntoTopic(['new', 'a', 't1', 't2', 'b'], 'new', ['t1', 't2']), ['a', 't1', 't2', 'new', 'b']);
  assert.deepEqual(moveIntoTopic(['t1', 'a', 'new'], 'new', ['t1']), ['t1', 'new', 'a']);
  assert.deepEqual(moveIntoTopic(['a', 'new'], 'new', []), ['a', 'new']);
});

test('a headless claude -p run is not on the strip', () => {
  assert.equal(isShownSession({ pid: 1, sessionId: 'a', entrypoint: 'cli' }), true);
  assert.equal(isShownSession({ pid: 1, sessionId: 'a' }), true);
  assert.equal(isShownSession({ pid: 1, sessionId: 'a', entrypoint: 'sdk-cli' }), false);
  assert.equal(isShownSession(null), false);
});

test('a wip mark hides an idle session until its next turn starts', () => {
  assert.equal(deriveStatus({ rawStatus: 'idle', statusUpdatedAt: 500, lastSeenAt: 400, wip: true, now: NOW }), 'wip');
  assert.equal(deriveStatus({ rawStatus: 'waiting', wip: true, now: NOW }), 'needs-me');
  assert.equal(deriveStatus({ rawStatus: 'busy', wip: true, now: NOW }), 'working');
  assert.deepEqual(validatePatch({ wip: ' watching CI ' }), { wip: 'watching CI' });
  assert.throws(() => validatePatch({ wip: 5 }));

  // Set by Claude at the end of a turn: it survives that turn's end, and the next turn clears it.
  let saved = wipStart('watching CI', { status: 'busy', statusUpdatedAt: 100 }, 150);
  assert.equal(wipChange(saved, { status: 'busy', statusUpdatedAt: 100 }, 160), null);
  const ended = wipChange(saved, { status: 'idle', statusUpdatedAt: 200 }, 210);
  assert.deepEqual(ended, { wipEndAt: 200 });
  saved = { ...saved, ...ended };
  assert.equal(wipChange(saved, { status: 'idle', statusUpdatedAt: 200 }, 220), null);
  assert.equal(wipChange(saved, { status: 'busy', statusUpdatedAt: 300 }, 310).wip, null);
  // A wake-up turn that the polls missed still clears it.
  assert.equal(wipChange(saved, { status: 'idle', statusUpdatedAt: 400 }, 410).wip, null);

  // Set by the user while idle: the next turn clears it.
  const marked = wipStart('marked by you', { status: 'idle', statusUpdatedAt: 500 }, 600);
  assert.equal(wipChange(marked, { status: 'idle', statusUpdatedAt: 500 }, 700), null);
  assert.equal(wipChange(marked, { status: 'busy', statusUpdatedAt: 800 }, 810).wip, null);
  // And no mark outlives its cap.
  assert.equal(wipChange(marked, { status: 'idle', statusUpdatedAt: 500 }, 600 + WIP_MAX_MS + 1).wip, null);
  assert.equal(wipChange({}, { status: 'idle', statusUpdatedAt: 1 }, 2), null);
});

test('the blue dot counts what waits on a teammate', () => {
  assert.equal(waitingForTeam('Late: 0 · Waiting for us: 0 · Waiting for them: 1 · Waiting for team: 1'), 1);
  assert.equal(waitingForTeam('Acme — Late: 0 · Waiting for team: 2\nGlobex — Late: 1 · Waiting for team: 1'), 3);
  assert.equal(waitingForTeam('About: x\nWaiting for you:\n- a\nWaiting for team:\n- Robin: help article\n- Luc: pricing'), 2);
  assert.equal(waitingForTeam('Late: 1 · Waiting for us: 1'), 0);
  assert.equal(waitingForTeam(null), 0);
  // The team count is not a Late or Waiting for us count.
  assert.equal(waitingForUs('Late: 0 · Waiting for us: 0 · Waiting for team: 1'), 0);
});

test('inProgress counts what the notes say is handed to the session', () => {
  assert.equal(inProgress(null), 0);
  assert.equal(inProgress('Late: 0 · Waiting for us: 0 · Waiting for them: 1 · In progress: 2'), 2);
  assert.equal(inProgress('Acme — Late: 0 · In progress: 1\nGlobex — Late: 1 · In progress: 2'), 3);
  assert.equal(inProgress('About: x\nIn progress:\n- send the mail\n- convert transcripts\nOther:\n- not this'), 2);
  assert.equal(inProgress('Work in progress: 4 sessions'), 0);
});

test('deadlines: due, back by and promised by, each with its own text', () => {
  const now = new Date(2026, 10, 17, 12, 0).getTime();
  const notes = [
    'Waiting for you:',
    '- (late: promised by Thu 15 Oct 17:00) several email signatures per user',
    'Open, not late:',
    '- answer Rashied about the notetaker (due Wed 18 Nov 11:37)',
    '- Luc: send Bart the offer (asked Fri 13 Nov 12:30, back by Wed 25 Nov 12:30)',
    '- plan the meeting with Danny (due 20 Nov); offer our office',
    'Waiting for us, not late: Careermate (5, next due Wed 18 Nov 11:19), Techproof (2), Velmer (2, next due Wed 18 Nov 10:31)',
    '- a plan for 4 Jan (due 4 Jan)',
    'Waiting for us, not late: TFI Group (1, next due Fri 20 Nov 17:00)',
  ].join('\n');
  const found = deadlines(notes, now);
  assert.deepEqual(found.map((d) => d.text), [
    'several email signatures per user',
    'Velmer',
    'Careermate',
    'answer Rashied about the notetaker',
    'TFI Group',
    'plan the meeting with Danny; offer our office',
    'Luc: send Bart the offer',
    'a plan for 4 Jan',
  ]);
  assert.equal(found[0].at, new Date(2026, 9, 15, 17, 0).getTime());
  assert.equal(found.at(-1).at, new Date(2027, 0, 4, 23, 59).getTime());
  assert.equal(found[5].allDay, true);
  assert.deepEqual(deadlines(null, now), []);
  assert.equal(deadlines('- send Lisa the guide (until Fri 20 Nov 18:00)', now)[0].text, 'send Lisa the guide');
});

test('deadlines sent by a tool are checked and kept as numbers', () => {
  assert.deepEqual(validatePatch({ deadlines: [{ at: '2026-11-18T10:00:00Z', text: ' reply to Rob ' }] }).deadlines, [
    { at: Date.parse('2026-11-18T10:00:00Z'), allDay: false, text: 'reply to Rob' },
  ]);
  assert.equal(validatePatch({ deadlines: null }).deadlines, null);
  assert.throws(() => validatePatch({ deadlines: [{ at: 'soon', text: 'x' }] }));
  assert.throws(() => validatePatch({ deadlines: [{ at: 1, text: '' }] }));
  assert.equal(validatePatch({ deadline: 1_800_000_000_000 }).deadline, 1_800_000_000_000);
  assert.equal(validatePatch({ deadline: null }).deadline, null);
  assert.throws(() => validatePatch({ deadline: 'friday' }));
});

test('a restart keeps the known flags and leaves out the first prompt and the old resume', () => {
  assert.deepEqual(restartArgs('claude --dangerously-skip-permissions --resume 1234'), ['--dangerously-skip-permissions']);
  assert.deepEqual(restartArgs('/Users/me/.local/bin/claude --chrome Goal: fix the mail'), ['--chrome']);
  assert.deepEqual(restartArgs('claude --model opus --permission-mode=plan -c'), ['--model', 'opus', '--permission-mode=plan']);
  assert.deepEqual(restartArgs('node server.js'), []);
});

test('a restart sees a background shell of a session, and not its MCP servers', () => {
  const processes = new Map([
    [10, { pid: 10, ppid: 1, command: 'claude --dangerously-skip-permissions' }],
    [11, { pid: 11, ppid: 10, command: 'node /opt/mcp/server.js' }],
    [12, { pid: 12, ppid: 10, command: '/bin/zsh -c source snapshot.sh && gate.sh --wait' }],
    [20, { pid: 20, ppid: 1, command: 'claude' }],
    [21, { pid: 21, ppid: 20, command: 'npx some-mcp' }],
  ]);
  assert.deepEqual(shellChildren(10, processes), [12]);
  assert.deepEqual(shellChildren(20, processes), []);
});

test('a working Claude tab starts its title with a half circle, an idle one with ✳', () => {
  const output = ['true', '1\t1\tttys001\ttrue\ttrue\t◑ Roost', '2\t1\tttys002\tfalse\tfalse\t✳ MOZA', '3\t1\tttys003\tfalse\tfalse\tnpm run dev'].join('\n');
  assert.equal(workingTabCount(output), 1);
});

test('a restart lists the other busy tabs, and tells a screen viewer apart', () => {
  const processes = new Map([
    [1, { pid: 1, ppid: 0, tty: 'ttys001', command: 'login -pf me' }],
    [2, { pid: 2, ppid: 1, tty: 'ttys001', command: '-zsh' }],
    [3, { pid: 3, ppid: 2, tty: 'ttys001', command: 'claude --dangerously-skip-permissions' }],
    [4, { pid: 4, ppid: 0, tty: 'ttys002', command: 'login -pf me' }],
    [5, { pid: 5, ppid: 4, tty: 'ttys002', command: '-zsh' }],
    [6, { pid: 6, ppid: 5, tty: 'ttys002', command: 'npm run dev' }],
    [7, { pid: 7, ppid: 0, tty: 'ttys003', command: '/usr/bin/screen -r agent-1' }],
  ]);
  const tabs = ['ttys001', 'ttys002', 'ttys003'].map((tty) => ({ tty, title: 'Terminal' }));
  assert.deepEqual(otherTabs({ tabs, processes }, [{ tty: 'ttys001' }]), [
    { tty: 'ttys002', pids: [5, 6], command: 'npm run dev', viewer: false },
    { tty: 'ttys003', pids: [7], command: '/usr/bin/screen -r agent-1', viewer: true },
  ]);
});

test('a dark color turns pale in its own hue for light mode, and a gray stays gray', () => {
  assert.equal(lightColor('#3c1612'), '#f5c3be');
  assert.equal(lightColor('#0c2d12'), '#bef5c8');
  assert.equal(lightColor('#202020'), '#eeeeee');
});

test('a new session joins the topic of the longest folder rule that holds its folder', () => {
  const rules = [{ prefix: '/home/cody', topic: 'cody' }, { prefix: '/home/cody/work/private', topic: 'private' }];
  assert.equal(topicForFolder(rules, '/home/cody/work/hyre'), 'cody');
  assert.equal(topicForFolder(rules, '/home/cody'), 'cody');
  assert.equal(topicForFolder(rules, '/home/cody/work/private/x'), 'private');
  assert.equal(topicForFolder(rules, '/home/codyx'), null);
  assert.equal(topicForFolder(undefined, '/home/cody'), null);
});

test('screenWindow: the processes between Claude and its screen, such as a cca launcher; none outside a screen', () => {
  const processes = new Map([
    [1, { pid: 1, ppid: 0, command: '/sbin/launchd' }],
    [10, { pid: 10, ppid: 1, command: '/usr/bin/SCREEN -T screen-256color -dmS agent-2 /bin/zsh -lic exec /bin/bash agent-2.command' }],
    [11, { pid: 11, ppid: 10, command: 'login -pflq admin /bin/zsh -lic exec /bin/bash agent-2.command' }],
    [12, { pid: 12, ppid: 11, command: '/bin/bash agent-2.command' }],
    [13, { pid: 13, ppid: 12, command: 'claude --chrome do the work' }],
    [20, { pid: 20, ppid: 1, command: '-zsh' }],
    [21, { pid: 21, ppid: 20, command: 'claude' }],
  ]);
  assert.deepEqual(screenWindow(13, processes), [12, 11]);
  assert.deepEqual(screenWindow(21, processes), []);
});
