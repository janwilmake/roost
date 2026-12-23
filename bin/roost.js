#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { installCodexHooks, uninstallCodexHooks } from '../src/codex.js';

const HOME = process.env.ROOST_HOME ?? join(homedir(), '.roost');
const APP = join(homedir(), 'Applications', 'Roost.app');
const run = promisify(execFile);

function stop() {
  const pidFile = join(HOME, 'server.pid');
  if (!existsSync(pidFile)) return console.log('roost is not running.');
  try {
    process.kill(Number(readFileSync(pidFile, 'utf8')));
    console.log('roost stopped.');
  } catch {
    console.log('roost was not running.');
  }
  rmSync(pidFile);
}

const USAGE = 'Usage: roost [open|stop|restart-all [--wait|--now] [--yes]|codex install-hooks|codex uninstall-hooks|accounts [install-hooks|uninstall-hooks|share|label [<account>] <label>]|move <session or topic>... <account> [--yes]]';
const API = `http://127.0.0.1:${process.env.ROOST_PORT ?? 4777}/api`;
const SERVER = `${API}/restart-all`;

/** Quits Terminal and opens every Claude session in it again. Roost's server does the work, so it survives the quit. */
async function restartAll(flags) {
  const known = ['--wait', '--now', '--yes'];
  if (flags.some((flag) => !known.includes(flag)) || (flags.includes('--wait') && flags.includes('--now'))) return fail(USAGE);
  const plan = await fetch(SERVER).then((response) => response.json()).catch(() => null);
  if (!plan) return fail('Roost is not running.');
  if (!plan.sessions) return fail('No Claude session runs in a Terminal tab.');
  console.log(`Terminal quits, and ${plan.sessions} Claude sessions open again; ${plan.rearm} get a prompt to start their background work again.`);
  if (plan.others.length) console.log(`These other tabs close, and what runs in them stops:\n${plan.others.map((command) => `  ${command}`).join('\n')}`);
  if (plan.viewers) console.log(`${plan.viewers} agent viewer tabs close; the agents keep running.`);
  if (plan.busy.length && !flags.includes('--wait') && !flags.includes('--now')) {
    return fail(`${plan.busy.length} session${plan.busy.length === 1 ? ' is' : 's are'} working: ${plan.busy.join(', ')}.\nRun with --wait to restart once they are done, or --now to restart them anyway.`);
  }
  if (!flags.includes('--yes')) {
    if (!process.stdin.isTTY) return fail('Add --yes to restart without this question.');
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await prompt.question('Restart? [y/N] ');
    prompt.close();
    if (!/^y(es)?$/i.test(answer.trim())) return fail('Nothing was restarted.');
  }
  const request = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wait: flags.includes('--wait'), force: flags.includes('--now') }) };
  const response = await fetch(SERVER, request).catch(() => null);
  if (!response) return fail('Roost is not running.');
  const result = await response.json();
  if (!response.ok) return fail(result.error);
  console.log(`Restarting${flags.includes('--wait') && result.busy.length ? ` once ${result.busy.length} working sessions are done` : ''}. Log: ~/.roost/restart.log`);
}

/**
 * Sets the label of an account through the running server, which keeps it in state.json. The account goes by its name or
 * its current label; without one it is the default login (~/.claude). Its own name as the label takes the label off.
 */
async function setLabel(label, account = 'personal') {
  const profiles = await labelledProfiles();
  const found = profiles.find(({ name }) => name === account) ?? profiles.find((profile) => profile.label === account);
  if (!found) return fail(`There is no Claude account called ${account}. You have: ${profiles.map((profile) => profile.label).join(', ')}.`);
  const request = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: found.name, label }) };
  const response = await fetch(`${API}/accounts/label`, request).catch(() => null);
  if (!response) return fail('Roost is not running.');
  if (!response.ok) return fail((await response.json()).error);
  console.log(`${found.label} is now ${label}. Start it with: claude @${label}`);
}

/** The accounts under the labels the server keeps; a state.json Roost cannot read shows each under its own name. */
async function labelledProfiles() {
  const { listProfiles, setAccountLabels, setDefaultLabel } = await import('../src/accounts.js');
  try {
    const state = JSON.parse(readFileSync(join(HOME, 'state.json'), 'utf8'));
    setDefaultLabel(state.defaultLabel);
    setAccountLabels(state.accountLabels);
  } catch {}
  return listProfiles();
}

/**
 * The Claude accounts on this Mac (~/.claude and every ~/.claude-<name> profile), or adds or removes Roost's hook in
 * each profile but personal's, whose hook Connect to Claude Code adds. ROOST_PROFILES_DIR names another home, for a test.
 */
async function accounts(action) {
  const { installHooks, readEmail, uninstallHooks } = await import('../src/accounts.js');
  const profiles = await labelledProfiles();
  const change = { 'install-hooks': () => installHooks(fileURLToPath(new URL('..', import.meta.url)), profiles), 'uninstall-hooks': () => uninstallHooks(profiles), share: async () => (await import('../src/share.js')).shareSetup(profiles) }[action];
  if (change) {
    const done = await change();
    console.log(done.map(({ text }) => text).join('\n') || 'There is no profile besides personal.');
    if (done.some(({ failed }) => failed)) process.exitCode = 1;
    return;
  }
  if (action) return fail(USAGE);
  const { savedUsage, usageOf, usageText } = await import('../src/usage.js');
  const emails = await Promise.all(profiles.map((profile) => readEmail(profile)));
  const usages = await Promise.all(profiles.map((profile) => savedUsage(profile).catch(() => null)));
  const { browsersOf, browsersText } = await import('../src/chrome.js');
  // An old answer about a browser says nothing, so that starts empty.
  const chromes = profiles.map(() => '…');
  // Claude Code takes a few seconds to answer: a terminal shows the last usage at once, and each new answer in its place.
  const live = process.stdout.isTTY;
  let drawn = 0;
  const draw = (note = '') => {
    const text = accountsTable(profiles, emails, usages, usageText, chromes);
    // One write, so nothing flickers.
    process.stdout.write(`${drawn ? `\x1b[${drawn}A\x1b[J` : ''}${text}\n${note && `\x1b[2m${note}\x1b[0m\n`}`);
    // A line wider than the window takes more than one row of it.
    const rowsOf = (line) => Math.max(1, Math.ceil(line.replace(/\x1b\[\d+m/g, '').length / (process.stdout.columns || Infinity)));
    drawn = text.split('\n').reduce((sum, line) => sum + rowsOf(line), note ? 1 : 0);
  };
  if (live) draw('Updating…');
  const questions = profiles.flatMap((profile, i) => [
    async () => (usages[i] = await usageOf(profile).catch(() => usages[i])),
    async () => (chromes[i] = browsersText(await browsersOf(profile).catch(() => null))),
  ]);
  let waiting = questions.length;
  await Promise.all(
    questions.map(async (ask) => {
      await ask();
      waiting -= 1;
      if (live) draw(waiting ? 'Updating…' : '');
    }),
  );
  if (!live) draw();
}

function accountsTable(profiles, emails, usages, usageText, chromes) {
  // Yellow from 75%, red from 90%: where Claude Code itself warns.
  const level = (limit, text) => (text === '-' ? 0 : limit.percent >= 90 ? 31 : limit.percent >= 75 ? 33 : 0);
  const rows = profiles.map(({ label, org, plan, dpa }, i) => {
    const { at, session, week } = usages[i] ?? {};
    const [sessionText, weekText] = [usageText(session, at), usageText(week, at)];
    return {
      cells: [label, emails[i] ?? '-', plan ? plan[0].toUpperCase() + plan.slice(1) : '-', dpa ? 'yes' : 'no', sessionText, weekText, chromes[i], org ? org.slice(0, 8) : '-'],
      codes: [1, 0, 0, 0, level(session, sessionText), level(week, weekText), chromes[i] === 'yes' || chromes[i].startsWith('yes,') ? 32 : 0, 2],
    };
  });
  // Plain `claude` starts the default login; `claude @<account>` starts any of them.
  rows[0].cells[0] += ' (default)';
  // By email, so the accounts of one person stand together; an account without one comes last.
  rows.sort(({ cells: [a, x] }, { cells: [b, y] }) => (x === '-') - (y === '-') || x.localeCompare(y) || a.localeCompare(b));
  return table(['ACCOUNT', 'EMAIL', 'PLAN', 'DPA', '5 HOURS', 'WEEK', 'CHROME', 'ORG'], rows);
}

/**
 * Moves sessions to another account through the running server, like Continue On on each tile. A session goes by its
 * title or the start of its id, a topic by its name. One in the middle of a turn moves once the turn ends; a parked one
 * stays parked. A move from a DPA to an account without one is left to the tile, which asks about it.
 */
async function move(args) {
  const names = args.filter((arg) => arg !== '--yes');
  if (names.length < 2 || names.some((name) => name.startsWith('--'))) return fail(USAGE);
  const wanted = names.pop();
  const profiles = await labelledProfiles();
  const target = profiles.find(({ name }) => name === wanted) ?? profiles.find(({ label }) => label === wanted);
  if (!target) return fail(`There is no Claude account called ${wanted}. You have: ${profiles.map(({ label }) => label).join(', ')}.`);
  const { sessions, topics } = (await fetch(`${API}/sessions?fresh`).then((response) => response.json()).catch(() => null)) ?? {};
  if (!sessions) return fail('Roost is not running.');
  const same = (a, b) => (a ?? '').trim().toLowerCase() === b.trim().toLowerCase();
  const picked = new Map();
  for (const name of names) {
    const topic = (topics ?? []).find((one) => same(one.name ?? one.title, name));
    const titled = sessions.filter((session) => session.account && same(session.title, name));
    const found = topic ? sessions.filter((session) => session.account && session.topic === topic.id) : titled.length ? titled : name.length >= 8 ? sessions.filter((session) => session.account && session.id.startsWith(name)) : [];
    if (!found.length) return fail(`There is no Claude session or topic called "${name}". Nothing moved.`);
    if (!topic && found.length > 1) return fail(`${found.length} sessions are called "${name}". Use an id: ${found.map(({ id }) => id.slice(0, 8)).join(', ')}. Nothing moved.`);
    for (const session of found) picked.set(session.id, session);
  }
  const todo = [];
  const skipped = [];
  for (const session of picked.values()) {
    const why = session.account.name === target.name ? 'is there already' : !session.canContinueOn ? 'is a background session: attach to it first' : (session.account.dpa || session.account.unclear) && !target.dpa ? 'leaves a DPA: use Continue On on its tile' : null;
    if (why) skipped.push(`  ${session.title}: ${why}`);
    else todo.push(session);
  }
  if (skipped.length) console.log(`Not moved:\n${skipped.join('\n')}`);
  if (!todo.length) return fail('There is nothing to move.');
  const rows = todo.map((session) => ({ cells: [session.title, session.account.label, session.parked ? 'parked, stays parked' : ['busy', 'waiting'].includes(session.status) || session.status === 'working' ? 'moves after its turn' : 'moves now'], codes: [1, 0, 2] }));
  console.log(`To ${target.label}:\n${table(['SESSION', 'FROM', ''], rows)}`);
  if (!args.includes('--yes')) {
    if (!process.stdin.isTTY) return fail('Add --yes to move without this question.');
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await prompt.question(`Move ${todo.length}? [y/N] `);
    prompt.close();
    if (!/^y(es)?$/i.test(answer.trim())) return fail('Nothing moved.');
  }
  // One at a time: each opens a window. A session mid-turn goes to the back of the queue.
  let queue = todo;
  let told = false;
  while (queue.length) {
    const later = [];
    for (const session of queue) {
      const request = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: target.name, stayParked: true }) };
      const response = await fetch(`${API}/sessions/${session.id}/continue-on`, request).catch(() => null);
      if (!response) return fail('Roost stopped answering. Run this again for the rest.');
      if (response.ok) console.log(`moved ${session.title}`);
      else {
        const { error } = await response.json();
        if (/middle of a turn/.test(error)) later.push(session);
        else fail(`${session.title}: ${error}`);
      }
    }
    if (later.length && !told) console.log(`Waiting for the turn of ${later.map(({ title }) => title).join(', ')} to end. Ctrl-C leaves them where they are.`);
    told = true;
    queue = later;
    if (queue.length) await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}

/** Aligned columns under a dim header. Each row has its cells and their terminal style codes, used in a terminal only. */
function table(header, rows) {
  const widths = header.map((title, i) => Math.max(title.length, ...rows.map(({ cells }) => cells[i].length)));
  const color = process.stdout.isTTY && !process.env.NO_COLOR;
  const paint = (code, text) => (color && code ? `\x1b[${code}m${text}\x1b[0m` : text);
  const line = ({ cells, codes }) => cells.map((cell, i) => paint(codes[i], i === cells.length - 1 ? cell : cell.padEnd(widths[i]))).join('   ');
  return [line({ cells: header, codes: header.map(() => 2) }), ...rows.map(line)].join('\n');
}

function fail(message) {
  console.log(message);
  process.exitCode = 1;
}

const command = process.argv[2] ?? 'open';
if (command === 'stop') stop();
else if (command === 'restart-all') await restartAll(process.argv.slice(3));
else if (command === 'accounts' && process.argv[3] === 'label' && [5, 6].includes(process.argv.length)) await setLabel(process.argv.at(-1), process.argv.length === 6 ? process.argv[4] : undefined);
else if (command === 'move') await move(process.argv.slice(3));
else if (command === 'accounts' && process.argv.length <= 4) await accounts(process.argv[3]);
else if (command === 'codex' && ['install-hooks', 'uninstall-hooks'].includes(process.argv[3]) && process.argv.length === 4) {
  // Roost's Codex hooks in ~/.codex/hooks.json, so each Codex thread is a tile. A hooks.json Roost cannot read stays as it is.
  const change = process.argv[3] === 'install-hooks' ? () => installCodexHooks(fileURLToPath(new URL('..', import.meta.url)), process.execPath) : () => uninstallCodexHooks();
  await change().then(
    (done) => console.log(done.join('\n')),
    (error) => fail(error.message),
  );
}
else if (command === 'open' && existsSync(APP)) await run('/usr/bin/open', [APP]);
else if (command === 'open') {
  console.log('Roost.app is not built. Run scripts/build-app.sh first.');
  process.exitCode = 1;
} else {
  console.log(USAGE);
  process.exitCode = 1;
}
