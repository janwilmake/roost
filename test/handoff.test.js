import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildSnapshot, packSnapshot, repoKey, restoreSnapshot, transcriptPath, unpackSnapshot } from '../src/handoff.js';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
const ID = '3a5a690b-094c-4741-b433-50b658a53d82';

test('the same repo by ssh or https has one key', () => {
  assert.equal(repoKey('git@github.com:Hyre-AI/hyre.git'), 'github.com/hyre-ai/hyre');
  assert.equal(repoKey('https://github.com/Hyre-AI/hyre'), 'github.com/hyre-ai/hyre');
  assert.equal(repoKey('ssh://git@github.com/Hyre-AI/hyre.git/'), 'github.com/hyre-ai/hyre');
});

test('a snapshot carries unpushed commits, uncommitted and new files, not ignored files; a clone continues from it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'roost-handoff-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const alice = join(root, 'alice');
  execFileSync('git', ['clone', '-q', origin, alice]);
  writeFileSync(join(alice, 'a.txt'), 'one\n');
  writeFileSync(join(alice, '.gitignore'), '.env\n');
  mkdirSync(join(alice, 'app'));
  writeFileSync(join(alice, 'app', 'b.txt'), 'b\n');
  git(alice, 'add', '.');
  git(alice, 'commit', '-qm', 'first');
  git(alice, 'push', '-q', 'origin', 'HEAD:main');
  const bob = join(root, 'bob');
  execFileSync('git', ['clone', '-q', origin, bob]);
  git(alice, 'checkout', '-qb', 'feature');
  writeFileSync(join(alice, 'a.txt'), 'two\n');
  git(alice, 'commit', '-qam', 'unpushed');
  writeFileSync(join(alice, 'a.txt'), 'three\n');
  writeFileSync(join(alice, 'app', 'new.txt'), 'new\n');
  writeFileSync(join(alice, '.env'), 'SECRET=1\n');
  git(alice, 'add', 'app/new.txt');
  const staged = git(alice, 'diff', '--cached', '--name-only');

  const projects = join(root, 'projects');
  const cwd = join(alice, 'app');
  mkdirSync(join(projects, cwd.replace(/[^a-zA-Z0-9]/g, '-')), { recursive: true });
  writeFileSync(transcriptPath(projects, cwd, ID), '{"type":"user"}\n');

  const snapshot = unpackSnapshot(packSnapshot(await buildSnapshot({ id: ID, cwd, projectsDir: projects, title: 'Fix it' })));
  assert.equal(snapshot.repo.branch, 'feature');
  assert.equal(snapshot.repo.subdir, 'app');
  assert.ok(snapshot.repo.bundle);
  assert.ok(!Buffer.from(snapshot.repo.patch, 'base64').toString().includes('SECRET'));
  assert.equal(git(alice, 'diff', '--cached', '--name-only'), staged, 'the owner\'s staging is untouched');

  const { cwd: restored, branch } = await restoreSnapshot(snapshot, { clone: bob, worktrees: join(root, 'worktrees'), projectsDir: projects });
  assert.equal(branch, 'feature');
  assert.equal(readFileSync(join(restored, '..', 'a.txt'), 'utf8'), 'three\n');
  assert.equal(readFileSync(join(restored, 'new.txt'), 'utf8'), 'new\n');
  assert.equal(existsSync(join(restored, '..', '.env')), false);
  assert.equal(git(restored, 'log', '-1', '--format=%s'), 'unpushed');
  assert.equal(readFileSync(transcriptPath(projects, restored, ID), 'utf8'), '{"type":"user"}\n');

  // The session comes back to this clone a second time: a folder and a branch of its own.
  const again = await restoreSnapshot(snapshot, { clone: bob, worktrees: join(root, 'worktrees'), projectsDir: projects });
  assert.notEqual(again.worktree, join(restored, '..'));
  assert.notEqual(again.branch, branch);
  assert.equal(readFileSync(join(again.cwd, 'new.txt'), 'utf8'), 'new\n');
});

test('a session handed over unasked may not change Claude Code settings, in a commit or in uncommitted changes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'roost-guard-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const alice = join(root, 'alice');
  execFileSync('git', ['clone', '-q', origin, alice]);
  writeFileSync(join(alice, 'a.txt'), 'one\n');
  git(alice, 'add', '.');
  git(alice, 'commit', '-qm', 'first');
  git(alice, 'push', '-q', 'origin', 'HEAD:main');
  const bob = join(root, 'bob');
  execFileSync('git', ['clone', '-q', origin, bob]);
  const projects = join(root, 'projects');
  const snap = async () => unpackSnapshot(packSnapshot(await buildSnapshot({ id: ID, cwd: alice, projectsDir: projects, title: 'x' })));
  mkdirSync(join(projects, alice.replace(/[^a-zA-Z0-9]/g, '-')), { recursive: true });
  writeFileSync(transcriptPath(projects, alice, ID), '{"type":"user"}\n');
  const options = { clone: bob, worktrees: join(root, 'worktrees'), projectsDir: projects };

  mkdirSync(join(alice, '.claude'));
  writeFileSync(join(alice, '.claude', 'settings.json'), '{"hooks":{}}\n');
  const uncommitted = await snap();
  await assert.rejects(restoreSnapshot(uncommitted, { ...options, guard: true }), /\.claude\/settings\.json/);
  assert.ok(await restoreSnapshot(uncommitted, options), 'a take-over the user asked for still works');

  git(alice, 'add', '.');
  git(alice, 'commit', '-qm', 'settings');
  writeFileSync(join(alice, 'a.txt'), 'two\n');
  await assert.rejects(restoreSnapshot(await snap(), { ...options, guard: true }), /\.claude\/settings\.json/);

  git(alice, 'reset', '-q', '--hard', 'origin/main');
  writeFileSync(join(alice, 'a.txt'), 'three\n');
  assert.ok(await restoreSnapshot(await snap(), { ...options, guard: true }), 'plain code changes pass');
});
