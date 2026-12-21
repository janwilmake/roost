// The Roost cloud API under /api/cloud: accounts, circles, invites, and what each circle shares.
// Every shared value arrives encrypted with the circle's key, so the server stores and relays it without reading it.
// Bindings: DB (D1) for the rows, SNAPSHOTS (KV) for the take-over snapshots. Billing: ./billing.js.
import { billingOf, checkout, isLocked, portal, SHARERS, syncSeats, TRIAL_MS, webhook } from './billing.js';

const ONLINE_MS = 45_000;
const FORCE_AFTER_MS = 120_000;
const INVITE_MS = 7 * 24 * 3600_000;
const SEEN_EVERY_MS = 20_000;
const TRANSCRIPT_KEEP = 400;
const LIMITS = { name: 60, photo: 80_000, item: 200_000, chunk: 300_000, chunks: 20, suggestion: 20_000, snapshot: 25 * 1024 * 1024 };
const KINDS = new Set(['session', 'topic', 'layout', 'photo']);
const ID = /^[\w-]{1,64}$/;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const fail = (status, message) => {
  throw new HttpError(status, message);
};

export async function sha256(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function randomToken() {
  return [...crypto.getRandomValues(new Uint8Array(24))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** A member's picture: a PNG, JPEG or WebP data URL, or a short emoji; null clears it. */
function cleanPhoto(photo) {
  if (photo === null) return null;
  if (typeof photo === 'string' && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(photo) && photo.length <= LIMITS.photo) return photo;
  if (typeof photo === 'string' && photo.trim() && [...photo.trim()].length <= 4 && !/[<>"'&]/.test(photo)) return photo.trim();
  fail(400, 'A picture is a PNG, JPEG or WebP under 60 KB, or an emoji.');
}

function cleanName(name) {
  const clean = typeof name === 'string' ? name.trim() : '';
  if (!clean || clean.length > LIMITS.name) fail(400, 'A name has 1 to 60 characters.');
  return clean;
}

async function body(request) {
  try {
    return await request.json();
  } catch {
    fail(400, 'Expected JSON.');
  }
}

export async function handleCloud(request, env, url) {
  try {
    return await route(request, env, url);
  } catch (error) {
    if (error instanceof HttpError || Number.isInteger(error.status)) return json({ error: error.message }, error.status);
    console.error(error);
    return json({ error: 'The request failed.' }, 500);
  }
}

async function route(request, env, url) {
  const db = env.DB;
  const parts = url.pathname.replace(/^\/api\/cloud\/?/, '').split('/').filter(Boolean);
  const method = request.method;
  if (parts.some((part) => !ID.test(part))) fail(404, 'Not found');

  if (method === 'POST' && parts.join('/') === 'users') {
    const input = await body(request);
    const id = crypto.randomUUID();
    const secret = randomToken();
    const now = Date.now();
    const user = { id, name: cleanName(input.name), bot: input.bot === true };
    await db.prepare('INSERT INTO users (id, name, token_hash, bot, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?)').bind(id, user.name, await sha256(secret), user.bot ? 1 : 0, now, now).run();
    return json({ user, token: `${id}.${secret}` });
  }

  // Whoever holds the link may join, so they may see what they join first.
  if (method === 'POST' && parts.join('/') === 'stripe') return json(await webhook(request, env, db));

  if (method === 'POST' && parts.join('/') === 'invite') {
    const invite = await activeInvite(db, (await body(request)).invite);
    const circle = await db.prepare('SELECT name FROM circles WHERE id = ?').bind(invite.circle_id).first();
    const members = await membersOf(db, invite.circle_id);
    const by = members.find((member) => member.id === invite.created_by);
    return json({
      circle: { name: circle.name },
      by: by ? { name: by.name, photo: by.photo } : null,
      members: members.map(({ name, photo, bot }) => ({ name, photo, bot })),
      permission: invite.permission,
      expiresAt: invite.expires_at,
    });
  }

  const me = await authenticate(request, db);
  const [first, circleId, sub, subId, action] = parts;

  if (first === 'me' && parts.length === 1) {
    if (method === 'PATCH') {
      const input = await body(request);
      if ('name' in input) {
        me.name = cleanName(input.name);
        await db.prepare('UPDATE users SET name = ? WHERE id = ?').bind(me.name, me.id).run();
      }
      if ('photo' in input) {
        me.photo = cleanPhoto(input.photo);
        await db.prepare('UPDATE users SET photo = ? WHERE id = ?').bind(me.photo, me.id).run();
      }
    }
    return json({ user: publicUser(me), circles: await circlesOf(db, me.id, env) });
  }

  if (first === 'join' && method === 'POST') {
    const invite = await activeInvite(db, (await body(request)).invite);
    const existing = await membership(db, invite.circle_id, me.id);
    if (!existing) {
      await db.prepare('INSERT INTO members (circle_id, user_id, role, permission, joined_at) VALUES (?, ?, ?, ?, ?)').bind(invite.circle_id, me.id, 'member', invite.permission, Date.now()).run();
      await syncSeats(env, db, invite.circle_id);
    }
    const circle = (await circlesOf(db, me.id, env)).find((candidate) => candidate.id === invite.circle_id);
    return json({ circle, by: invite.created_by });
  }

  if (first === 'sync' && method === 'GET') return json(await sync(db, me, url, env));

  if (first === 'suggestions' && circleId && sub === 'done' && method === 'POST') {
    await db.prepare('DELETE FROM suggestions WHERE id = ? AND to_user = ?').bind(circleId, me.id).run();
    return json({ ok: true });
  }

  if (first !== 'circles') fail(404, 'Not found');

  if (!circleId) {
    if (method !== 'POST') fail(404, 'Not found');
    const input = await body(request);
    const id = crypto.randomUUID();
    const now = Date.now();
    await db.batch([
      db.prepare('INSERT INTO circles (id, name, created_by, created_at, trial_ends_at) VALUES (?, ?, ?, ?, 0)').bind(id, cleanName(input.name), me.id, now),
      db.prepare('INSERT INTO members (circle_id, user_id, role, permission, joined_at) VALUES (?, ?, ?, ?, ?)').bind(id, me.id, 'admin', 'takeover', now),
    ]);
    return json({ circle: (await circlesOf(db, me.id, env)).find((circle) => circle.id === id) });
  }

  const member = await membership(db, circleId, me.id);
  if (!member) fail(404, 'Not found');
  const isAdmin = member.role === 'admin';
  const circle = await db.prepare(`SELECT c.*, ${SHARERS} FROM circles c WHERE c.id = ?`).bind(circleId).first();

  if (sub === 'billing' && method === 'POST' && (subId === 'checkout' || subId === 'portal')) {
    if (!isAdmin) fail(403, 'Only an admin of the circle manages its plan.');
    const origin = new URL(request.url).origin;
    return json({ url: subId === 'checkout' ? await checkout(env, db, circle, origin, (await body(request)).interval) : await portal(env, circle, origin) });
  }
  // A locked circle keeps its members, so they can leave, stop sharing or subscribe, and shares nothing else.
  const LOCKED = 'The free trial of this circle has ended. An admin can subscribe on roostmac.com/app.';
  if (isLocked(env, circle) && sub !== 'members' && sub !== 'items') fail(402, LOCKED);

  if (sub === 'invites' && method === 'POST') {
    if (!isAdmin) fail(403, 'Only an admin of the circle can invite.');
    const input = await body(request);
    const permission = input.permission === 'watch' ? 'watch' : 'takeover';
    const token = randomToken();
    await db.prepare('INSERT INTO invites (token_hash, circle_id, permission, created_by, expires_at) VALUES (?, ?, ?, ?, ?)').bind(await sha256(token), circleId, permission, me.id, Date.now() + INVITE_MS).run();
    return json({ invite: token, permission });
  }

  if (sub === 'members') {
    if (!subId && method === 'GET') return json({ members: await membersOf(db, circleId) });
    if (!subId) fail(404, 'Not found');
    if (method === 'DELETE') {
      if (!isAdmin && subId !== me.id) fail(403, 'Only an admin can remove someone else.');
      // What the member shared leaves the circle with them: tiles, transcripts, snapshots and take-overs.
      const copies = (await db.prepare('SELECT session_id FROM snapshots WHERE circle_id = ? AND owner_id = ?').bind(circleId, subId).all()).results;
      await db.batch([
        db.prepare("DELETE FROM transcripts WHERE circle_id = ? AND session_id IN (SELECT id FROM items WHERE circle_id = ? AND owner_id = ? AND kind = 'session')").bind(circleId, circleId, subId),
        db.prepare('DELETE FROM snapshots WHERE circle_id = ? AND owner_id = ?').bind(circleId, subId),
        db.prepare('DELETE FROM handoffs WHERE circle_id = ? AND (from_user = ? OR to_user = ?)').bind(circleId, subId, subId),
        db.prepare('DELETE FROM suggestions WHERE circle_id = ? AND (from_user = ? OR to_user = ?)').bind(circleId, subId, subId),
        db.prepare(BUMP_SEQ),
        db.prepare(`UPDATE items SET data = NULL, seq = ${SEQ}, updated_at = ? WHERE circle_id = ? AND owner_id = ? AND data IS NOT NULL`).bind(Date.now(), circleId, subId),
        db.prepare('DELETE FROM members WHERE circle_id = ? AND user_id = ?').bind(circleId, subId),
      ]);
      await Promise.all(copies.map((copy) => env.SNAPSHOTS.delete(`snap:${circleId}:${copy.session_id}`)));
      await syncSeats(env, db, circleId);
      return json({ ok: true });
    }
    if (method === 'PATCH') {
      if (!isAdmin) fail(403, 'Only an admin can change a member.');
      const input = await body(request);
      const target = await membership(db, circleId, subId);
      if (!target) fail(404, 'Not found');
      const permission = input.permission === 'watch' || input.permission === 'takeover' ? input.permission : target.permission;
      const role = input.role === 'admin' || input.role === 'member' ? input.role : target.role;
      await db.prepare('UPDATE members SET permission = ?, role = ? WHERE circle_id = ? AND user_id = ?').bind(permission, role, circleId, subId).run();
      return json({ members: await membersOf(db, circleId) });
    }
  }

  if (sub === 'items' && subId && action && method === 'PUT') {
    const kind = subId;
    const itemId = action;
    if (!KINDS.has(kind)) fail(404, 'Not found');
    const input = await body(request);
    const data = input.data ?? null;
    if (data !== null && (typeof data !== 'string' || data.length > LIMITS.item)) fail(413, 'Too large.');
    if (data !== null && isLocked(env, circle)) fail(402, LOCKED);
    if (kind === 'layout' && !isAdmin) fail(403, 'Only an admin sets the layout of a circle.');
    const existing = await db.prepare('SELECT owner_id, data FROM items WHERE circle_id = ? AND kind = ? AND id = ?').bind(circleId, kind, itemId).first();
    // A session or topic belongs to whoever shared it first; after a take-over, to the taker.
    if (existing && existing.data !== null && existing.owner_id !== me.id && kind !== 'layout') fail(403, 'This belongs to someone else.');
    await db.batch([
      db.prepare(BUMP_SEQ),
      db.prepare(
        `INSERT INTO items (circle_id, kind, id, owner_id, data, seq, updated_at) VALUES (?, ?, ?, ?, ?, ${SEQ}, ?) ON CONFLICT (circle_id, kind, id) DO UPDATE SET owner_id = excluded.owner_id, data = excluded.data, seq = excluded.seq, updated_at = excluded.updated_at`,
      ).bind(circleId, kind, itemId, me.id, data, Date.now()),
    ]);
    if (kind === 'session' && data !== null && !circle.trial_ends_at) {
      const { sharers } = await db.prepare(`SELECT ${SHARERS} FROM circles c WHERE c.id = ?`).bind(circleId).first();
      if (sharers >= 2) await db.prepare('UPDATE circles SET trial_ends_at = ? WHERE id = ? AND trial_ends_at = 0').bind(Date.now() + TRIAL_MS, circleId).run();
    }
    return json({ ok: true });
  }

  if (sub === 'handoffs' && subId && method === 'POST') return json(await handoff(db, env, me, member, circleId, subId, await body(request)));

  if (sub === 'snapshots' && subId) {
    const item = await sessionItem(db, circleId, subId);
    if (method === 'PUT') {
      if (item?.owner_id !== me.id) fail(403, 'Only the owner of the session uploads its snapshot.');
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength > LIMITS.snapshot) fail(413, 'The snapshot is larger than 25 MB.');
      await env.SNAPSHOTS.put(`snap:${circleId}:${subId}`, bytes);
      await db.prepare(
        'INSERT INTO snapshots (circle_id, session_id, owner_id, size, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (circle_id, session_id) DO UPDATE SET owner_id = excluded.owner_id, size = excluded.size, at = excluded.at',
      ).bind(circleId, subId, me.id, bytes.byteLength, Date.now()).run();
      return json({ ok: true });
    }
    if (method === 'GET') {
      if (member.permission !== 'takeover') fail(403, 'You can watch this circle, not take over.');
      const bytes = await env.SNAPSHOTS.get(`snap:${circleId}:${subId}`, 'arrayBuffer');
      if (!bytes) fail(404, 'No snapshot yet.');
      return new Response(bytes, { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } });
    }
  }

  if (sub === 'transcripts' && subId) {
    if (method === 'POST') {
      const item = await sessionItem(db, circleId, subId);
      if (item && item.owner_id !== me.id) fail(403, 'This belongs to someone else.');
      const input = await body(request);
      const chunks = Array.isArray(input.chunks) ? input.chunks : [];
      if (!chunks.length || chunks.length > LIMITS.chunks || chunks.some((chunk) => typeof chunk !== 'string' || chunk.length > LIMITS.chunk)) fail(400, 'Bad chunks.');
      const last = (await db.prepare('SELECT MAX(n) AS n FROM transcripts WHERE circle_id = ? AND session_id = ?').bind(circleId, subId).first())?.n ?? 0;
      // A new owner starts the transcript again from its own copy. The numbers go on, and the first chunk says so,
      // so an open Watch page clears what it shows and keeps reading.
      if (input.reset) await db.prepare('DELETE FROM transcripts WHERE circle_id = ? AND session_id = ?').bind(circleId, subId).run();
      await db.batch([
        ...chunks.map((chunk, index) => db.prepare('INSERT INTO transcripts (circle_id, session_id, n, data, reset) VALUES (?, ?, ?, ?, ?)').bind(circleId, subId, last + index + 1, chunk, input.reset && index === 0 ? 1 : 0)),
        db.prepare('DELETE FROM transcripts WHERE circle_id = ? AND session_id = ? AND n <= ?').bind(circleId, subId, last + chunks.length - TRANSCRIPT_KEEP),
      ]);
      return json({ last: last + chunks.length });
    }
    if (method === 'GET') {
      const after = Number(url.searchParams.get('after') ?? 0) || 0;
      const { results } = await db.prepare('SELECT n, data, reset FROM transcripts WHERE circle_id = ? AND session_id = ? AND n > ? ORDER BY n LIMIT 100').bind(circleId, subId, after).all();
      return json({ chunks: results });
    }
  }

  if (sub === 'suggestions' && subId && method === 'POST') {
    const item = await sessionItem(db, circleId, subId);
    if (!item) fail(404, 'This session is not shared with the circle.');
    const input = await body(request);
    if (typeof input.data !== 'string' || !input.data || input.data.length > LIMITS.suggestion) fail(400, 'Bad suggestion.');
    const id = crypto.randomUUID();
    await db.prepare('INSERT INTO suggestions (id, circle_id, session_id, from_user, to_user, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, circleId, subId, me.id, item.owner_id, input.data, Date.now()).run();
    return json({ id });
  }

  fail(404, 'Not found');
}

export async function authenticate(request, db) {
  const match = /^Bearer ([\w-]+)\.([0-9a-f]+)$/.exec(request.headers.get('authorization') ?? '');
  if (!match) fail(401, 'Sign in first.');
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').bind(match[1]).first();
  if (!user || user.token_hash !== (await sha256(match[2]))) fail(401, 'Sign in first.');
  const now = Date.now();
  if (now - user.last_seen > SEEN_EVERY_MS) await db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').bind(now, user.id).run();
  return user;
}

const publicUser = (user) => ({ id: user.id, name: user.name, bot: Boolean(user.bot), photo: user.photo ?? null });

function membership(db, circleId, userId) {
  return db.prepare('SELECT * FROM members WHERE circle_id = ? AND user_id = ?').bind(circleId, userId).first();
}

function sessionItem(db, circleId, sessionId) {
  return db.prepare("SELECT owner_id, data FROM items WHERE circle_id = ? AND kind = 'session' AND id = ? AND data IS NOT NULL").bind(circleId, sessionId).first();
}

async function circlesOf(db, userId, env) {
  const { results } = await db
    .prepare(`SELECT c.id, c.name, c.trial_ends_at, c.plan_status, c.plan_interval, ${SHARERS}, m.role, m.permission FROM members m JOIN circles c ON c.id = m.circle_id WHERE m.user_id = ? ORDER BY m.joined_at`)
    .bind(userId)
    .all();
  return results.map((row) => ({ id: row.id, name: row.name, role: row.role, permission: row.permission, billing: billingOf(env, row) }));
}

async function activeInvite(db, token) {
  const invite = await db.prepare('SELECT * FROM invites WHERE token_hash = ?').bind(await sha256(String(token ?? ''))).first();
  if (!invite || invite.expires_at < Date.now()) fail(404, 'This invite link is unknown or has expired.');
  return invite;
}

async function membersOf(db, circleId) {
  const { results } = await db.prepare(
    'SELECT u.id, u.name, u.bot, u.photo, u.last_seen, m.role, m.permission FROM members m JOIN users u ON u.id = m.user_id WHERE m.circle_id = ? ORDER BY m.joined_at, m.rowid',
  ).bind(circleId).all();
  const now = Date.now();
  return results.map((row) => ({ id: row.id, name: row.name, bot: Boolean(row.bot), photo: row.photo ?? null, role: row.role, permission: row.permission, online: now - row.last_seen < ONLINE_MS }));
}

// A write that moves items takes its sequence number in the same batch, a transaction: writes commit in the order of
// their numbers, so a sync cursor never passes a write that is still to come.
const BUMP_SEQ = "UPDATE counters SET value = value + 1 WHERE name = 'seq'";
const SEQ = "(SELECT value FROM counters WHERE name = 'seq')";

/** Everything that changed for the user since the cursors: items per circle, and every handoff, snapshot and suggestion. */
async function sync(db, me, url, env) {
  let since = {};
  try {
    since = JSON.parse(url.searchParams.get('since') ?? '{}') ?? {};
  } catch {
    fail(400, 'Bad since.');
  }
  const circles = [];
  for (const circle of await circlesOf(db, me.id, env)) {
    const after = Number(since[circle.id] ?? 0) || 0;
    if (circle.billing.status === 'locked') {
      circles.push({ ...circle, members: await membersOf(db, circle.id), items: [], cursor: after, handoffs: [], snapshots: [] });
      continue;
    }
    const [{ results: items }, members, { results: handoffs }, { results: snapshots }] = await Promise.all([
      db.prepare('SELECT kind, id, owner_id AS owner, data, seq FROM items WHERE circle_id = ? AND seq > ? ORDER BY seq').bind(circle.id, after).all(),
      membersOf(db, circle.id),
      db.prepare('SELECT session_id AS session, from_user AS "from", to_user AS "to", state, offered, stale, requested_at AS requestedAt FROM handoffs WHERE circle_id = ?').bind(circle.id).all(),
      db.prepare('SELECT session_id AS session, owner_id AS owner, size, at FROM snapshots WHERE circle_id = ?').bind(circle.id).all(),
    ]);
    const cursor = items.length ? items[items.length - 1].seq : after;
    circles.push({ ...circle, members, items, cursor, handoffs: handoffs.map((row) => ({ ...row, offered: Boolean(row.offered), stale: Boolean(row.stale) })), snapshots });
  }
  const { results: suggestions } = await db.prepare('SELECT id, circle_id AS circle, session_id AS session, from_user AS "from", data, created_at AS at FROM suggestions WHERE to_user = ? ORDER BY created_at').bind(me.id).all();
  return { user: publicUser(me), circles, suggestions, now: Date.now() };
}

/**
 * The take-over handshake for one session in one circle:
 *   request  the taker asks; ready at once when the owner is offline, else the owner's Roost prepares a snapshot
 *   ready    the owner's Roost stopped the session and uploaded a fresh snapshot
 *   offer    the owner hands the session to one member, with a fresh snapshot
 *   force    the taker stops waiting for an owner that does not answer, and takes the last snapshot
 *   claim    the taker restored the snapshot and runs the session: it becomes the taker's
 *   cancel   either side calls it off
 */
async function handoff(db, env, me, member, circleId, sessionId, input) {
  const now = Date.now();
  const item = await sessionItem(db, circleId, sessionId);
  if (!item) fail(404, 'This session is not shared with the circle.');
  const row = await db.prepare('SELECT * FROM handoffs WHERE circle_id = ? AND session_id = ?').bind(circleId, sessionId).first();
  const upsert = (fields) =>
    db.prepare(
      'INSERT INTO handoffs (circle_id, session_id, from_user, to_user, state, offered, stale, requested_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (circle_id, session_id) DO UPDATE SET from_user = excluded.from_user, to_user = excluded.to_user, state = excluded.state, offered = excluded.offered, stale = excluded.stale, requested_at = excluded.requested_at, updated_at = excluded.updated_at',
    ).bind(circleId, sessionId, fields.from, fields.to, fields.state, fields.offered ? 1 : 0, fields.stale ? 1 : 0, fields.requestedAt ?? now, now).run();

  switch (input.action) {
    case 'request': {
      if (member.permission !== 'takeover') fail(403, 'You can watch this circle, not take over.');
      if (item.owner_id === me.id) fail(409, 'This session is already yours.');
      if (row && row.to_user !== me.id) fail(409, 'Someone else is taking this session over.');
      if (row) return { handoff: row };
      const owner = await db.prepare('SELECT last_seen FROM users WHERE id = ?').bind(item.owner_id).first();
      const online = now - (owner?.last_seen ?? 0) < ONLINE_MS;
      if (!online && !(await db.prepare('SELECT 1 FROM snapshots WHERE circle_id = ? AND session_id = ?').bind(circleId, sessionId).first())) {
        fail(409, 'The owner is offline, and their Roost has not saved a copy of this session yet.');
      }
      await upsert({ from: item.owner_id, to: me.id, state: online ? 'requested' : 'ready', stale: !online });
      return { state: online ? 'requested' : 'ready', stale: !online };
    }
    case 'ready':
      if (!row || row.from_user !== me.id) fail(404, 'Nobody asked for this session.');
      await upsert({ from: me.id, to: row.to_user, state: 'ready', requestedAt: row.requested_at });
      return { state: 'ready' };
    case 'offer': {
      if (item.owner_id !== me.id) fail(403, 'Only the owner hands a session over.');
      const target = await membership(db, circleId, String(input.to ?? ''));
      if (!target || target.permission !== 'takeover') fail(400, 'That member cannot take over sessions in this circle.');
      await upsert({ from: me.id, to: target.user_id, state: 'ready', offered: true });
      return { state: 'ready' };
    }
    case 'force':
      if (!row || row.to_user !== me.id) fail(404, 'You did not ask for this session.');
      if (row.state === 'requested' && now - row.requested_at < FORCE_AFTER_MS) fail(409, 'The owner has two minutes to answer.');
      await upsert({ from: row.from_user, to: me.id, state: 'ready', stale: row.state === 'requested' || row.stale, offered: row.offered, requestedAt: row.requested_at });
      return { state: 'ready', stale: true };
    case 'claim': {
      if (!row || row.to_user !== me.id || row.state !== 'ready') fail(409, 'This session is not ready for you.');
      const copies = (await db.prepare('SELECT circle_id FROM snapshots WHERE session_id = ? AND owner_id = ?').bind(sessionId, row.from_user).all()).results;
      // The session moves to the taker in every circle the taker is in, and leaves the circles the taker is not in.
      await db.batch([
        db.prepare(BUMP_SEQ),
        db.prepare(`UPDATE items SET owner_id = ?, seq = ${SEQ}, updated_at = ? WHERE kind IN ('session', 'photo') AND id = ? AND owner_id = ? AND circle_id IN (SELECT circle_id FROM members WHERE user_id = ?)`).bind(me.id, now, sessionId, row.from_user, me.id),
        db.prepare(`UPDATE items SET data = NULL, seq = ${SEQ}, updated_at = ? WHERE kind IN ('session', 'photo') AND id = ? AND owner_id = ?`).bind(now, sessionId, row.from_user),
        db.prepare('DELETE FROM handoffs WHERE session_id = ? AND from_user = ?').bind(sessionId, row.from_user),
        db.prepare('DELETE FROM snapshots WHERE session_id = ? AND owner_id = ?').bind(sessionId, row.from_user),
      ]);
      // The snapshot holds the owner's code: it goes once the session runs elsewhere.
      await Promise.all(copies.map((copy) => env.SNAPSHOTS.delete(`snap:${copy.circle_id}:${sessionId}`)));
      return { state: 'claimed' };
    }
    case 'cancel':
      if (!row || (row.to_user !== me.id && row.from_user !== me.id)) fail(404, 'Nothing to cancel.');
      await db.prepare('DELETE FROM handoffs WHERE circle_id = ? AND session_id = ?').bind(circleId, sessionId).run();
      return { state: 'cancelled' };
    default:
      fail(400, 'Bad action.');
  }
}
