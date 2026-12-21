import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backFromPark, closedSessions, isSnoozed, parkCandidates, RESUME_RETRY_MS, resumeCandidates, sameOpenSessions } from '../src/park.js';

const NOW = Date.UTC(2026, 11, 3, 12);
const session = (id, status = 'idle', extra = {}) => ({ id, adapter: 'terminal', file: { sessionId: id, pid: 1, status }, parkable: true, ...extra });

test('park: only snoozed, idle sessions that their adapter can close', () => {
  const saved = { a: { snoozeUntil: NOW + 1 }, b: { snoozeUntil: NOW + 1 }, c: {}, d: { snoozeUntil: NOW + 1 } };
  const live = [session('a'), session('b', 'busy'), session('c'), session('d', 'idle', { parkable: false })];
  assert.deepEqual(parkCandidates(live, (id) => saved[id], NOW).map(({ file }) => file.sessionId), ['a']);
});

test('park: a woken session is not snoozed by its rule until the rule would have ended', () => {
  assert.equal(isSnoozed({ snoozeUntil: NOW - 1 }, NOW), false);
  assert.equal(isSnoozed({ snoozeRules: ['week'] }, NOW), true);
  assert.equal(isSnoozed({ snoozeRules: ['week'], awakeUntil: NOW + 1 }, NOW), false);
});

test('resume: parked sessions that are awake, not live and not just resumed', () => {
  const sessions = {
    awake: { parked: { cwd: '/x' } },
    snoozed: { parked: { cwd: '/x' }, snoozeUntil: NOW + 1 },
    live: { parked: { cwd: '/x' } },
    recent: { parked: { cwd: '/x', resumedAt: NOW - 1000 } },
    retry: { parked: { cwd: '/x', resumedAt: NOW - RESUME_RETRY_MS - 1 } },
    never: {},
  };
  assert.deepEqual(resumeCandidates(sessions, new Set(['live']), NOW), ['awake', 'retry']);
});

test('closed: a session that left a tab keeps its tile, unless Roost parked or quit it', () => {
  const before = new Map([['gone', { cwd: '/x' }], ['still', { cwd: '/x' }], ['parked', { cwd: '/x' }], ['quit', { cwd: '/x' }]]);
  const saved = { gone: {}, still: {}, parked: { parked: { cwd: '/x' } }, quit: {} };
  assert.deepEqual(closedSessions(before, new Set(['still']), (id) => saved[id], new Set(['quit'])), [{ id: 'gone', cwd: '/x' }]);
});

test('open sessions: a new status time is the same list, a new session or new work is not', () => {
  const before = new Map([['a', { cwd: '/x', args: null, rearm: false, since: 1 }]]);
  assert.equal(sameOpenSessions(before, new Map([['a', { cwd: '/x', args: null, rearm: false, since: 2 }]])), true);
  assert.equal(sameOpenSessions(before, new Map([['a', { cwd: '/x', args: null, rearm: true, since: 1 }]])), false);
  // A list saved before Roost knew accounts is saved again with them, so a session comes back on its own account.
  assert.equal(sameOpenSessions(before, new Map([['a', { cwd: '/x', account: 'team', args: null, rearm: false, since: 1 }]])), false);
  assert.equal(sameOpenSessions(before, new Map([...before, ['b', { cwd: '/x', args: null, rearm: false, since: 1 }]])), false);
});

test('open sessions: a session saved as open that is gone when Roost starts again keeps its tile', () => {
  const saved = JSON.parse(JSON.stringify({ open: Object.fromEntries([['gone', { cwd: '/x' }], ['back', { cwd: '/y' }]]) }));
  const before = new Map(Object.entries(saved.open));
  assert.deepEqual(closedSessions(before, new Set(['back']), () => ({}), new Set()), [{ id: 'gone', cwd: '/x' }]);
});

test('back from park: a poll that listed the session just before Roost stopped it keeps the parked record', () => {
  // Roost parked it from process 41: a listing that still shows 41 is from before the stop.
  assert.equal(backFromPark({ cwd: '/x', pid: 41 }, { pid: 41 }), false);
  // A resume, or the user's own `claude --resume`, runs in another process.
  assert.equal(backFromPark({ cwd: '/x', pid: 41 }, { pid: 42 }), true);
  // A record of a session that closed by itself, or from before Roost saved the pid, ends as before.
  assert.equal(backFromPark({ cwd: '/x' }, { pid: 42 }), true);
  assert.equal(backFromPark({ cwd: '/x', closed: true }, { pid: null }), true);
});
