import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closedSessions, isSnoozed, parkCandidates, RESUME_RETRY_MS, resumeCandidates } from '../src/park.js';

const NOW = Date.UTC(2026, 11, 3, 12);
const tab = { windowId: 1, index: 1, tty: 'ttys001' };
const session = (id, status = 'idle', extra = {}) => ({ file: { sessionId: id, pid: 1, status }, tab, screenName: null, jobId: null, ...extra });

test('park: only snoozed, idle sessions in a tab of their own', () => {
  const saved = { a: { snoozeUntil: NOW + 1 }, b: { snoozeUntil: NOW + 1 }, c: {}, d: { snoozeUntil: NOW + 1 }, e: { snoozeUntil: NOW + 1 } };
  const live = [session('a'), session('b', 'busy'), session('c'), session('d', 'idle', { screenName: 'agent-1', tab: null }), session('e', 'idle', { jobId: 'job' })];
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
