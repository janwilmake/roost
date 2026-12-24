// Circles and accounts together: a session that moved to another account has its conversation in that account's folder,
// and that is the copy teammates watch and take over.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { transcriptPath, unpackSnapshot } from '../src/handoff.js';
import { newKey, openBytes, unseal } from '../src/seal.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ID = '3a5a690b-094c-4741-b433-50b658a53d82';
const line = (text) => `${JSON.stringify({ type: 'user', message: { content: text }, timestamp: '2026-12-24T10:00:00Z' })}\n`;

test('a session that moved to another account: Watch and Take Over get the conversation as it went on there', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'roost-circle-accounts-')));
  const git = (...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8', stdio: 'pipe' });
  const cwd = join(home, 'work');
  git('init', '-q', '-b', 'main', cwd);
  git('-C', cwd, 'commit', '-q', '--allow-empty', '-m', 'first');
  git('-C', cwd, 'remote', 'add', 'origin', 'https://github.com/example/work.git');

  // The old copy stays in the default login; the session went on in `other`.
  const [old, now] = [join(home, '.claude'), join(home, '.claude-other')];
  for (const [dir, text] of [[old, line('before the move')], [now, line('before the move') + line('after the move')]]) {
    const path = transcriptPath(join(dir, 'projects'), cwd, ID);
    mkdirSync(join(path, '..'), { recursive: true });
    mkdirSync(join(dir, 'sessions'));
    writeFileSync(path, text);
  }
  const roost = join(home, '.roost');
  mkdirSync(roost);
  const key = newKey();
  writeFileSync(join(roost, 'state.json'), JSON.stringify({ order: [ID], sessions: { [ID]: { title: 'Moved', share: ['c1'], parked: { cwd, account: 'other', since: Date.now(), args: '' } } }, topics: [] }));

  const sent = {};
  const roostmac = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (req.url.includes('/transcripts/')) sent.watch ??= JSON.parse(body.toString());
    if (req.url.includes('/snapshots/')) sent.snapshot ??= body;
    const members = [{ id: 'u1', name: 'Host', permission: 'takeover' }, { id: 'u2', name: 'Mate', permission: 'takeover' }];
    const circle = { id: 'c1', name: 'Team', role: 'member', permission: 'takeover', members, handoffs: [], snapshots: [], items: [], cursor: 0 };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url.startsWith('/api/cloud/sync') ? { circles: [circle], suggestions: [], user: { id: 'u1', name: 'Host' } } : {}));
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => roostmac.once('listening', resolve));
  const cloudUrl = `http://127.0.0.1:${roostmac.address().port}`;
  writeFileSync(join(roost, 'cloud.json'), JSON.stringify({ server: cloudUrl, user: { id: 'u1', name: 'Host' }, token: 't', circles: { c1: { key } } }));

  const env = { PATH: process.env.PATH, HOME: home, ROOST_HOME: roost, ROOST_PORT: String(20000 + Math.floor(Math.random() * 20000)), ROOST_HEADLESS: '1', ROOST_CLOUD: cloudUrl };
  const server = spawn(process.execPath, [join(ROOT, 'src/server.js')], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = '';
  server.stderr.on('data', (chunk) => (errors += chunk));
  try {
    for (const end = Date.now() + 20_000; !(sent.watch && sent.snapshot) && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(sent.watch && sent.snapshot, `nothing was sent: ${errors}`);
    const watched = (await Promise.all(sent.watch.chunks.map((chunk) => unseal(key, chunk)))).flat();
    assert.deepEqual(watched.map(({ text }) => text), ['before the move', 'after the move']);
    assert.match(unpackSnapshot(await openBytes(key, sent.snapshot)).transcript, /after the move/);
  } finally {
    server.kill();
    roostmac.close();
  }
});
