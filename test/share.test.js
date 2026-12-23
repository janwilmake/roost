// Sharing the default login's setup with the other logins, in a temporary home with a fake `claude` that notes its calls.
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { mergeSettings, shareMemory, shareSetup } from '../src/share.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'roost-share-')));
const base = join(root, '.claude');
const write = (path, text) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, typeof text === 'string' ? text : JSON.stringify(text));
};
const read = (path) => readFileSync(path, 'utf8');
const oldPath = process.env.PATH;
write(join(root, 'bin', 'claude'), `#!/bin/bash\necho "$CLAUDE_CONFIG_DIR|$*" >> '${join(root, 'calls')}'\n`);
const { chmodSync } = await import('node:fs');
chmodSync(join(root, 'bin', 'claude'), 0o755);
process.env.PATH = `${join(root, 'bin')}:${oldPath}`;
process.env.ROOST_PROFILES_DIR = root;
after(() => {
  process.env.PATH = oldPath;
  rmSync(root, { recursive: true, force: true });
});

const profileOf = (name, dpa) => ({ name, dpa, dir: join(root, `.claude-${name}`), sessions: join(root, `.claude-${name}`, 'sessions') });
const personal = { name: 'personal', dpa: false, dir: null, sessions: join(base, 'sessions') };
const [plain, teamA, teamB] = [profileOf('plain', false), profileOf('team-a', true), profileOf('team-b', true)];

test('sharing gives every login the setup, keeps what is its own, and a second run changes nothing', async () => {
  write(join(base, 'skills', 'one', 'SKILL.md'), 'one');
  write(join(base, 'skills', 'synced', 'x'), 'of one login');
  write(join(base, 'CLAUDE.md'), 'rules');
  write(join(base, 'settings.json'), { theme: 'auto', env: { KEY: 'x' }, apiKeyHelper: 'x', forceLoginOrgUUID: 'mine', statusLine: { command: 'mine' }, hooks: { Stop: [{ hooks: [{ command: '/a.sh' }, { command: '/b.sh' }] }], PreToolUse: [{ hooks: [{ command: '/h/.hyre-dpa/bin/guard.sh' }] }] } });
  write(join(root, '.claude.json'), { mcpServers: { linear: { type: 'http', url: 'https://l' }, keyed: { type: 'http', url: 'https://k', headers: { Authorization: 'secret' } } } });
  write(join(base, 'projects', '-w', 'memory', 'MEMORY.md'), 'known');
  for (const profile of [plain, teamA, teamB]) write(join(profile.dir, 'settings.json'), { forceLoginOrgUUID: profile.name, statusLine: { command: 'own' }, hooks: { Stop: [{ hooks: [{ command: "'/a.sh'" }] }] } });
  write(join(teamA.dir, 'CLAUDE.md'), 'own rules');

  const done = await shareSetup([personal, plain, teamA, teamB]);
  assert.ok(done.every(({ failed }) => !failed), JSON.stringify(done));
  assert.match(done[0].text, /not the MCP servers keyed/);
  assert.equal(read(join(plain.dir, 'skills', 'one', 'SKILL.md')), 'one');
  assert.ok(!existsSync(join(plain.dir, 'skills', 'synced')));
  assert.equal(read(join(teamA.dir, 'CLAUDE.md')), `@${join(base, 'CLAUDE.md')}\n\nown rules`);
  const settings = JSON.parse(read(join(teamA.dir, 'settings.json')));
  assert.deepEqual(settings, { forceLoginOrgUUID: 'team-a', statusLine: { command: 'own' }, theme: 'auto', hooks: { Stop: [{ hooks: [{ command: "'/a.sh'" }] }, { hooks: [{ command: '/b.sh' }] }] } });
  const calls = read(join(root, 'calls'));
  assert.ok(calls.includes(`${plain.dir}|mcp add-json --scope user linear {"type":"http","url":"https://l"}`));
  assert.ok(!calls.includes('secret'));

  const before = read(join(teamA.dir, 'settings.json'));
  await shareSetup([personal, plain, teamA, teamB]);
  assert.equal(read(join(teamA.dir, 'settings.json')), before);
  assert.equal(read(join(teamA.dir, 'CLAUDE.md')).match(/@/g).length, 1);
});

test('memory: logins with a DPA share one, and nothing of it reaches a login without a DPA', () => {
  const file = (dir, name) => join(dir, 'projects', '-w', 'memory', name);
  for (const { dir } of [plain, teamA, teamB]) assert.equal(read(file(dir, 'MEMORY.md')), 'known');
  writeFileSync(file(teamA.dir, 'customer.md'), 'private');
  assert.equal(read(file(teamB.dir, 'customer.md')), 'private');
  assert.ok(!existsSync(file(plain.dir, 'customer.md')));
  assert.ok(!existsSync(file(base, 'customer.md')));
  writeFileSync(file(plain.dir, 'note.md'), 'shared');
  assert.equal(read(file(base, 'note.md')), 'shared');
});

test('memory: a default login with a DPA gives none to a login without; a memory of its own stays', async () => {
  assert.equal(await shareMemory({ ...personal, dpa: true }, profileOf('other', false), '-w'), false);
  assert.ok(!existsSync(join(root, '.claude-other', 'projects', '-w', 'memory')));
  const own = profileOf('own', false);
  write(join(own.dir, 'projects', '-w', 'memory', 'mine.md'), 'mine');
  assert.equal(await shareMemory(personal, own, '-w'), false);
  assert.ok(lstatSync(join(own.dir, 'projects', '-w', 'memory')).isDirectory());
  assert.equal(await shareMemory(personal, own, '../x'), false);
});

test('permissions add up, so a login keeps its own rules', () => {
  assert.deepEqual(mergeSettings({ permissions: { deny: ['A'] } }, { permissions: { deny: ['A', 'B'], defaultMode: 'plan' } }), { permissions: { deny: ['A', 'B'], defaultMode: 'plan' } });
});
