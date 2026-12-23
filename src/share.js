// The setup of the default login (~/.claude) for every other login: its skills, CLAUDE.md, settings, hooks, MCP servers,
// plugins and project memory, so a session that moves with Continue On keeps them. Logins stay apart: nothing here reads
// or writes a login, a token or the Keychain, so an MCP server that asks for a sign-in asks once per login.
//
// Memory has a border: logins with a DPA share one memory, and the others use the default login's. What a session under
// a DPA writes down never reaches a login without one. The DPA memory starts as a copy of the default login's.
import { execFile } from 'node:child_process';
import { copyFile, cp, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rmdir, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { eachProfile, readClaudeJson, readSettings, writeSettings } from './accounts.js';
import { configDirOf } from './continue-on.js';

const run = promisify(execFile);
const CLAUDE_ON = fileURLToPath(new URL('../bin/claude-on.sh', import.meta.url));
const FOLDER = /^[a-zA-Z0-9-]+$/;
// What belongs to one login: how it signs in, its variables, and the status line that names it.
const OWN_SETTING = /^(?:env|statusLine|forceLogin.*|.*(?:Helper|Auth|Credential|apiKey).*)$/i;
// A data guard that only a person may install, with its own installer, once per profile.
const NOT_SHARED_HOOK = /\/\.?hyre-dpa\/bin\//;

const kindOf = (path) => lstat(path).then((info) => (info.isSymbolicLink() ? 'link' : info.isDirectory() ? 'folder' : 'file'), () => null);
const commandOf = (hook) => (hook?.command ?? JSON.stringify(hook)).replace(/['"]/g, '');

/** Links each skill into the profile. Not the whole folder: claude.ai syncs a login's own skills into it. */
async function shareSkills(from, dir) {
  const skills = join(from, 'skills');
  const names = (await readdir(skills).catch(() => [])).filter((name) => !name.startsWith('.') && name !== 'synced');
  await mkdir(join(dir, 'skills'), { recursive: true, mode: 0o700 });
  let added = 0;
  for (const name of names) {
    if ((await kindOf(join(dir, 'skills', name))) !== null) continue;
    await symlink(await realpath(join(skills, name)).catch(() => join(skills, name)), join(dir, 'skills', name));
    added += 1;
  }
  return added && `${added} skills`;
}

async function shareInstructions(from, dir) {
  const [source, file] = [join(from, 'CLAUDE.md'), join(dir, 'CLAUDE.md')];
  if ((await kindOf(source)) === null || (await kindOf(file)) === 'link') return null;
  const text = await readFile(file, 'utf8').catch(() => '');
  if (text.includes(`@${source}`)) return null;
  await writeFile(file, `@${source}\n${text && `\n${text}`}`, { mode: 0o600 });
  return 'CLAUDE.md';
}

/** The settings of the default login over the profile's own; hooks and permissions are added to what the profile has. */
export function mergeSettings(own, shared) {
  const merged = structuredClone(own);
  for (const [key, value] of Object.entries(shared)) {
    if (OWN_SETTING.test(key)) continue;
    if (key === 'hooks') {
      for (const [event, groups] of Object.entries(value)) {
        const have = new Set((merged.hooks?.[event] ?? []).flatMap((group) => group.hooks ?? []).map(commandOf));
        for (const group of groups) {
          const hooks = (group.hooks ?? []).filter((hook) => !NOT_SHARED_HOOK.test(hook?.command ?? '') && !have.has(commandOf(hook)));
          if (hooks.length) ((merged.hooks ??= {})[event] ??= []).push({ ...group, hooks });
        }
      }
    } else if (key === 'permissions') {
      const mine = (merged.permissions ??= {});
      for (const [name, rules] of Object.entries(value)) mine[name] = Array.isArray(rules) ? [...new Set([...(mine[name] ?? []), ...rules])] : (mine[name] ?? rules);
    } else merged[key] = structuredClone(value);
  }
  return merged;
}

async function shareSettings(from, dir) {
  const shared = (await readSettings(from)).settings;
  const { file, text, settings } = await readSettings(dir);
  const merged = mergeSettings(settings, shared);
  if (JSON.stringify(merged) === JSON.stringify(settings)) return null;
  // Only the file as it was before the first share.
  if (text !== null && (await kindOf(`${file}.before-share`)) === null) await copyFile(file, `${file}.before-share`);
  await writeSettings(file, merged);
  return 'settings and hooks';
}

const claude = (dir, ...args) => run('/bin/bash', [CLAUDE_ON, dir, ...args], { cwd: homedir(), timeout: 120_000 });

/** Claude Code itself adds each server, so a session that runs on the login keeps its .claude.json. */
async function shareServers(from, profile) {
  const have = (await readClaudeJson(profile))?.mcpServers ?? {};
  const missing = Object.entries((await readClaudeJson(from))?.mcpServers ?? {}).filter(([name]) => !Object.hasOwn(have, name));
  const [added, kept] = [[], []];
  for (const [name, server] of missing) {
    // Its variables or headers can hold a key, which a command line would show.
    if (Object.keys({ ...server.env, ...server.headers }).length) kept.push(name);
    else added.push(await claude(profile.dir, 'mcp', 'add-json', '--scope', 'user', name, JSON.stringify(server)).then(() => name));
  }
  return [added.length && `MCP servers ${added.join(', ')}`, kept.length && `not the MCP servers ${kept.join(', ')}: they hold a key, so add them yourself`].filter(Boolean).join('; ') || null;
}

async function sharePlugins(from, dir) {
  const { enabledPlugins = {}, extraKnownMarketplaces = {} } = (await readSettings(from)).settings;
  const installed = async (folder) => Object.keys(JSON.parse(await readFile(join(folder, 'plugins', 'installed_plugins.json'), 'utf8').catch(() => '{}')).plugins ?? {});
  const [there, here] = [await installed(from), await installed(dir)];
  const missing = there.filter((plugin) => enabledPlugins[plugin] && !here.includes(plugin));
  const known = JSON.parse(await readFile(join(dir, 'plugins', 'known_marketplaces.json'), 'utf8').catch(() => '{}'));
  const sources = { 'claude-plugins-official': 'anthropics/claude-plugins-official', ...Object.fromEntries(Object.entries(extraKnownMarketplaces).map(([name, { source }]) => [name, source?.repo])) };
  for (const market of new Set(missing.map((plugin) => plugin.split('@').at(-1)))) {
    if (!known[market] && sources[market]) await claude(dir, 'plugin', 'marketplace', 'add', sources[market]);
  }
  for (const plugin of missing) await claude(dir, 'plugin', 'install', plugin);
  return missing.length ? `plugins ${missing.join(', ')}` : null;
}

/** The folder that holds the memory the logins with a DPA share, next to the profiles. */
const dpaMemory = (from) => join(dirname(from), '.roost', 'dpa-memory');

/**
 * Links the memory of one projects/ folder into the profile. A profile that has a memory of its own there keeps it.
 * Returns whether the profile now uses the shared one.
 */
export async function shareMemory(personal, profile, folder) {
  if (!FOLDER.test(folder) || (personal.dpa && !profile.dpa)) return false;
  const from = configDirOf(personal);
  const original = join(from, 'projects', folder, 'memory');
  const shared = profile.dpa && !personal.dpa ? join(dpaMemory(from), folder) : original;
  const link = join(profile.dir, 'projects', folder, 'memory');
  const kind = await kindOf(link);
  if (kind === 'link') return (await readlink(link)) === shared;
  if (kind === 'file' || (kind === 'folder' && (await readdir(link)).length)) return false;
  if ((await kindOf(shared)) === null) {
    await mkdir(dirname(shared), { recursive: true, mode: 0o700 });
    if (shared !== original && (await kindOf(original)) !== null) {
      // Under a temporary name first: a copy that stops halfway is never taken for the memory.
      const temporary = `${shared}.${process.pid}.tmp`;
      await cp(original, temporary, { recursive: true, dereference: true });
      await rename(temporary, shared);
    } else await mkdir(shared, { recursive: true, mode: 0o700 });
  }
  if (kind === 'folder') await rmdir(link);
  await mkdir(dirname(link), { recursive: true, mode: 0o700 });
  await symlink(shared, link);
  return true;
}

async function shareMemories(personal, profile) {
  const from = configDirOf(personal);
  let [added, own] = [0, 0];
  for (const folder of await readdir(join(from, 'projects')).catch(() => [])) {
    if (!FOLDER.test(folder) || !(await readdir(join(from, 'projects', folder, 'memory')).catch(() => [])).length) continue;
    if ((await kindOf(join(profile.dir, 'projects', folder, 'memory'))) === 'link') continue;
    if (await shareMemory(personal, profile, folder)) added += 1;
    else own += 1;
  }
  return [added && `the memory of ${added} folders`, own && `${own} folders keep a memory of their own`].filter(Boolean).join('; ') || null;
}

/** Shares the default login's setup with every other login. Run again, it adds what is new. */
export function shareSetup(profiles) {
  const personal = profiles.find(({ dir }) => !dir);
  const from = configDirOf(personal);
  return eachProfile(profiles, async (profile) => {
    const done = [];
    const steps = [shareSkills(from, profile.dir), shareInstructions(from, profile.dir), shareSettings(from, profile.dir), shareMemories(personal, profile)];
    done.push(...(await Promise.all(steps)));
    // One after the other: each lets Claude Code change files of the login.
    done.push(await shareServers(personal, profile), await sharePlugins(from, profile.dir));
    return done.filter(Boolean).join('; ') || 'has everything already';
  });
}
