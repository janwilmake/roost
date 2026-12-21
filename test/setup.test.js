import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readlink, writeFile, mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup } from '../src/setup.js';

test('setup adds the skill, the hook on its three events and the command once, and keeps other settings', async () => {
  const home = await mkdtemp(join(tmpdir(), 'roost-setup-'));
  await mkdir(join(home, '.claude'));
  await writeFile(join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'other.sh' }] }] } }));
  await setup('/Applications/Roost.app/Contents/Resources/server', '/node', home);
  await setup('/Applications/Roost.app/Contents/Resources/server', '/node', home);

  const settings = JSON.parse(await readFile(join(home, '.claude', 'settings.json'), 'utf8'));
  assert.equal(settings.model, 'opus');
  assert.equal(settings.hooks.UserPromptSubmit.length, 1);
  assert.equal(settings.hooks.Stop.length, 2);
  assert.equal(settings.hooks.StopFailure.length, 1);
  assert.match(settings.hooks.Stop[1].hooks[0].command, /Resources\/server\/bin\/picture-hook\.sh"$/);
  assert.ok(await stat(join(home, '.claude', 'settings.json.before-roost')));
  assert.equal(await readlink(join(home, '.claude', 'skills', 'roost')), '/Applications/Roost.app/Contents/Resources/server/skills/roost');
  assert.match(await readFile(join(home, '.local', 'bin', 'roost'), 'utf8'), /exec "\/node" ".*\/bin\/roost\.js" "\$@"/);
});

test('setup keeps a hook from a clone', async () => {
  const home = await mkdtemp(join(tmpdir(), 'roost-setup-'));
  await mkdir(join(home, '.claude'));
  const clone = { hooks: [{ type: 'command', command: '/Users/me/roost/bin/picture-hook.sh' }] };
  await writeFile(join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { UserPromptSubmit: [clone], Stop: [clone] } }));
  // A clone from before StopFailure gets only that event, then keeps it.
  await setup('/x', '/node', home);
  const settings = JSON.parse(await readFile(join(home, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual([settings.hooks.UserPromptSubmit.length, settings.hooks.Stop.length, settings.hooks.StopFailure.length], [1, 1, 1]);
  assert.ok((await setup('/x', '/node', home)).includes('Kept the picture hook.'));
});

test('a run that adds StopFailure to an older install keeps the settings from before Roost', async () => {
  const home = await mkdtemp(join(tmpdir(), 'roost-setup-'));
  await mkdir(join(home, '.claude'));
  const original = JSON.stringify({ model: 'opus' });
  await writeFile(join(home, '.claude', 'settings.json'), original);
  await writeFile(join(home, '.claude', 'settings.json.before-roost'), original);
  const hook = { hooks: [{ type: 'command', command: '"/x/bin/picture-hook.sh"', timeout: 5 }] };
  await writeFile(join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus', hooks: { UserPromptSubmit: [hook], Stop: [hook] } }));
  await setup('/x', '/node', home);
  assert.equal(JSON.parse(await readFile(join(home, '.claude', 'settings.json'), 'utf8')).hooks.StopFailure.length, 1);
  assert.equal(await readFile(join(home, '.claude', 'settings.json.before-roost'), 'utf8'), original);
});
