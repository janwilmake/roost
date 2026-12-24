// Roost multiplayer, in the Roost server: publishes the sessions and topics you share with your circles, pulls what
// the circles share with you, and runs the take-over handshake and the suggestions. Everything leaves sealed with the
// circle's key (seal.js). The account and the keys live in ~/.roost/cloud.json, readable only by you.
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildSnapshot, handoffPrompt, packSnapshot, repoOf, restoreSnapshot, transcriptPath, unpackSnapshot } from './handoff.js';
import { hideSecrets } from './redact.js';
import { newKey, openBytes, seal, sealBytes, unseal } from './seal.js';
import { remoteControlUrl } from './adapters/browser.js';

export const DEFAULT_SERVER = 'https://roostmac.com';

/** A server that joins under the name of a person in the circle, such as its owner, joins as "<name>'s server". */
export function serverName(name, members) {
  const taken = members.some((member) => !member.bot && member.name.trim().toLowerCase() === name.trim().toLowerCase());
  const named = `${name.trim()}'s server`;
  return taken && named.length <= 60 ? named : name;
}
/**
 * Whether two names are one person's: the same name, where "<name>'s server" counts as <name>. Anyone can take any name,
 * so this only decides when Roost offers "This Is Me on Another Machine"; `mine` (user ids) decides.
 */
export function samePerson(a, b) {
  const person = (name) => String(name ?? '').trim().toLowerCase().replace(/['’]s server$/, '');
  return person(a) !== '' && person(a) === person(b);
}

const FORCE_AFTER_MS = 125_000;
// How often at most an idle shared session is saved for a take-over while this computer sleeps.
const BACKUP_EVERY_MS = 10 * 60_000;
// roostmac.com takes no larger snapshot (LIMITS.snapshot in site/src/cloud.js).
const SNAPSHOT_MAX = 25 * 1024 * 1024;
// A newly shared session shows its last messages, not its whole history.
const WATCH_FIRST_ENTRIES = 300;
const CHUNK_MAX = 180_000;
const TEXT_MAX = 4000;
const VIEWS = new Set(['all', 'mine-waiting', 'mine']);
// The adapters whose app keeps its sessions, with the app's name. A Codex thread also has no Claude transcript to back up.
const KEEPERS = { desktop: 'Claude Desktop', t3: 'T3 Code', codex: 'Codex' };
// How often a Mac whose connector is on asks for the tiles that chats and cloud sessions set.
const TILES_EVERY_MS = Number(process.env.ROOST_TILES_EVERY_MS) || 10_000;

const hash = (text) => createHash('sha256').update(text).digest('hex');
const initials = (name) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((word) => [...word][0].toUpperCase()).join('') || '?';

/** Lines under "Waiting for <name>" in notes, plus lines that @mention the name: what a teammate's tile asks of you. */
export function waitingForPerson(notes, name) {
  if (!notes || !name) return 0;
  const first = name.split(/\s+/)[0].toLowerCase();
  const escaped = first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const heading = new RegExp(`waiting for ${escaped}\\b`, 'i');
  const mention = new RegExp(`@${escaped}\\b`, 'i');
  let count = 0;
  let inList = false;
  for (const line of notes.split('\n')) {
    if (/^\s*#/.test(line) || /^\s*\S.*:\s*$/.test(line)) {
      inList = heading.test(line);
      continue;
    }
    if (heading.test(line) && /:\s*\S/.test(line)) count += 1;
    else if (inList && /^\s*[-*•]\s+\S/.test(line)) count += 1;
    else if (mention.test(line)) count += 1;
  }
  return count;
}

/** What Watch shows of a transcript: the messages and the names of the tools, not the tool output. Secrets are hidden. */
export function watchEntries(lines) {
  const entries = [];
  for (const line of lines) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const at = Date.parse(event.timestamp ?? '') || null;
    const content = event.message?.content;
    if (event.type === 'user' && !event.isMeta) {
      const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter((part) => part.type === 'text').map((part) => part.text).join('\n') : '';
      if (text.trim() && !/^<(command|local-command|system-reminder)/.test(text.trim())) entries.push({ who: 'user', text: hideSecrets(text).slice(0, TEXT_MAX), at });
    } else if (event.type === 'assistant' && Array.isArray(content)) {
      for (const part of content) {
        if (part.type === 'text' && part.text?.trim()) entries.push({ who: 'claude', text: hideSecrets(part.text).slice(0, TEXT_MAX), at });
        if (part.type === 'tool_use') entries.push({ who: 'tool', text: part.name, at });
      }
    }
  }
  return entries;
}

/**
 * The Watch entries of a transcript from byte `start` up to its last whole line, and the byte after that line.
 * Streams the file: Claude writes request lines of many megabytes, and only the user and assistant lines matter.
 */
export async function readWatchEntries(path, start, size) {
  const lines = [];
  let carry = Buffer.alloc(0);
  let end = start;
  for await (const piece of createReadStream(path, { start, end: size - 1 })) {
    let buffer = carry.length ? Buffer.concat([carry, piece]) : piece;
    let from = 0;
    for (let newline = buffer.indexOf(10, from); newline >= 0; newline = buffer.indexOf(10, from)) {
      // Only lines of the user or of Claude are parsed; a big request line is passed over unread.
      const head = buffer.subarray(from, Math.min(newline, from + 200)).toString('utf8');
      if (/"type":"(user|assistant)"/.test(head) || (newline - from < 200_000 && /"type":"(user|assistant)"/.test(buffer.subarray(from, newline).toString('utf8')))) lines.push(buffer.subarray(from, newline).toString('utf8'));
      end += newline + 1 - from;
      from = newline + 1;
    }
    carry = buffer.subarray(from);
    // A line still unfinished after 64 MB is not one Watch needs; keep only its start for the type check.
    if (carry.length > 64 * 1024 * 1024) carry = Buffer.alloc(0);
  }
  return { entries: watchEntries(lines), end };
}

/** The order of the strip: the admin's layout first while you follow it, else your own order, then the rest. */
export function effectiveOrder(order, layout, follow) {
  if (!layout.length) return order;
  const first = follow ? layout : order;
  const seen = new Set(first);
  return [...first, ...(follow ? order : layout).filter((id) => !seen.has(id))];
}

export async function createCloud({ home, store, projectsDir = join(homedir(), '.claude', 'projects'), actions, log = console.error }) {
  const file = join(home, 'cloud.json');
  // mcp: the user approved the Roost connector here at least once, so this Mac picks up its tiles from mcpCursor on.
  let config = { server: process.env.ROOST_CLOUD ?? DEFAULT_SERVER, user: null, token: null, circles: {}, rules: [], repos: {}, view: 'all', follow: true, autoAccept: false, acceptFrom: [], mine: [], mcp: false, mcpCursor: 0 };
  try {
    config = { ...config, ...JSON.parse(await readFile(file, 'utf8')) };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (process.env.ROOST_CLOUD) config.server = process.env.ROOST_CLOUD;

  const save = async () => {
    await mkdir(home, { recursive: true });
    await writeFile(`${file}.tmp`, JSON.stringify(config, null, 2), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
  };

  // What the circles share, decrypted: circle id -> { id, name, role, permission, members, items, cursor, handoffs, snapshots }.
  const circles = new Map();
  let suggestions = [];
  // What this Roost last published, so it only sends what changed: "circle:kind:id" -> hash of the plain value.
  const published = new Map();
  // Slots the server turned away, because the item is someone else's.
  const refused = new Set();
  // Take-overs this Mac runs: session id -> { circle, state, error, startedAt }.
  const takeovers = new Map();
  // Handoffs this Mac prepares as the owner, so a tick does not start a second one.
  const preparing = new Set();
  const watchOffsets = new Map(Object.entries(store.state.watchOffsets ?? {}));
  let local = { sessions: [], topics: [] };
  // The order the strip showed last, which an admin publishes as the circle's layout.
  let shownOrder = [];
  const repoNames = new Map();
  let lastError = null;
  let ticking = null;
  let pickingTiles = null;
  let tilesAt = 0;

  async function api(method, path, { body, raw, binary = false } = {}) {
    const headers = {};
    if (config.token) headers.authorization = `Bearer ${config.token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (raw) headers['content-type'] = 'application/octet-stream';
    const response = await fetch(`${config.server}/api/cloud/${path}`, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)), signal: AbortSignal.timeout(60_000) });
    if (binary && response.ok) return new Uint8Array(await response.arrayBuffer());
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(result.error ?? `roostmac.com answered ${response.status}`), { status: response.status });
    return result;
  }

  const signedIn = () => Boolean(config.token && config.user);
  const keyOf = (circleId) => config.circles[circleId]?.key ?? null;
  const me = () => config.user?.id ?? null;
  const memberName = (circle, userId) => circle?.members?.find((member) => member.id === userId)?.name ?? 'Someone';

  function inviteLink(circleId, invite) {
    return `${config.server}/join#${invite}.${keyOf(circleId)}`;
  }

  function parseInvite(link) {
    const match = /#([0-9a-f]+)\.([A-Za-z0-9_-]{43})$/.exec(String(link ?? '').trim());
    if (!match) throw Object.assign(new Error('That is not a Roost invite link.'), { status: 400 });
    return { invite: match[1], key: match[2] };
  }

  /** The circles a new session shares with: those of the longest folder rule that holds its folder. */
  function circlesForFolder(cwd) {
    const rule = config.rules
      .filter((candidate) => cwd && (cwd === candidate.prefix || cwd.startsWith(`${candidate.prefix.replace(/\/$/, '')}/`)))
      .sort((a, b) => b.prefix.length - a.prefix.length)[0];
    // A strip circle shows every session, whatever the folder.
    const strips = Object.keys(config.circles).filter((id) => config.circles[id].strip);
    return [...new Set([...(rule ? rule.circles.filter((id) => config.circles[id]) : []), ...strips])];
  }

  // Claude Desktop, T3 Code and Codex keep their sessions: Roost never stops or hands one over. The app's name, or undefined.
  const keptBy = (id) => KEEPERS[local.sessions.find((tile) => tile.id === id && !tile.remote)?.via];

  // A session without a folder, such as a claude.ai tab in the browser or a Claude Desktop or T3 Code session in the app's
  // own scratch folder, never goes to a circle, not even a strip circle.
  const unshareable = (id) => local.sessions.some((tile) => tile.id === id && !tile.remote && !tile.cwd);

  function shareOf(id, cwd) {
    if (unshareable(id)) return [];
    const saved = store.get(id);
    if (Array.isArray(saved.share)) return saved.share.filter((circleId) => config.circles[circleId]);
    const share = circlesForFolder(cwd);
    store.update(id, { share });
    return share;
  }

  // --- pull ---

  async function pull() {
    const since = Object.fromEntries([...circles].map(([id, circle]) => [id, circle.cursor]));
    const result = await api('GET', `sync?since=${encodeURIComponent(JSON.stringify(since))}`);
    const seen = new Set();
    for (const remote of result.circles) {
      seen.add(remote.id);
      const key = keyOf(remote.id);
      const circle = circles.get(remote.id) ?? { items: new Map(), cursor: 0 };
      Object.assign(circle, { id: remote.id, name: remote.name, role: remote.role, permission: remote.permission, billing: remote.billing ?? null, members: remote.members, handoffs: remote.handoffs, snapshots: remote.snapshots, cursor: remote.cursor });
      for (const item of remote.items) {
        const itemKey = `${item.kind}:${item.id}`;
        if (item.data === null || !key) {
          circle.items.delete(itemKey);
          continue;
        }
        try {
          circle.items.set(itemKey, { kind: item.kind, id: item.id, owner: item.owner, data: await unseal(key, item.data) });
        } catch {
          circle.items.delete(itemKey); // Sealed with another key: this Mac cannot read it.
        }
      }
      circles.set(remote.id, circle);
    }
    for (const id of [...circles.keys()]) if (!seen.has(id)) circles.delete(id);
    const opened = [];
    for (const suggestion of result.suggestions) {
      const key = keyOf(suggestion.circle);
      if (!key) continue;
      try {
        opened.push({ ...suggestion, text: (await unseal(key, suggestion.data)).text, fromName: memberName(circles.get(suggestion.circle), suggestion.from) });
      } catch {}
    }
    suggestions = opened;
    if (config.user && result.user.name !== config.user.name) config.user = result.user;
  }

  // --- publish ---

  /** Sends a sealed item when it changed. False when the item belongs to someone else in that circle. */
  async function put(circleId, kind, id, value) {
    const slot = `${circleId}:${kind}:${id}`;
    const plain = value === null ? null : JSON.stringify(value);
    const digest = plain === null ? null : hash(plain);
    if (published.has(slot) ? published.get(slot) === digest : digest === null) return !refused.has(slot);
    try {
      await api('PUT', `circles/${circleId}/items/${kind}/${id}`, { body: { data: value === null ? null : await seal(keyOf(circleId), value) } });
      published.set(slot, digest);
      refused.delete(slot);
      return true;
    } catch (error) {
      if (error.status !== 403 || kind !== 'session') throw error;
      // Someone else holds it: stop sending it. If this computer runs it as theirs, handoffs() stops that copy.
      published.set(slot, digest);
      refused.add(slot);
      return false;
    }
  }

  function tilePayload(tile, circleId, sharedTopics, ownHere) {
    return {
      v: 1,
      id: tile.id,
      title: hideSecrets(tile.title),
      folder: tile.folder,
      status: tile.awakeStatus,
      notes: hideSecrets(tile.notes),
      waiting: tile.waiting,
      team: tile.team,
      wip: tile.wip,
      emoji: tile.emoji,
      color: tile.color,
      lightColor: tile.lightColor,
      topic: tile.topic && sharedTopics.has(`${circleId}:${tile.topic}`) ? tile.topic : null,
      since: tile.since,
      live: !tile.parked,
      repo: tile.repo ?? null,
      // The Remote Control id, only for a circle where you are too on another machine: there it opens in your browser.
      bridge: ownHere && tile.rcUrl ? tile.rcUrl.split('/').pop() : null,
    };
  }

  /** Whether an account is you on another machine: one you marked as yours, by its user id, which a rename keeps. */
  const isMine = (userId) => config.mine.includes(userId) && userId !== me();

  async function publish() {
    const mine = local.sessions.filter((tile) => !tile.remote && tile.cwd && !store.get(tile.id).handedOff);
    // Your own topics, and the shared topics of others, that a circle may show a session in.
    const sharedTopics = new Set();
    for (const topic of local.topics) for (const circleId of topic.share ?? []) sharedTopics.add(`${circleId}:${topic.id}`);
    for (const [circleId, circle] of circles) for (const item of circle.items.values()) if (item.kind === 'topic') sharedTopics.add(`${circleId}:${item.id}`);

    for (const tile of mine) {
      if (tile.cwd && !repoNames.has(tile.cwd)) repoNames.set(tile.cwd, (await repoOf(tile.cwd).catch(() => null))?.name ?? null);
      // Without a repo a teammate gets no Take Over and Roost saves no backup: a Desktop or T3 session is never handed over.
      tile.repo = KEEPERS[tile.via] ? null : (repoNames.get(tile.cwd) ?? null);
    }
    for (const circleId of Object.keys(config.circles)) {
      if (!circles.has(circleId)) continue;
      const ownHere = (circles.get(circleId).members ?? []).some((member) => isMine(member.id));
      for (const tile of mine) {
        const shared = shareOf(tile.id, tile.cwd).includes(circleId);
        const ours = await put(circleId, 'session', tile.id, shared ? tilePayload(tile, circleId, sharedTopics, ownHere) : null);
        // The picture travels on its own, so a status change does not send it again.
        if (ours) await put(circleId, 'photo', tile.id, shared && tile.photo ? { v: 1, photo: tile.photo } : null);
        // Only a session the circle holds as this user's counts as published: handoffs() may stop it once it is not.
        if (shared && ours && !KEEPERS[tile.via]) store.update(tile.id, { publishedPid: tile.pid ?? store.get(tile.id).publishedPid ?? null });
      }
      for (const topic of local.topics.filter((candidate) => !candidate.remote)) {
        await put(circleId, 'topic', topic.id, (topic.share ?? []).includes(circleId) ? { v: 1, id: topic.id, name: topic.name } : null);
      }
      // A session that left your strip (it ended, or you quit it) and a topic you deleted leave the circle too;
      // a session stopped for a handoff stays until the taker claims it.
      const present = new Set([...mine.flatMap((tile) => [`session:${tile.id}`, `photo:${tile.id}`]), ...local.topics.map((topic) => `topic:${topic.id}`), ...(circles.get(circleId).handoffs ?? []).map((handoff) => `session:${handoff.session}`)]);
      for (const item of [...circles.get(circleId).items.values()]) {
        if (item.owner !== me() || !['session', 'topic', 'photo'].includes(item.kind) || present.has(`${item.kind}:${item.id}`)) continue;
        published.set(`${circleId}:${item.kind}:${item.id}`, 'gone');
        await put(circleId, item.kind, item.id, null);
      }
      const circle = circles.get(circleId);
      if (circle.role === 'admin') {
        const visible = new Set([...circle.items.values()].filter((item) => item.kind === 'session').map((item) => item.id));
        for (const tile of mine) if (shareOf(tile.id, tile.cwd).includes(circleId)) visible.add(tile.id);
        const ids = effectiveOrder(shownOrder, store.state.order, false).filter((id) => visible.has(id));
        await put(circleId, 'layout', 'layout', { v: 1, ids, by: me() });
      }
    }
  }

  // --- handoffs ---

  function markHandedOff(id, to) {
    if (store.get(id).handedOff) return;
    store.update(id, { handedOff: { to, at: Date.now() }, parked: null, share: [], publishedPid: null });
    for (const slot of [...published.keys()]) if (slot.endsWith(`:session:${id}`)) published.delete(slot);
    for (const slot of [...refused]) if (slot.endsWith(`:session:${id}`)) refused.delete(slot);
  }

  /** As the owner: someone asked for a session, or you hand it over. Stop it once idle, upload a fresh snapshot, say ready. */
  async function prepare(circleId, sessionId, { offerTo = null } = {}) {
    if (preparing.has(sessionId)) return;
    // Claude Desktop, T3 Code and Codex keep their sessions, and Roost cannot stop one there: it would run on in two places.
    const app = keptBy(sessionId);
    if (app) {
      await api('POST', `circles/${circleId}/handoffs/${sessionId}`, { body: { action: 'cancel' } }).catch(() => {});
      throw Object.assign(new Error(`A ${app} session cannot be handed over.`), { status: 409 });
    }
    const { live } = await actions.liveSessions();
    const running = live.find(({ id }) => id === sessionId);
    if (running && running.file.status !== 'idle') return 'busy'; // A turn finishes first; the next tick looks again.
    preparing.add(sessionId);
    try {
      const saved = store.get(sessionId);
      const tile = local.sessions.find((candidate) => candidate.id === sessionId);
      const cwd = running?.file.cwd ?? saved.parked?.cwd ?? tile?.cwd;
      if (!cwd) throw Object.assign(new Error('Roost does not know the folder of this session.'), { status: 409 });
      // Checked before the session stops: a session without a conversation has nothing to hand over.
      // The folder too: a stopped session no longer says which account it ran on.
      const projects = await projectsOf(sessionId);
      if (!(await stat(transcriptPath(projects, cwd, sessionId)).catch(() => null))) throw Object.assign(new Error('This session has no conversation yet, so there is nothing to hand over.'), { status: 409 });
      if (running) await actions.stopForHandoff(running);
      const snapshot = await buildSnapshot({ id: sessionId, cwd, projectsDir: projects, title: tile?.title ?? saved.seenTitle ?? '' });
      await api('PUT', `circles/${circleId}/snapshots/${sessionId}`, { raw: await sealBytes(keyOf(circleId), packSnapshot(snapshot)) });
      await api('POST', `circles/${circleId}/handoffs/${sessionId}`, { body: offerTo ? { action: 'offer', to: offerTo } : { action: 'ready' } });
    } catch (error) {
      log(`handoff ${sessionId}: ${error.message}`);
      await api('POST', `circles/${circleId}/handoffs/${sessionId}`, { body: { action: 'cancel' } }).catch(() => {});
      throw error;
    } finally {
      preparing.delete(sessionId);
    }
  }

  /** Finds this Mac's clone of a repo: the one you pointed at, or a folder Claude worked in with the same remote. */
  async function findClone(repoKeyValue) {
    const known = config.repos[repoKeyValue];
    if (known && (await stat(known).catch(() => null))) return known;
    for (const folder of await actions.historyFolders()) {
      const repo = await repoOf(folder).catch(() => null);
      if (repo?.key === repoKeyValue && !repo.root.includes('/.roost/worktrees/')) {
        config.repos[repoKeyValue] = repo.root;
        await save();
        return repo.root;
      }
    }
    return null;
  }

  /** As the taker: the snapshot is ready. Restore it in your own clone, resume the session, and claim it. */
  async function restore(circleId, handoff, { guard = false } = {}) {
    const sessionId = handoff.session;
    const job = takeovers.get(sessionId) ?? { circle: circleId };
    if (job.state === 'restoring') return;
    takeovers.set(sessionId, { ...job, state: 'restoring', error: null });
    try {
      // Claude already runs here and only the claim failed: claim again, never start a second copy.
      if (job.started) {
        await api('POST', `circles/${circleId}/handoffs/${sessionId}`, { body: { action: 'claim' } });
        takeovers.delete(sessionId);
        return;
      }
      const bytes = await api('GET', `circles/${circleId}/snapshots/${sessionId}`, { binary: true });
      const snapshot = unpackSnapshot(await openBytes(keyOf(circleId), bytes));
      const clone = await findClone(snapshot.repo.key);
      if (!clone) {
        takeovers.set(sessionId, { ...job, state: 'need-repo', repo: snapshot.repo, error: `Where is ${snapshot.repo.name} on this computer? Roost needs your clone of ${snapshot.repo.url}.` });
        return;
      }
      const { cwd } = await restoreSnapshot(snapshot, { clone, worktrees: join(home, 'worktrees'), projectsDir, guard });
      const circle = circles.get(circleId);
      const share = [...circles.values()].filter((other) => other.items.has(`session:${sessionId}`)).map((other) => other.id);
      store.update(sessionId, { share, handedOff: null, parked: null, publishedPid: null, title: store.get(sessionId).title || snapshot.title || undefined, takenFrom: { from: handoff.from, at: Date.now() } });
      watchOffsets.delete(sessionId);
      const from = memberName(circle, handoff.from);
      await actions.startClaude(cwd, sessionId, handoffPrompt({ from, oldCwd: snapshot.cwd, newCwd: cwd, stale: handoff.stale }));
      job.started = true;
      await api('POST', `circles/${circleId}/handoffs/${sessionId}`, { body: { action: 'claim' } });
      for (const slot of [...published.keys()]) if (slot.endsWith(`:session:${sessionId}`)) published.delete(slot);
      for (const slot of [...refused]) if (slot.endsWith(`:session:${sessionId}`)) refused.delete(slot);
      takeovers.delete(sessionId);
      await store.save();
    } catch (error) {
      log(`take over ${sessionId}: ${error.message}`);
      takeovers.set(sessionId, { ...job, state: 'failed', error: error.message });
    }
  }

  async function handoffs() {
    const { live } = await actions.liveSessions();
    for (const [circleId, circle] of circles) {
      for (const handoff of circle.handoffs ?? []) {
        if (handoff.from === me() && handoff.state === 'requested') await prepare(circleId, handoff.session).catch(() => {});
        if (handoff.to !== me()) continue;
        // A take-over this user asked for before Roost restarted: it goes on.
        if (!handoff.offered && !takeovers.has(handoff.session)) takeovers.set(handoff.session, { circle: circleId, state: 'waiting', error: null, startedAt: handoff.requestedAt });
        const job = takeovers.get(handoff.session);
        // Stuck until the user acts: Choose Your Clone, or Take Over Again.
        if (job?.state === 'need-repo' || job?.state === 'failed') continue;
        const asked = Boolean(job);
        // A session handed to this computer starts here unasked only from a trusted member: it runs their code and prompt.
        const trusted = handoff.offered && config.autoAccept && config.acceptFrom.includes(handoff.from);
        if (handoff.state === 'ready' && (asked || trusted)) await restore(circleId, handoff, { guard: !asked });
        if (handoff.state === 'requested' && asked && Date.now() - handoff.requestedAt > FORCE_AFTER_MS) {
          await api('POST', `circles/${circleId}/handoffs/${handoff.session}`, { body: { action: 'force' } }).catch(() => {});
        }
      }
      // A session of yours that someone else now holds.
      for (const item of circle.items.values()) {
        if (item.kind !== 'session' || item.owner === me()) continue;
        const saved = store.get(item.id);
        // Only a session this computer published and still holds; that survives a restart of Roost. Never Desktop's or T3's.
        if (!saved.publishedPid || saved.handedOff || keptBy(item.id)) continue;
        // Only the process this Mac published: the taker's resumed copy has the same session id.
        const running = live.find(({ id, file }) => id === item.id && file.pid === saved.publishedPid);
        if (running) await actions.stopForHandoff(running).catch((error) => log(`stop ${item.id}: ${error.message}`));
        markHandedOff(item.id, item.owner);
      }
    }
  }

  // --- watch ---

  /** The projects folder a session's conversation is in: the one of the account it runs on, else the default login's. */
  async function projectsOf(id) {
    return (await actions.projectsDir?.(id)) ?? projectsDir;
  }

  async function uploadTranscripts() {
    let changed = false;
    for (const tile of local.sessions.filter((candidate) => !candidate.remote && candidate.cwd && !store.get(candidate.id).handedOff)) {
      const share = shareOf(tile.id, tile.cwd).filter((circleId) => circles.has(circleId) && config.circles[circleId].transcripts !== false);
      if (!share.length) continue;
      const path = transcriptPath(await projectsOf(tile.id), tile.cwd, tile.id);
      const info = await stat(path).catch(() => null);
      if (!info) continue;
      const offsets = watchOffsets.get(tile.id) ?? {};
      for (const circleId of share) {
        const fresh = offsets[circleId] === undefined;
        const start = fresh ? 0 : offsets[circleId];
        if (start >= info.size) continue;
        const read = await readWatchEntries(path, start, info.size);
        if (read.end === start) continue;
        const entries = fresh ? read.entries.slice(-WATCH_FIRST_ENTRIES) : read.entries;
        const chunks = [];
        let current = [];
        for (const entry of entries) {
          current.push(entry);
          if (JSON.stringify(current).length > CHUNK_MAX) {
            chunks.push(current);
            current = [];
          }
        }
        if (current.length) chunks.push(current);
        for (let index = 0; index < chunks.length; index += 20) {
          const sealed = await Promise.all(chunks.slice(index, index + 20).map((chunk) => seal(keyOf(circleId), chunk)));
          await api('POST', `circles/${circleId}/transcripts/${tile.id}`, { body: { chunks: sealed, reset: fresh && index === 0 } });
        }
        if (fresh && !chunks.length) await api('POST', `circles/${circleId}/transcripts/${tile.id}`, { body: { chunks: [await seal(keyOf(circleId), [])], reset: true } });
        offsets[circleId] = read.end;
        changed = true;
      }
      watchOffsets.set(tile.id, offsets);
    }
    if (changed) store.state.watchOffsets = Object.fromEntries(watchOffsets);
  }

  /**
   * Saves one idle shared session that changed since its last copy, sealed, for each circle where someone can take it
   * over. That copy is what a teammate takes over while this computer sleeps or is off.
   */
  async function backups() {
    for (const tile of local.sessions) {
      if (tile.remote || KEEPERS[tile.via] || !tile.cwd || !tile.repo || tile.awakeStatus === 'working' || tile.status === 'working') continue;
      const saved = store.get(tile.id);
      if (saved.handedOff || preparing.has(tile.id) || Date.now() - (saved.backup?.at ?? 0) < BACKUP_EVERY_MS) continue;
      const circleIds = shareOf(tile.id, tile.cwd).filter((id) => circles.get(id)?.members?.some((member) => member.id !== me() && member.permission === 'takeover'));
      if (!circleIds.length) continue;
      const projects = await projectsOf(tile.id);
      const info = await stat(transcriptPath(projects, tile.cwd, tile.id)).catch(() => null);
      if (!info || saved.backup?.mtime === info.mtimeMs) continue;
      try {
        const packed = packSnapshot(await buildSnapshot({ id: tile.id, cwd: tile.cwd, projectsDir: projects, title: tile.title }));
        // Too large to save: not sent, and not tried again until the conversation changes.
        if (packed.length > SNAPSHOT_MAX) log(`backup ${tile.id}: larger than 25 MB, so it is not saved.`);
        else for (const circleId of circleIds) await api('PUT', `circles/${circleId}/snapshots/${tile.id}`, { raw: await sealBytes(keyOf(circleId), packed) });
        store.update(tile.id, { backup: { at: Date.now(), mtime: info.mtimeMs } });
      } catch (error) {
        log(`backup ${tile.id}: ${error.message}`);
        store.update(tile.id, { backup: { at: Date.now(), mtime: saved.backup?.mtime ?? null } });
      }
      return; // One a tick: a big repo takes a while to bundle.
    }
  }

  // --- the loop ---

  async function tick() {
    if (!signedIn()) return;
    // Its own loop: a slow picture download never holds up the circles.
    if (!pickingTiles && config.mcp && !(Date.now() - tilesAt < TILES_EVERY_MS)) {
      tilesAt = Date.now();
      pickingTiles = pickTiles()
        .catch((error) => log(`connector: ${error.message}`))
        .finally(() => (pickingTiles = null));
    }
    if (ticking) return ticking;
    ticking = (async () => {
      try {
        await pull();
        await handoffs();
        await publish();
        await uploadTranscripts();
        await backups();
        await store.save();
        lastError = null;
      } catch (error) {
        // Once, not every tick: an ended trial would fill the log.
        if (lastError !== error.message) log(`cloud: ${error.message}`);
        lastError = error.message;
      }
    })().finally(() => (ticking = null));
    return ticking;
  }

  // --- the Roost connector ---

  /**
   * Picks up the tiles that chats and cloud sessions set, and acks them on the next pick-up, once they are saved. A
   * lost answer comes again, and applying it twice does no harm.
   */
  async function pickTiles() {
    const { tiles, cursor } = await api('GET', `tiles?ack=${config.mcpCursor}`);
    // Disconnected while this pick-up ran: nothing more lands.
    if (!Array.isArray(tiles) || !config.mcp) return;
    await actions.applyTiles(tiles);
    if (Number.isSafeInteger(cursor) && cursor !== config.mcpCursor) {
      config.mcpCursor = cursor;
      await save();
    }
  }

  /** What asks to connect: { client, redirectHost, approved, expiresAt }. */
  async function mcpRequest(request) {
    if (!signedIn()) throw Object.assign(new Error('Not signed in.'), { status: 401 });
    return api('POST', 'mcp/request', { body: { request } });
  }

  /**
   * Approves a sign-in for this user. Returns the continue URL, which carries a one-time secret: it goes to the browser
   * in a redirect, and is never logged, shown or kept.
   */
  async function mcpApprove(request) {
    if (!signedIn()) throw Object.assign(new Error('Not signed in.'), { status: 401 });
    const result = await api('POST', 'mcp/approve', { body: { request } });
    const next = typeof result.continue === 'string' ? result.continue : '';
    if (!next.startsWith(`${config.server}/mcp/authorize/continue?`)) throw Object.assign(new Error(`${config.server} sent an answer Roost does not know.`), { status: 502 });
    if (!config.mcp) {
      config.mcp = true;
      await save();
    }
    return next;
  }

  /** Ends every sign-in of the connector for this user. The server drops its tiles from the strip. */
  async function mcpDisconnect() {
    if (!signedIn()) throw Object.assign(new Error('Sign in first.'), { status: 409 });
    await api('DELETE', 'mcp/tokens');
    config.mcp = false;
    await save();
    return status();
  }

  // --- what the strip shows ---

  function layoutIds() {
    for (const circle of circles.values()) {
      if (circle.role === 'admin') continue;
      const layout = circle.items.get('layout:layout');
      if (layout?.data?.ids?.length) return layout.data.ids;
    }
    return [];
  }

  function remoteTiles() {
    const tiles = new Map();
    const name = config.user?.name ?? '';
    const localIds = new Set(local.sessions.map((tile) => tile.id));
    const hidden = new Set(store.state.hidden ?? []);
    for (const circle of circles.values()) {
      for (const item of circle.items.values()) {
        if (item.kind !== 'session' || item.owner === me() || tiles.has(item.id) || localIds.has(item.id) || hidden.has(item.id)) continue;
        const data = item.data;
        const handoff = (circle.handoffs ?? []).find((candidate) => candidate.session === item.id);
        const offered = Boolean(handoff && handoff.to === me() && handoff.offered);
        const job = takeovers.get(item.id);
        const waiting = waitingForPerson(data.notes, name) + (offered ? 1 : 0) + (job?.state === 'need-repo' || job?.state === 'failed' ? 1 : 0);
        const ownerName = memberName(circle, item.owner);
        const stuck = job?.state === 'need-repo' || job?.state === 'failed';
        const status = stuck ? 'needs-me' : job ? 'working' : waiting > 0 ? 'needs-me' : ['working', 'wip', 'shell'].includes(data.status) ? data.status : 'quiet';
        const snapshot = (circle.snapshots ?? []).find((candidate) => candidate.session === item.id);
        // Your own session on another machine opens in your browser while Remote Control is on there.
        const ownerMember = circle.members?.find((member) => member.id === item.owner);
        const own = isMine(item.owner) && data.live !== false;
        const rcUrl = own ? remoteControlUrl(data.bridge) : null;
        const machine = ownerMember?.bot ? ownerName : 'your other Mac';
        tiles.set(item.id, {
          id: item.id,
          pid: null,
          title: data.title ?? item.id.slice(0, 8),
          autoTitle: '',
          folder: data.folder ?? '',
          status,
          awakeStatus: status,
          wip: job ? (job.state === 'need-repo' || job.state === 'failed' ? job.error : `Taking over from ${ownerName}…`) : data.wip ?? null,
          wipAt: null,
          rawStatus: data.status,
          waitingFor: null,
          since: data.since ?? null,
          openedAt: null,
          snoozeUntil: null,
          snoozeRules: [],
          emoji: data.emoji ?? '💬',
          photo: circle.items.get(`photo:${item.id}`)?.data?.photo ?? null,
          color: data.color ?? null,
          lightColor: data.lightColor ?? null,
          pictureSet: true,
          notes: data.notes ?? null,
          waiting,
          team: 0,
          waitingOthers: data.waiting ?? 0,
          deadlines: [],
          deadline: null,
          agentName: null,
          notesAt: null,
          topic: store.get(item.id).topic ?? data.topic ?? null,
          screenName: null,
          parked: false,
          openable: true,
          front: null,
          remote: true,
          circle: circle.id,
          owner: {
            id: item.owner,
            name: ownerName,
            initials: initials(ownerName),
            photo: ownerMember?.photo ?? null,
            mine: isMine(item.owner),
            // A server or an account under your name: the tile offers "This Is Me on Another Machine".
            maybeMine: !isMine(item.owner) && Boolean(ownerMember?.bot || samePerson(ownerName, config.user?.name)),
          },
          canTakeOver: circle.permission === 'takeover' && Boolean(data.repo),
          live: data.live !== false,
          handoff: handoff ? { state: handoff.state, toMe: handoff.to === me(), offered: handoff.offered, by: memberName(circle, handoff.to) } : null,
          takeover: job ? { state: job.state, error: job.error, repo: job.repo?.url ?? null } : null,
          snapshotAt: snapshot?.at ?? null,
          rcUrl,
          // Why a click opens Watch and not the session itself.
          rcOff: own && !rcUrl ? `Remote Control is off on ${machine}.` : null,
        });
      }
    }
    return tiles;
  }

  /** Adds the circles' sessions and topics to the strip, and what the circles ask of your own sessions. */
  function decorate({ sessions, topics, order }) {
    local = { sessions, topics: topics.map((topic) => ({ ...topic })) };
    if (!signedIn()) return { sessions, topics, order };
    const topicIds = new Set(topics.map((topic) => topic.id));
    const remoteTopics = [];
    const collapsed = store.state.remoteTopics ?? {};
    for (const circle of circles.values()) {
      for (const item of circle.items.values()) {
        if (item.kind !== 'topic' || topicIds.has(item.id) || (store.state.hidden ?? []).includes(item.id)) continue;
        topicIds.add(item.id);
        const ownerName = memberName(circle, item.owner);
        remoteTopics.push({ id: item.id, name: item.data.name, collapsed: collapsed[item.id]?.collapsed ?? false, remote: true, owner: { id: item.owner, name: ownerName, initials: initials(ownerName) } });
      }
    }
    const remote = [...remoteTiles().values()].map((tile) => ({ ...tile, topic: topicIds.has(tile.topic) ? tile.topic : null }));
    const own = sessions.map((tile) => {
      const mine = suggestions.filter((suggestion) => suggestion.session === tile.id).map(({ id, fromName, text, at }) => ({ id, from: fromName, text, at }));
      const asking = [...circles.values()].flatMap((circle) => (circle.handoffs ?? []).filter((handoff) => handoff.session === tile.id).map((handoff) => ({ ...handoff, by: memberName(circle, handoff.to) })))[0];
      return {
        ...tile,
        share: shareOf(tile.id, tile.cwd),
        suggestions: mine,
        waiting: tile.waiting + mine.length,
        status: mine.length && tile.status !== 'snoozed' && tile.status !== 'working' ? 'needs-me' : tile.status,
        handoff: asking ? { state: asking.state, toMe: false, offered: asking.offered, by: asking.by } : null,
      };
    });
    const view = config.view;
    const shown = view === 'mine' ? [] : view === 'mine-waiting' ? remote.filter((tile) => tile.waiting > 0) : remote;
    const ranked = effectiveOrder(order, layoutIds(), config.follow);
    const rank = new Map(ranked.map((id, index) => [id, index]));
    const all = [...own, ...shown].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
    shownOrder = all.map((tile) => tile.id);
    const usedTopics = new Set(shown.map((tile) => tile.topic));
    const sharedTopics = topics.map((topic) => ({ ...topic, share: (topic.share ?? []).filter((id) => config.circles[id]) }));
    return { sessions: all, topics: [...sharedTopics, ...(view === 'mine' ? [] : remoteTopics.filter((topic) => usedTopics.has(topic.id)))], order };
  }

  // --- actions from the strip ---

  async function signUp(name, { bot = false } = {}) {
    const result = await api('POST', 'users', { body: { name, bot } });
    config.user = result.user;
    config.token = result.token;
    await save();
    return status();
  }

  async function createCircle(name) {
    if (!signedIn()) throw Object.assign(new Error('Sign in first.'), { status: 409 });
    const { circle } = await api('POST', 'circles', { body: { name } });
    config.circles[circle.id] = { key: newKey(), name: circle.name };
    await save();
    await tick();
    return { circle, link: await invite(circle.id, 'takeover') };
  }

  async function invite(circleId, permission) {
    if (!keyOf(circleId)) throw Object.assign(new Error('This Mac does not have the key of that circle.'), { status: 404 });
    const result = await api('POST', `circles/${circleId}/invites`, { body: { permission } });
    return inviteLink(circleId, result.invite);
  }

  /** Joins a circle. `mine`: the one who sent the invite is you, such as on your own server. */
  async function joinCircle(link, { mine = false } = {}) {
    const { invite: token, key } = parseInvite(link);
    const { circle, by } = await api('POST', 'join', { body: { invite: token } });
    config.circles[circle.id] = { key, name: circle.name };
    // The one who sent the invite is the first person a host takes sessions from without asking.
    if (by && !config.acceptFrom.includes(by)) config.acceptFrom.push(by);
    if (mine && by && !config.mine.includes(by)) config.mine.push(by);
    config.follow = true;
    await save();
    await tick();
    return circle;
  }

  /** Your whole strip, read-only, in one circle of your own: every session shares with it, without transcripts. */
  async function shareStrip() {
    if (!signedIn()) throw Object.assign(new Error('Sign in first.'), { status: 409 });
    let circleId = Object.keys(config.circles).find((id) => config.circles[id].strip);
    if (!circleId) {
      const { circle } = await api('POST', 'circles', { body: { name: `${config.user.name}'s strip` } });
      circleId = circle.id;
      config.circles[circleId] = { key: newKey(), name: circle.name, strip: true, transcripts: false };
    }
    for (const tile of local.sessions) {
      if (tile.remote || !tile.cwd || store.get(tile.id).handedOff) continue;
      const share = shareOf(tile.id, tile.cwd);
      if (!share.includes(circleId)) store.update(tile.id, { share: [...share, circleId] });
    }
    await save();
    await tick();
    return { circle: circleId, link: await invite(circleId, 'watch') };
  }

  /** Whether Watch shows the conversations of your sessions in a circle. Off clears what the circle already has. */
  async function setTranscripts(circleId, on) {
    if (!config.circles[circleId]) throw Object.assign(new Error('Unknown circle.'), { status: 404 });
    config.circles[circleId].transcripts = on;
    for (const offsets of watchOffsets.values()) delete offsets[circleId];
    if (!on) {
      for (const tile of local.sessions) {
        if (tile.remote || !shareOf(tile.id, tile.cwd).includes(circleId)) continue;
        await api('POST', `circles/${circleId}/transcripts/${tile.id}`, { body: { chunks: [await seal(keyOf(circleId), [])], reset: true } }).catch(() => {});
      }
    }
    await save();
    return status();
  }

  async function removeMember(circleId, userId) {
    await api('DELETE', `circles/${circleId}/members/${userId}`);
    await tick();
    return status();
  }

  /** A Stripe page for the circle's plan: checkout to subscribe, or the portal to manage it. */
  async function billing(circleId, page, interval) {
    const { url } = await api('POST', `circles/${circleId}/billing/${page}`, { body: { interval } });
    return url;
  }

  async function leave(circleId) {
    await api('DELETE', `circles/${circleId}/members/${me()}`);
    delete config.circles[circleId];
    circles.delete(circleId);
    await save();
  }

  async function setMember(circleId, userId, fields) {
    return api('PATCH', `circles/${circleId}/members/${userId}`, { body: fields });
  }

  /** Who is in a circle already, from its invite link, before joining it. */
  async function previewInvite(link) {
    return api('POST', 'invite', { body: { invite: parseInvite(link).invite } });
  }

  /** Your name in the circles. */
  async function setName(name) {
    if (!signedIn()) throw Object.assign(new Error('Sign in first.'), { status: 409 });
    config.user = (await api('PATCH', 'me', { body: { name } })).user;
    await save();
    await tick();
    return status();
  }

  /** Your picture in the circles: a small image data URL, or an emoji. */
  async function setPhoto(photo) {
    if (!signedIn()) throw Object.assign(new Error('Sign in first.'), { status: 409 });
    config.user = (await api('PATCH', 'me', { body: { photo } })).user;
    await save();
    await tick();
    return status();
  }

  async function setSettings(patch) {
    if ('view' in patch) {
      if (!VIEWS.has(patch.view)) throw Object.assign(new Error('Bad view'), { status: 400 });
      config.view = patch.view;
    }
    if ('follow' in patch) config.follow = patch.follow === true;
    if ('autoAccept' in patch) config.autoAccept = patch.autoAccept === true;
    if ('acceptFrom' in patch) {
      if (!Array.isArray(patch.acceptFrom) || patch.acceptFrom.some((id) => typeof id !== 'string')) throw Object.assign(new Error('Bad acceptFrom'), { status: 400 });
      config.acceptFrom = [...new Set(patch.acceptFrom)];
    }
    // The accounts that are you on another machine: their Remote Control sessions open in your browser.
    if ('mine' in patch) {
      if (!Array.isArray(patch.mine) || patch.mine.some((id) => typeof id !== 'string')) throw Object.assign(new Error('Bad mine'), { status: 400 });
      config.mine = [...new Set(patch.mine)];
    }
    if (patch.unhide === true) {
      store.state.hidden = [];
      await store.save();
    }
    if ('rules' in patch) {
      if (!Array.isArray(patch.rules) || patch.rules.some((rule) => typeof rule?.prefix !== 'string' || !rule.prefix.startsWith('/') || !Array.isArray(rule.circles))) throw Object.assign(new Error('Bad rules'), { status: 400 });
      config.rules = patch.rules.map((rule) => ({ prefix: rule.prefix.replace(/\/+$/, '') || '/', circles: rule.circles.filter((id) => typeof id === 'string') }));
    }
    if ('repo' in patch) {
      if (typeof patch.repo?.path !== 'string') throw Object.assign(new Error('Bad repo'), { status: 400 });
      const repo = await repoOf(patch.repo.path);
      if (!repo) throw Object.assign(new Error('That folder is not a git repo with a remote.'), { status: 400 });
      config.repos[repo.key] = repo.root;
      for (const [id, job] of takeovers) if (job.state === 'need-repo' && job.repo?.key === repo.key) takeovers.set(id, { ...job, state: 'waiting', error: null });
    }
    await save();
    return status();
  }

  /** Sets the circles of a folder rule: what new sessions in that folder share with. */
  async function setFolderRule(prefix, circleIds) {
    const rules = config.rules.filter((rule) => rule.prefix !== prefix.replace(/\/+$/, ''));
    if (circleIds.length) rules.push({ prefix, circles: circleIds });
    return setSettings({ rules });
  }

  async function takeOver(sessionId) {
    const tile = remoteTiles().get(sessionId);
    if (!tile) throw Object.assign(new Error('This session is not shared with you.'), { status: 404 });
    if (!tile.canTakeOver) throw Object.assign(new Error('You can watch this session, not take it over.'), { status: 403 });
    if (tile.handoff && !tile.handoff.toMe) throw Object.assign(new Error(`${tile.handoff.by} is taking this session over.`), { status: 409 });
    const previous = takeovers.get(sessionId);
    takeovers.set(sessionId, { circle: tile.circle, state: 'waiting', error: null, startedAt: Date.now(), started: previous?.started ?? false });
    // An offer, or an earlier request, is already there: the next tick restores it once it is ready.
    const result = tile.handoff ? { state: tile.handoff.state } : await api('POST', `circles/${tile.circle}/handoffs/${sessionId}`, { body: { action: 'request' } });
    tick();
    return result;
  }

  async function cancelTakeOver(sessionId) {
    const circleId = takeovers.get(sessionId)?.circle ?? remoteTiles().get(sessionId)?.circle;
    takeovers.delete(sessionId);
    if (circleId) await api('POST', `circles/${circleId}/handoffs/${sessionId}`, { body: { action: 'cancel' } }).catch(() => {});
  }

  async function handTo(sessionId, userId) {
    const circleId = shareOf(sessionId, store.get(sessionId).parked?.cwd).find((id) => circles.get(id)?.members?.some((member) => member.id === userId && member.permission === 'takeover'));
    if (!circleId) throw Object.assign(new Error('Share the session with a circle of that member first.'), { status: 409 });
    await publish();
    if ((await prepare(circleId, sessionId, { offerTo: userId })) === 'busy') {
      throw Object.assign(new Error('Claude is working in this session. Hand it over once this turn ends.'), { status: 409 });
    }
    return { ok: true };
  }

  async function suggest(sessionId, text) {
    const tile = remoteTiles().get(sessionId);
    if (!tile) throw Object.assign(new Error('This session is not shared with you.'), { status: 404 });
    if (typeof text !== 'string' || !text.trim() || text.length > 4000) throw Object.assign(new Error('Bad text'), { status: 400 });
    await api('POST', `circles/${tile.circle}/suggestions/${sessionId}`, { body: { data: await seal(keyOf(tile.circle), { text: text.trim() }) } });
    return { ok: true };
  }

  /** Sends a suggestion into its session, as if you typed it; or drops it. */
  async function answerSuggestion(suggestionId, send) {
    const suggestion = suggestions.find((candidate) => candidate.id === suggestionId);
    if (!suggestion) throw Object.assign(new Error('Unknown suggestion'), { status: 404 });
    if (send) await actions.sendText(suggestion.session, suggestion.text);
    await api('POST', `suggestions/${suggestionId}/done`);
    suggestions = suggestions.filter((candidate) => candidate.id !== suggestionId);
    return { ok: true };
  }

  function watchLink(sessionId) {
    const tile = remoteTiles().get(sessionId);
    const circleId = tile?.circle ?? shareOf(sessionId, store.get(sessionId).parked?.cwd)[0];
    if (!circleId || !keyOf(circleId)) throw Object.assign(new Error('This session is not shared.'), { status: 404 });
    return `${config.server}/watch#c=${circleId}&s=${sessionId}&k=${keyOf(circleId)}&t=${config.token}`;
  }

  function status() {
    return {
      signedIn: signedIn(),
      server: config.server,
      user: config.user,
      circles: [...circles.values()].map(({ id, name, role, permission, billing, members }) => ({ id, name, role, permission, billing, members, transcripts: config.circles[id]?.transcripts !== false, strip: Boolean(config.circles[id]?.strip) })),
      known: Object.entries(config.circles).map(([id, circle]) => ({ id, name: circle.name })),
      rules: config.rules,
      repos: config.repos,
      view: config.view,
      follow: config.follow,
      followName: (() => {
        for (const circle of circles.values()) {
          const by = circle.role !== 'admin' && circle.items.get('layout:layout')?.data?.by;
          if (by) return memberName(circle, by);
        }
        return null;
      })(),
      autoAccept: config.autoAccept,
      acceptFrom: config.acceptFrom.map((id) => ({ id, name: [...circles.values()].map((circle) => circle.members?.find((member) => member.id === id)?.name).find(Boolean) ?? id })),
      mine: config.mine.map((id) => ({ id, name: [...circles.values()].map((circle) => circle.members?.find((member) => member.id === id)?.name).find(Boolean) ?? id })),
      members: [...new Map([...circles.values()].flatMap((circle) => circle.members ?? []).map((member) => [member.id, member.name])).entries()].map(([id, name]) => ({ id, name })),
      hidden: (store.state.hidden ?? []).length,
      // The Roost connector: on once approved here; the URL to add in claude.ai, Settings > Connectors.
      mcp: config.mcp,
      connector: `${config.server}/mcp`,
      error: lastError,
    };
  }

  const remoteIds = () => [...remoteTiles().keys()];

  /** Your sessions on other machines that have Remote Control on: session id -> its Remote Control id. */
  const remoteBridges = () => new Map([...remoteTiles().values()].filter((tile) => tile.rcUrl).map((tile) => [tile.id, tile.rcUrl.split('/').pop()]));

  return { tick, decorate, status, signUp, previewInvite, setName, setPhoto, createCircle, shareStrip, setTranscripts, removeMember, invite, billing, join: joinCircle, leave, setMember, setSettings, setFolderRule, takeOver, cancelTakeOver, handTo, suggest, answerSuggestion, watchLink, remoteIds, remoteBridges, signedIn, circlesForFolder, mcpRequest, mcpApprove, mcpDisconnect };
}
