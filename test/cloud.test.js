import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { effectiveOrder, readWatchEntries, samePerson, serverName, waitingForPerson, watchEntries } from '../src/cloud.js';

test('a teammate\'s notes wait on you under "Waiting for <you>" and where they @mention you', () => {
  const notes = '## Waiting for Jan\n- review the PR\n- answer Marco\n## Waiting for Marco\n- deploy\n## Done\n- set up\nping @jan about prices';
  assert.equal(waitingForPerson(notes, 'Jan Wilmake'), 3);
  assert.equal(waitingForPerson(notes, 'Marco'), 1);
  assert.equal(waitingForPerson('Waiting for Jan: the copy', 'Jan'), 1);
  assert.equal(waitingForPerson('Waiting for Janet: x', 'Jan'), 0);
  assert.equal(waitingForPerson(null, 'Jan'), 0);
});

test('the strip follows the admin\'s layout until you drag, and keeps your own tiles after it', () => {
  assert.deepEqual(effectiveOrder(['mine', 'b', 'a'], ['a', 'b', 'c'], true), ['a', 'b', 'c', 'mine']);
  assert.deepEqual(effectiveOrder(['mine', 'b', 'a'], ['a', 'b', 'c'], false), ['mine', 'b', 'a', 'c']);
  assert.deepEqual(effectiveOrder(['x'], [], true), ['x']);
});

test('Watch shows messages and tool names, not tool output or commands', () => {
  const lines = [
    { type: 'user', message: { content: 'Fix the bug' }, timestamp: '2026-12-04T10:00:00Z' },
    { type: 'user', message: { content: '<command-name>/clear</command-name>' } },
    { type: 'user', isMeta: true, message: { content: 'meta' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'On it.' }, { type: 'tool_use', name: 'Bash', input: { command: 'secret' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'output' }] } },
  ].map((line) => JSON.stringify(line));
  assert.deepEqual(watchEntries([...lines, 'not json']).map(({ who, text }) => [who, text]), [
    ['user', 'Fix the bug'],
    ['claude', 'On it.'],
    ['tool', 'Bash'],
  ]);
});

test('Watch reads past huge request lines and stops at the last whole line', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'roost-watch-'));
  const path = join(dir, 'session.jsonl');
  const user = JSON.stringify({ type: 'user', message: { content: 'hello' } });
  const blob = JSON.stringify({ type: 'api-request-blob', data: 'x'.repeat(3_000_000) });
  const reply = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } });
  const text = `${user}\n${blob}\n${reply}\n{"type":"user","mess`;
  await writeFile(path, text);
  const size = Buffer.byteLength(text);
  const first = await readWatchEntries(path, 0, size);
  assert.deepEqual(first.entries.map(({ text: said }) => said), ['hello', 'hi']);
  assert.equal(first.end, size - '{"type":"user","mess'.length);
  assert.deepEqual((await readWatchEntries(path, first.end, size)).entries, []);
});

test('serverName: a server that takes the name of a person in the circle joins as their server', () => {
  const members = [{ name: 'Wijnand', bot: false }, { name: 'Tamas', bot: false }, { name: 'Cody', bot: true }];
  assert.equal(serverName('Tamas', members), "Tamas's server");
  assert.equal(serverName('tamas ', members), "tamas's server");
  assert.equal(serverName('Cody', members), 'Cody');
  assert.equal(serverName('Night shift', members), 'Night shift');
});

test('your other Mac under your name, and your server, are you; a teammate is not', () => {
  assert.equal(samePerson('Jan Wilmake', 'jan wilmake '), true);
  assert.equal(samePerson("Jan Wilmake's server", 'Jan Wilmake'), true);
  assert.equal(samePerson('Jan Wilmake', 'Jan Wilmake’s server'), true);
  assert.equal(samePerson('Cody', 'Jan Wilmake'), false);
  assert.equal(samePerson('Jan', 'Jan Wilmake'), false);
  assert.equal(samePerson('', ''), false);
});
