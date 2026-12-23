// The right account when a snoozed session comes back: its own, unless that account is at its usage limit. Each test runs
// a headless server on a spare port against a temporary home with fake profiles: personal and max and
// max2 (Max), team and team2 (Team, with a DPA). Each has a saved usage, as Claude Code keeps it; a headless server asks for
// no new one. Parked sessions are made up in state.json. A fake `screen` first on PATH records what the server would
// start, so no Claude starts.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { projectFolder } from '../src/continue-on.js';
import { usageOf } from '../src/usage.js';
import { KNOWN_MS, limitUntil, placeFor, surelyFree } from '../src/limit-move.js';

const CLAUDE_ON = fileURLToPath(new URL('../bin/claude-on.sh', import.meta.url));
const UNTIL_REOPENED = 8_640_000_000_000_000;
const ID = (n) => `${String(n).repeat(8)}-dddd-4333-8444-555555555555`;
const PINS = { max: 'org-max max', max2: 'org-max2 max', team: 'org-team team', team2: 'org-team2 team' };

const SESSION_RESET = new Date(Math.floor(Date.now() / 1000) * 1000 + 2 * 3600_000).toISOString();
const WEEK_RESET = new Date(Math.floor(Date.now() / 1000) * 1000 + 72 * 3600_000).toISOString();

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const freePort = () =>
  new Promise((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

/**
 * A Roost with its own home: `parked` sessions ({ id, account, inCustomer?, transcript?, and saved fields such as snoozeUntil },
 * each with a transcript in its account), `usage` (account -> [five-hour %, week %, age in ms], or null for none; 10% when
 * left out) and `dpaFolder`, whether the customer folder requires a DPA.
 */
async function roost({ parked = [], usage = {}, plans = {}, dpaFolder = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-limit-'));
  const home = join(dir, 'home');
  const work = join(dir, 'work');
  const customer = join(dir, 'customer');
  for (const folder of [join(home, '.claude', 'sessions'), work, customer, join(dir, 'roost'), join(dir, 'bin')]) mkdirSync(folder, { recursive: true });
  const configOf = (name) => join(home, name === 'personal' ? '.claude' : `.claude-${name}`);
  for (const [name, pin] of Object.entries(PINS)) {
    mkdirSync(join(configOf(name), 'sessions'), { recursive: true });
    writeFileSync(join(configOf(name), 'login-pin'), `${pin}\n`);
  }
  for (const name of ['personal', ...Object.keys(PINS)]) {
    const [session, week, age = 0] = usage[name] === undefined ? [10, 10] : (usage[name] ?? []);
    const cached = { fetchedAtMs: Date.now() - age, utilization: { five_hour: { utilization: session, resets_at: SESSION_RESET }, seven_day: { utilization: week, resets_at: WEEK_RESET } } };
    // `plans`: account -> the organizationType its .claude.json names; the default login has no pin, so it names Max.
    const type = name in plans ? plans[name] : name === 'personal' ? 'claude_max' : null;
    writeFileSync(name === 'personal' ? join(home, '.claude.json') : join(configOf(name), '.claude.json'), JSON.stringify({ ...(type ? { oauthAccount: { organizationType: type, organizationUuid: `org-${name}` } } : {}), ...(usage[name] === null ? {} : { cachedUsageUtilization: cached }) }));
  }
  const sessions = {};
  const transcriptOf = (name, id, cwd = work) => join(configOf(name), 'projects', projectFolder(cwd), `${id}.jsonl`);
  for (const { id, account, inCustomer, transcript = true, parkedMore, ...saved } of parked) {
    const cwd = inCustomer ? customer : work;
    mkdirSync(join(configOf(account), 'projects', projectFolder(cwd)), { recursive: true });
    if (transcript) writeFileSync(transcriptOf(account, id, cwd), `{"type":"user","sessionId":"${id}"}\n`);
    sessions[id] = { parked: { cwd, account, args: [], rearm: false, since: Date.now(), at: Date.now(), ...parkedMore }, seenTitle: `on ${account}`, ...saved };
  }
  writeFileSync(join(dir, 'roost', 'state.json'), JSON.stringify({ order: [], topics: [], sessions, dpaFolders: dpaFolder ? [customer] : [] }));
  const screenLog = join(dir, 'screen.log');
  writeFileSync(join(dir, 'bin', 'screen'), `#!/bin/sh\n'${process.execPath}' -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@" >> '${screenLog}'\n`);
  chmodSync(join(dir, 'bin', 'screen'), 0o755);

  const port = await freePort();
  const server = spawn(process.execPath, [new URL('../src/server.js', import.meta.url).pathname], {
    env: {
      ...process.env,
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      HOME: home,
      ROOST_PROFILES_DIR: home,
      ROOST_SESSIONS_DIR: '',
      // The flags of a new session are the tests' own, not those of the shell that runs them.
      ROOST_CLAUDE_ARGS: '',
      ROOST_HOME: join(dir, 'roost'),
      ROOST_HISTORY_FILE: join(dir, 'history.jsonl'),
      ROOST_PORT: String(port),
      ROOST_HEADLESS: '1',
      ROOST_BROWSER: '0',
      ROOST_CLOUD: 'http://127.0.0.1:9',
      ROOST_DESKTOP_DIR: join(dir, 'no-desktop'),
      ROOST_T3_DIR: join(dir, 'no-t3'),
      ROOST_CODEX: '0',
    },
    stdio: 'ignore',
  });
  const api = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  for (let tries = 0; !(await api('/api/health').then(({ status }) => status === 200, () => false)); tries += 1) {
    if (tries > 100) assert.fail('The server did not start.');
    await wait(100);
  }
  const started = () => (existsSync(screenLog) ? readFileSync(screenLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).at(-1)) : []);
  return {
    api,
    work,
    customer,
    configOf,
    transcriptOf,
    started,
    /** The resume command of the session on the account, as the fake screen got it. */
    resumeOn: (name, id, cwd = work) => (name === 'personal' ? `cd '${cwd}' && exec claude --resume '${id}'` : `cd '${cwd}' && exec /bin/bash '${CLAUDE_ON}' '${configOf(name)}' --resume '${id}'`),
    async startedWhen(ready) {
      for (let tries = 0; tries < 150; tries += 1) {
        if (ready(started())) return started();
        // The strip's poll ends the snoozes.
        await api('/api/sessions?fresh');
        await wait(100);
      }
      assert.fail(`Nothing like it started: ${JSON.stringify(started())}`);
    },
    async snapshotWhen(ready) {
      let last;
      for (let tries = 0; tries < 100; tries += 1) {
        last = (await api('/api/sessions?fresh')).body;
        if (ready(last)) return last;
        await wait(100);
      }
      assert.fail(`The snapshot never got there: ${JSON.stringify(last)}`);
    },
    async close() {
      if (server.exitCode === null) {
        const exited = new Promise((resolve) => server.once('exit', resolve));
        server.kill();
        await exited;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const tile = (snapshot, id) => snapshot.sessions.find((session) => session.id === id);

/** Runs the check on a Roost of its own, and closes it. */
async function withRoost(setup, check) {
  const r = await roost(setup);
  try {
    await check(r);
  } finally {
    await r.close();
  }
}

test('a snooze that ends on an account at its limit moves the session to the login of the same kind with the most room', () =>
  withRoost({ parked: [{ id: ID(1), account: 'max' }], usage: { max: [100, 40], personal: [50, 20], max2: [5, 30], team: [0, 0] } }, async (r) => {
    await r.startedWhen((commands) => commands.includes(r.resumeOn('max2', ID(1))));
    assert.equal(r.started().length, 1);
    // Copied there; the original stays.
    assert.ok(existsSync(r.transcriptOf('max2', ID(1))));
    assert.ok(existsSync(r.transcriptOf('max', ID(1))));
    const snapshot = await r.snapshotWhen((body) => tile(body, ID(1))?.limitMove);
    assert.deepEqual(tile(snapshot, ID(1)).account, { name: 'max2', label: 'max2', dpa: false });
    assert.deepEqual({ ...tile(snapshot, ID(1)).limitMove, at: 0 }, { from: 'max', to: 'max2', at: 0 });
    // The strip hears of the limit, never of the usage.
    assert.doesNotMatch(JSON.stringify(snapshot), /percent|utilization/i);
  }));

test('a click on a snoozed tile whose account is at its week limit moves it, a DPA login to a DPA login', () =>
  withRoost({ parked: [{ id: ID(2), account: 'team', snoozeUntil: UNTIL_REOPENED }], usage: { team: [0, 100], team2: [70, 90] } }, async (r) => {
    const open = await r.api(`/api/sessions/${ID(2)}/open`, {});
    assert.equal(open.status, 200, JSON.stringify(open.body));
    await r.startedWhen((commands) => commands.includes(r.resumeOn('team2', ID(2))));
    const snapshot = await r.snapshotWhen((body) => tile(body, ID(2))?.account?.name === 'team2');
    assert.notEqual(tile(snapshot, ID(2)).status, 'snoozed');
    assert.equal(tile(snapshot, ID(2)).limitMove.from, 'team');
  }));

test('below the limit it comes back on its own account, also when another one has more room', () =>
  withRoost({ parked: [{ id: ID(1), account: 'max' }, { id: ID(2), account: 'team', snoozeUntil: UNTIL_REOPENED }], usage: { max: [99.7, 99], team: [99, 5] } }, async (r) => {
    await r.startedWhen((commands) => commands.includes(r.resumeOn('max', ID(1))));
    // A headless server has no window to answer with, so the answer says nothing here.
    await r.api(`/api/sessions/${ID(2)}/open`, {});
    await r.startedWhen((commands) => commands.includes(r.resumeOn('team', ID(2))));
    assert.equal(r.started().length, 2);
  }));

test('with room only on logins of the other kind, a snooze that ends stays until the limit resets, and a click asks', () =>
  withRoost({ parked: [{ id: ID(3), account: 'max' }], usage: { max: [100, 1], max2: [100, 1], personal: [1, 100], team2: [60, 1] } }, async (r) => {
    const snapshot = await r.snapshotWhen((body) => tile(body, ID(3))?.limit);
    const asked = tile(snapshot, ID(3));
    assert.equal(asked.status, 'snoozed');
    assert.equal(asked.snoozeUntil, Date.parse(SESSION_RESET));
    assert.equal(asked.limit.resetsAt, Date.parse(SESSION_RESET));
    const open = await r.api(`/api/sessions/${ID(3)}/open`, {});
    assert.equal(open.status, 409);
    assert.deepEqual(open.body.limit, { from: 'max', accounts: [{ name: 'team', label: 'team', dpa: true }, { name: 'team2', label: 'team2', dpa: true }] });
    assert.match(open.body.error, /max is at its usage limit/);
    await wait(300);
    assert.deepEqual(r.started(), []);
    assert.ok(!existsSync(r.transcriptOf('team', ID(3))));
    // Open Anyway resumes it where it was.
    await r.api(`/api/sessions/${ID(3)}/open`, { stay: true });
    await r.startedWhen((commands) => commands.includes(r.resumeOn('max', ID(3))));
  }));

test('a DPA session is never moved out of its DPA by itself: a click asks, and its snooze goes on as it was', () =>
  withRoost({ parked: [{ id: ID(4), account: 'team', snoozeUntil: UNTIL_REOPENED }], usage: { team: [100, 1], team2: [100, 1] } }, async (r) => {
    const open = await r.api(`/api/sessions/${ID(4)}/open`, {});
    assert.equal(open.status, 409);
    assert.deepEqual(open.body.limit.accounts.map(({ dpa }) => dpa), [false, false, false]);
    const snapshot = await r.snapshotWhen((body) => tile(body, ID(4)));
    assert.equal(tile(snapshot, ID(4)).snoozeUntil, UNTIL_REOPENED);
    assert.equal(tile(snapshot, ID(4)).account.name, 'team');
    assert.deepEqual(r.started(), []);
  }));

test('no login has room, or the folder takes none of them: it comes back on its own account, as before', () =>
  withRoost(
    {
      parked: [{ id: ID(4), account: 'team', inCustomer: true }, { id: ID(5), account: 'team', inCustomer: true, snoozeUntil: UNTIL_REOPENED }],
      usage: { team: [100, 1], team2: [100, 1] },
      dpaFolder: true,
    },
    async (r) => {
      await r.startedWhen((commands) => commands.includes(r.resumeOn('team', ID(4), r.customer)));
      await r.api(`/api/sessions/${ID(5)}/open`, {});
      await r.startedWhen((commands) => commands.includes(r.resumeOn('team', ID(5), r.customer)));
      assert.ok(!existsSync(r.transcriptOf('max', ID(4), r.customer)));
    },
  ));

test('a login with no usage, or only an old one, gets no session by itself', () =>
  withRoost({ parked: [{ id: ID(6), account: 'max' }], usage: { max: [100, 1], personal: null, max2: [1, 1, KNOWN_MS + 60_000], team: null, team2: null } }, async (r) => {
    await r.startedWhen((commands) => commands.includes(r.resumeOn('max', ID(6))));
    assert.equal(r.started().length, 1);
  }));

test('the mark of the session itself counts too; a session without a transcript, or one tried before, stays on its account', () =>
  withRoost(
    {
      parked: [
        { id: ID(7), account: 'max', limit: { at: 1, resets: '3pm', resetsAt: Date.now() + 3600_000 } },
        { id: ID(8), account: 'team', transcript: false },
        { id: ID(9), account: 'team', parkedMore: { attempts: 1 } },
      ],
      usage: { team: [100, 1], max2: [20, 1] },
    },
    async (r) => {
      // One at a time, 3 s apart.
      await r.startedWhen((commands) => commands.length === 3);
      assert.deepEqual(r.started().sort(), [r.resumeOn('personal', ID(7)), r.resumeOn('team', ID(8)), r.resumeOn('team', ID(9))].sort());
    },
  ));

test('the limit lasts until its last reset, and 99.7% is not at it', () => {
  const now = 1000;
  assert.equal(limitUntil(null, now), null);
  assert.equal(limitUntil({ at: 1, session: { percent: 99, resetsAt: 5000 }, week: null }, now), null);
  assert.equal(limitUntil({ at: 1, session: { percent: 100, resetsAt: 5000 }, week: { percent: 100, resetsAt: 9000 } }, now), 9000);
  assert.equal(limitUntil({ at: 1, session: { percent: 100, resetsAt: now }, week: { percent: 3, resetsAt: 9000 } }, now), null);
  assert.equal(limitUntil({ at: 1, session: { percent: 100, resetsAt: null }, week: null }, now), null);
  assert.equal(surelyFree({ at: now, session: { percent: 79, resetsAt: 5000 }, week: null }, now), true);
  assert.equal(surelyFree({ at: now, session: { percent: 80, resetsAt: 5000 }, week: null }, now), false);
  assert.equal(surelyFree({ at: now - KNOWN_MS, session: null, week: null }, now), false);
});

test('a limit that has reset counts as room, and a tie goes to the first in the list', () => {
  const now = 1000;
  const login = (name, percent, resetsAt = 5000) => ({ profile: { name, dpa: false }, usage: { at: now, session: { percent, resetsAt }, week: null } });
  const from = { name: 'max', dpa: false };
  assert.equal(placeFor(from, 9000, [login('a', 10), login('b', 100, 500)], now).move.name, 'b');
  assert.equal(placeFor(from, 9000, [login('a', 10), login('b', 10)], now).move.name, 'a');
  assert.equal(placeFor(from, 9000, [login('max', 1)], now), null);
});

test('when Roost asks, it tries again at the first reset of an account of the same kind', () => {
  const now = 1000;
  const login = (name, dpa, percent, resetsAt) => ({ profile: { name, dpa }, usage: { at: now, session: { percent, resetsAt }, week: null } });
  const from = { name: 'max', dpa: false };
  const place = (others) => placeFor(from, 9000, others, now);
  assert.equal(place([login('max2', false, 100, 4000), login('team', true, 1, 5000)]).retry, 4000);
  assert.equal(place([login('team2', true, 100, 2000), login('team', true, 1, 5000)]).retry, 9000);
});

test('a login whose plan is unclear may have a DPA: Roost moves nothing out of it by itself, nor without a question', () =>
  withRoost({ parked: [{ id: ID(1), account: 'team', snoozeUntil: UNTIL_REOPENED }], usage: { team: [100, 1] }, plans: { team: 'claude_max' } }, async (r) => {
    const open = await r.api(`/api/sessions/${ID(1)}/open`, {});
    assert.equal(open.status, 409);
    assert.equal(open.body.limit.accounts.length, 4);
    const move = await r.api(`/api/sessions/${ID(1)}/continue-on`, { account: 'max' });
    assert.equal(move.status, 409);
    assert.equal(move.body.confirm, 'dpa');
    assert.deepEqual(r.started(), []);
  }));

test('clicks while the strip polls all get the question, and the snooze stays "until I reopen"', () =>
  withRoost({ parked: [{ id: ID(2), account: 'max', snoozeUntil: UNTIL_REOPENED }], usage: { max: [100, 1], max2: [100, 1], personal: [100, 1] } }, async (r) => {
    let polling = true;
    const polls = Promise.all(
      [1, 2, 3].map(async () => {
        while (polling) await r.api('/api/sessions?fresh');
      }),
    );
    try {
      for (let click = 0; click < 20; click += 1) assert.equal((await r.api(`/api/sessions/${ID(2)}/open`, {})).status, 409);
    } finally {
      polling = false;
      await polls;
    }
    const { body } = await r.api('/api/sessions?fresh');
    assert.equal(tile(body, ID(2)).snoozeUntil, UNTIL_REOPENED);
    assert.deepEqual(r.started(), []);
    // Open Anyway opens it, also at the same time as a click.
    await Promise.all([r.api(`/api/sessions/${ID(2)}/open`, {}), r.api(`/api/sessions/${ID(2)}/open`, { stay: true })]);
    assert.deepEqual(await r.startedWhen((commands) => commands.length > 0), [r.resumeOn('max', ID(2))]);
  }));

test('callers share one question to Claude Code, and one that failed is not asked again at once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-ask-'));
  const { PATH } = process.env;
  try {
    writeFileSync(join(dir, 'claude'), `#!/bin/sh\necho asked >> '${join(dir, 'calls')}'\nexit 1\n`);
    chmodSync(join(dir, 'claude'), 0o755);
    process.env.PATH = `${dir}:${PATH}`;
    const profile = { name: 'personal', dir: null };
    assert.deepEqual(await Promise.all([usageOf(profile, dir), usageOf(profile, dir)]), [null, null]);
    assert.equal(await usageOf(profile, dir), null);
    assert.equal(readFileSync(join(dir, 'calls'), 'utf8'), 'asked\n');
  } finally {
    process.env.PATH = PATH;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a click while `roost move` moves the session opens it on its new account once the copy is there', () =>
  withRoost({ parked: [{ id: ID(3), account: 'max', snoozeUntil: UNTIL_REOPENED }] }, async (r) => {
    // Large enough that the copy still runs when the click comes.
    for (let n = 0; n < 3000; n += 1) {
      mkdirSync(join(r.transcriptOf('max', ID(3)).slice(0, -6), 'subagents'), { recursive: true });
      writeFileSync(join(r.transcriptOf('max', ID(3)).slice(0, -6), 'subagents', `agent-${n}.jsonl`), '{}\n');
    }
    const move = r.api(`/api/sessions/${ID(3)}/continue-on`, { account: 'max2', stayParked: true });
    const copying = join(r.configOf('max2'), 'projects', projectFolder(r.work));
    for (let tries = 0; !existsSync(copying) && tries < 5000; tries += 1) await wait(1);
    const click = await r.api(`/api/sessions/${ID(3)}/open`, {});
    assert.equal((await move).status, 200);
    assert.equal(click.status, 202, 'the click came during the move');
    assert.deepEqual(await r.startedWhen((commands) => commands.length > 0), [r.resumeOn('max2', ID(3))]);
  }));
