#!/usr/bin/env node
// Roost without a strip, for a server such as the one that runs Cody: it shares the server's Claude sessions with your
// circles, and takes over the sessions a teammate hands to it. The sessions run in detached `screen`s.
//
//   roost-host join <invite link> [--name Cody] [--no-auto-accept] [--mine]
//                                                                     sign in as a bot account and join a circle; a name that a
//                                                                     person in the circle has becomes "<name>'s server";
//                                                                     --mine: the one who sent the invite owns this server
//   roost-host mine <member name or id>                                that member is this server's owner: their Mac and this
//                                                                     server open each other's Remote Control sessions
//   roost-host unmine <member name or id>                              undoes it
//   roost-host name <name>                                             this host's name in the circles
//   roost-host share <folder> <circle name or id> [...]                new sessions under the folder share with the circles
//   roost-host topic <folder> <topic> [circle ...]                    sessions under the folder go into the topic, shared with the circles
//   roost-host photo <image file or emoji>                             this host's picture in the circles (a PNG, JPEG or WebP under 60 KB)
//   roost-host repo <folder>                                           a clone that sessions handed to this host restore into
//   roost-host status                                                  the account, the circles and the rules
//   roost-host run                                                     the server; run it under systemd (see `roost-host unit`)
//   roost-host unit                                                    prints a systemd user unit for `run`
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.ROOST_HEADLESS = '1';
const HOME = process.env.ROOST_HOME ?? join(homedir(), '.roost');
const [command, ...args] = process.argv.slice(2);

function flag(name) {
  const index = args.indexOf(name);
  if (index < 0) return null;
  const [, value] = args.splice(index, 2);
  return value ?? '';
}

const SERVER = `http://127.0.0.1:${process.env.ROOST_PORT ?? 4777}`;

/**
 * The account and settings: through the running `roost-host run` when it is up, so its own copy of cloud.json stays
 * the only one and the change applies at once; else straight in the files.
 */
async function connect() {
  const up = await fetch(`${SERVER}/api/health`, { signal: AbortSignal.timeout(2000) }).then((response) => response.ok).catch(() => false);
  if (up) {
    const call = async (path, body) => {
      const response = await fetch(`${SERVER}${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? `The Roost server answered ${response.status}.`);
      return result;
    };
    return {
      status: () => call('/api/cloud'),
      signUp: (name, { bot }) => call('/api/cloud/signup', { name, bot }),
      previewInvite: (link) => call('/api/cloud/invite-preview', { link }),
      setName: (name) => call('/api/cloud/name', { name }),
      join: async (link, { mine = false } = {}) => (await call('/api/cloud/join', { link, mine })).circle,
      setSettings: (patch) => call('/api/cloud/settings', patch),
      setFolderRule: (prefix, circles) => call('/api/cloud/folder-rule', { prefix, circles }),
      setPhoto: (photo) => call('/api/cloud/photo', { photo }),
      setFolderTopic: (prefix, name, share) => call('/api/folder-topic', { prefix, name, ...(share.length ? { share } : {}) }),
    };
  }
  const { openStore } = await import('../src/store.js');
  const { createCloud } = await import('../src/cloud.js');
  const store = await openStore(HOME);
  const actions = { liveSessions: async () => ({ live: [] }), historyFolders: async () => [] };
  const cloud = await createCloud({ home: HOME, store, actions });
  return { ...cloud, status: async () => cloud.status() };
}

async function main() {
  if (command === 'run') return import('../src/server.js');
  if (command === 'unit') {
    const script = resolve(fileURLToPath(import.meta.url));
    return console.log(`# ~/.config/systemd/user/roost-host.service, then: systemctl --user daemon-reload && systemctl --user enable --now roost-host && loginctl enable-linger $USER
[Unit]
Description=Roost host: shares this server's Claude sessions with your circles
After=network-online.target

[Service]
ExecStart=${process.execPath} ${script} run
Environment=PATH=${dirname(process.execPath)}:${join(homedir(), '.local', 'bin')}:/usr/local/bin:/usr/bin:/bin
Restart=always
RestartSec=5

[Install]
WantedBy=default.target`);
  }
  const cloud = await connect();
  if (command === 'join') {
    const name = flag('--name') ?? 'Host';
    const noAccept = args.includes('--no-auto-accept');
    const mine = args.includes('--mine');
    const link = args.find((arg) => !arg.startsWith('--'));
    if (!link) return fail('Usage: roost-host join <invite link> [--name Cody] [--mine]');
    if (!(await cloud.status()).signedIn) {
      const { serverName } = await import('../src/cloud.js');
      await cloud.signUp(serverName(name, (await cloud.previewInvite(link)).members), { bot: true });
    }
    const circle = await cloud.join(link, { mine });
    const status = await cloud.setSettings({ autoAccept: !noAccept });
    const from = status.acceptFrom.map((member) => member.name).join(', ');
    const owner = mine ? ` ${status.mine.map((member) => member.name).join(', ') || 'Nobody'} owns this server.` : '';
    return console.log(`Joined ${circle.name} as ${status.user.name}.${owner}${noAccept ? '' : ` Sessions that ${from || 'a trusted member'} hands to this host start here at once; add others with roost-host trust <name>.`}`);
  }
  if (command === 'share') {
    const [folder, ...names] = args;
    if (!folder || !names.length) return fail('Usage: roost-host share <folder> <circle name or id> [...]');
    const { known } = await cloud.status();
    const ids = names.map((name) => known.find((circle) => circle.id === name || circle.name.toLowerCase() === name.toLowerCase())?.id);
    if (ids.includes(undefined)) return fail(`Unknown circle. Known: ${known.map((circle) => circle.name).join(', ') || 'none'}`);
    await cloud.setFolderRule(resolve(folder), ids);
    return console.log(`New sessions under ${resolve(folder)} share with ${names.join(', ')}.`);
  }
  if (command === 'topic') {
    const [folder, name, ...names] = args;
    if (!folder || !name) return fail('Usage: roost-host topic <folder> <topic name> [circle name or id ...]');
    const { known } = await cloud.status();
    const ids = names.map((circle) => known.find((candidate) => candidate.id === circle || candidate.name.toLowerCase() === circle.toLowerCase())?.id);
    if (ids.includes(undefined)) return fail(`Unknown circle. Known: ${known.map((circle) => circle.name).join(', ') || 'none'}`);
    if (!cloud.setFolderTopic) return fail('Start the server first: roost-host run, or systemctl --user start roost-host.');
    await cloud.setFolderTopic(resolve(folder), name, ids);
    return console.log(`Sessions under ${resolve(folder)} go into the topic ${name}${names.length ? `, shared with ${names.join(', ')}` : ''}.`);
  }
  if (command === 'name') {
    const name = args.join(' ').trim();
    if (!name) return fail('Usage: roost-host name <name>');
    const status = await cloud.setName(name);
    return console.log(`This host is now called ${status.user.name} in the circles.`);
  }
  if (command === 'photo') {
    const [value] = args;
    if (!value) return fail('Usage: roost-host photo <image file or emoji>');
    const type = { png: 'png', jpg: 'jpeg', jpeg: 'jpeg', webp: 'webp' }[value.split('.').pop().toLowerCase()];
    const { readFile } = await import('node:fs/promises');
    const photo = type ? `data:image/${type};base64,${(await readFile(resolve(value))).toString('base64')}` : value;
    await cloud.setPhoto(photo);
    return console.log(type ? `${resolve(value)} is now this host's picture.` : `${value} is now this host's picture.`);
  }
  if (command === 'repo') {
    if (!args[0]) return fail('Usage: roost-host repo <folder of a git clone>');
    await cloud.setSettings({ repo: { path: resolve(args[0]) } });
    return console.log(`Sessions of ${resolve(args[0])} handed to this host restore into worktrees of that clone. Open claude there once so it trusts the repo.`);
  }
  if (command === 'trust' || command === 'untrust') {
    const name = args.join(' ');
    if (!name) return fail(`Usage: roost-host ${command} <member name or id>`);
    const { members, acceptFrom } = await cloud.status();
    const found = members.filter((member) => member.id === name || member.name.toLowerCase() === name.toLowerCase());
    if (found.length !== 1) return fail(found.length ? `More than one member is called ${name}; use the id: ${found.map((member) => member.id).join(', ')}` : `No member ${name}. Members: ${members.map((member) => member.name).join(', ')}`);
    const ids = acceptFrom.map((member) => member.id).filter((id) => id !== found[0].id);
    await cloud.setSettings({ acceptFrom: command === 'trust' ? [...ids, found[0].id] : ids });
    return console.log(command === 'trust' ? `Sessions that ${found[0].name} hands to this host now start here at once.` : `Sessions from ${found[0].name} now wait until someone takes them over here.`);
  }
  if (command === 'mine' || command === 'unmine') {
    const name = args.join(' ');
    if (!name) return fail(`Usage: roost-host ${command} <member name or id>`);
    const { members, mine } = await cloud.status();
    const found = members.filter((member) => member.id === name || member.name.toLowerCase() === name.toLowerCase());
    if (found.length !== 1) return fail(found.length ? `More than one member is called ${name}; use the id: ${found.map((member) => member.id).join(', ')}` : `No member ${name}. Members: ${members.map((member) => member.name).join(', ')}`);
    const ids = mine.map((member) => member.id).filter((id) => id !== found[0].id);
    await cloud.setSettings({ mine: command === 'mine' ? [...ids, found[0].id] : ids });
    return console.log(command === 'mine' ? `${found[0].name} owns this server: their Mac opens its sessions in the browser while Remote Control is on. Mark this server on that Mac too: right-click its tile, This Is Me on Another Machine.` : `${found[0].name} no longer owns this server.`);
  }
  if (command === 'status') {
    const status = await cloud.status();
    console.log(status.signedIn ? `Signed in to ${status.server} as ${status.user.name}${status.user.bot ? ' (bot)' : ''}.` : 'Not signed in. Run: roost-host join <invite link> --name <name>');
    for (const circle of status.known) console.log(`  circle ${circle.name} (${circle.id})`);
    for (const [key, path] of Object.entries(status.repos ?? {})) console.log(`  repo ${key} -> ${path}`);
    for (const rule of status.rules) console.log(`  ${rule.prefix} -> ${rule.circles.map((id) => status.known.find((circle) => circle.id === id)?.name ?? id).join(', ')}`);
    console.log(`  owner: ${status.mine.map((member) => member.name).join(', ') || 'nobody (roost-host mine <name>)'}`);
    console.log(`  take sessions handed to it: ${status.autoAccept ? `yes, from ${status.acceptFrom.map((member) => member.name).join(', ') || 'nobody yet (roost-host trust <name>)'}` : 'no'}`);
    return;
  }
  fail('Usage: roost-host join|name|trust|untrust|mine|unmine|share|topic|photo|repo|status|run|unit');
}

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

main().catch((error) => fail(error.message));
