// The Roost connector for claude.ai and Grok Bot: an MCP server with one tool, set_tile, behind OAuth 2.1.
// A chat or a cloud Code session cannot reach Roost on 127.0.0.1, so it sets its tile here, and the Mac picks it up.
// The user signs in by approving on their own Mac, in Roost, so there is no key to copy:
//   /.well-known/oauth-protected-resource     where /mcp signs in
//   /.well-known/oauth-authorization-server   the OAuth endpoints
//   /mcp/register              dynamic client registration: public clients, PKCE S256
//   /mcp/authorize             a page with "Approve in Roost", which opens the local Roost
//   /api/cloud/mcp/request     the local Roost reads what asks to connect (the Mac's Roost token)
//   /api/cloud/mcp/approve     the local Roost approves it for its user (the Mac's Roost token)
//   /mcp/authorize/continue    back from Roost with its one-time secret: the code goes to the app
//   /mcp/token                 a code or a refresh token for an access token
//   /mcp                       the MCP server: JSON-RPC over Streamable HTTP, stateless
//   /api/cloud/mcp/tokens      DELETE: the Mac's Roost disconnects every app of its user (the Mac's Roost token)
//   /api/cloud/tiles           the Mac picks up the tile updates (the Mac's Roost token)
import { authenticate, randomToken, sha256 } from './cloud.js';

const REQUEST_MS = 10 * 60_000;
const CODE_MS = 60_000;
const ACCESS_MS = 3600_000;
const REFRESH_MS = 90 * 24 * 3600_000;
const REFRESH_GRACE_MS = 60_000;
const TILE_MS = 24 * 3600_000;
const UNUSED_CLIENT_MS = 24 * 3600_000;
const LIMITS = { session: 200, title: 200, emoji: 32, notes: 3000, photo: 2048, clientName: 100, redirectUris: 10, redirectUri: 500, url: 300, state: 1000, page: 200, tiles: 500, familyTokens: 20 };
const FIELDS = ['session', 'title', 'emoji', 'photo', 'color', 'notes', 'url'];
// The links a tile opens, as strict as the Mac (src/mcp.js): a claude.ai chat's page, and a Grok Bot conversation.
export const CHAT_URL = /^https:\/\/claude\.ai\/chat\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const GROK_THREAD = /^grokbot:\/\/app\/v1\/(?:thread|task)\?agent=[A-Za-z0-9_-]{1,128}&id=(?:[0-9a-f]{10}|[A-Z][A-Z0-9]{0,9}-[0-9]{1,10})$/;
// Grok Bot's return address as a native app (RFC 8252 §7.1): the one custom scheme /mcp/register takes, by exact match.
export const GROK_APP_REDIRECT = 'grokbot://mcp/oauth/callback';
// Grok Bot's return addresses for the sign-in of an MCP server, from its app bundle, and its names. It also signs in as
// "Cursor" with the address of Cursor's cloud agents, so a cloud agent of Cursor counts as Grok Bot too: nothing in the
// sign-in tells them apart, and Roost has no page to open for a Cursor agent.
const GROK_REDIRECTS = [GROK_APP_REDIRECT, 'https://cursor.com/grok-build/mcp/oauth/callback', 'https://www.cursor.com/bot/mcp/oauth/callback', 'https://www.cursor.com/agents/mcp/oauth/callback', 'https://grok.com/connectors-oauth-exchange-code/'];
const GROK_NAME = /^grok(?: ?bot| build)?$/i;
// The worker cannot know the port of the local Roost; 4777 is its default (ROOST_PORT in src/server.js).
const LOCAL_ROOST = 'http://127.0.0.1:4777';
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version',
  'access-control-expose-headers': 'www-authenticate',
};

export const INSTRUCTIONS = `Roost shows each of the user's Claude sessions as a tile on their Mac: a title, a picture, a color and notes, with a badge that counts what waits for the user. Keep this conversation's tile true with set_tile. Where Roost answers on ${LOCAL_ROOST} (Claude Code on the user's Mac), its local API does the same: use that instead.

session: in a Claude Code session, the session_… id from its claude.ai/code/session_… link. In a chat, leave session out on the first call: the answer gives this chat's key (chat_…). Pass that key as session on every later call in this chat, or the chat gets a second tile.

url: in Grok Bot, this conversation's grokbot://app/v1/thread link, if you know it. A click on the tile opens it.

At the end of any turn in which something started or stopped waiting on the user or on someone else, or the subject moved, send the notes in full. When nothing changed, send nothing. Do not mention it to the user unless it fails.

The notes, under 300 words, without the empty sections:
About: one line on what this session is for.
Waiting for you:
- each thing the user must do or decide
Waiting for others:
- each thing an outside party must do, with who
Waiting for team:
- each thing the user handed to a teammate, with who and since when
In progress:
- each thing the user handed to this session, with when it should be done

The badge counts the items under "Waiting for you": put one there only when the user must act, and remove it once it is done or the user decided it. When the user hands an item to a teammate, move it to "Waiting for team": Roost shows a blue dot for it instead of counting it. When the teammate replies, or has not replied in 2 working days, decide again where it goes. When the user hands an item to this conversation, move it to "In progress", and take it out once it is done: while nothing waits for the user, Roost shows the gray wip badge for it. An item with a deadline ends with it: (due Wed 18 Nov 17:00), or (due 20 Nov).

Once the subject is clear, set a picture: a photo URL of the one person the session is about, else the logo URL of the organization, else one emoji. Change it only when the subject moves to another person or organization. With a picture, set a dark color in its main hue, every channel at hex 32 or below, such as #32140f for 🐓. Set a title of a few words when the automatic one does not say what the session is for. Do not change a picture, color or title the user chose.`;

export const SET_TILE = {
  name: 'set_tile',
  title: "Set this session's Roost tile",
  description: "Sets this conversation's tile in Roost, on the user's Mac. Give only the fields that change. Send the notes at the end of a turn in which something started or stopped waiting on the user or on others.",
  inputSchema: {
    type: 'object',
    properties: {
      session: { type: 'string', maxLength: LIMITS.session, description: "In Claude Code: the session_… id from this session's claude.ai/code/session_… link. In a chat: leave it out on the first call, then pass the chat_… key that call returned." },
      title: { type: 'string', maxLength: LIMITS.title, description: 'A title of a few words.' },
      emoji: { type: 'string', maxLength: LIMITS.emoji, description: 'One emoji, as the picture.' },
      photo: { type: ['string', 'null'], maxLength: LIMITS.photo, description: 'An https URL of a photo or logo, as the picture. null removes it.' },
      color: { type: ['string', 'null'], pattern: '^#[0-9a-fA-F]{6}$', description: 'A dark #rrggbb, every channel at hex 32 or below. null removes it.' },
      notes: { type: ['string', 'null'], maxLength: LIMITS.notes, description: 'The notes in full, in the format of the server instructions. null removes them.' },
      url: { type: 'string', maxLength: LIMITS.url, description: "What a click on the tile opens. In Grok Bot: this conversation's grokbot://app/v1/thread link, if you know it." },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

/** The paths this file serves. */
export const isMcpPath = (path) => /^\/(mcp(\/|$)|\.well-known\/oauth-|api\/cloud\/(mcp\/|tiles$))/.test(path);

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });

/** Throws an HTTP error; with `oauth`, the body is an OAuth error ({error, error_description}). */
function fail(status, message, oauth) {
  const error = new Error(message);
  error.status = status;
  error.oauth = oauth;
  throw error;
}

export async function handleMcp(request, env, url) {
  const open = !url.pathname.startsWith('/api/');
  if (request.method === 'OPTIONS' && open) return new Response(null, { status: 204, headers: { ...CORS, 'access-control-allow-methods': 'GET, POST' } });
  try {
    return await route(request, env, url);
  } catch (error) {
    if (!Number.isInteger(error.status)) {
      console.error(error);
      return json({ error: 'The request failed.' }, 500);
    }
    return json(error.oauth ? { error: error.oauth, error_description: error.message } : { error: error.message }, error.status, open ? CORS : {});
  }
}

async function route(request, env, url) {
  const db = env.DB;
  const { origin, pathname: path } = url;
  const method = request.method;
  if (path.startsWith('/.well-known/oauth-protected-resource')) {
    return json({ resource: `${origin}/mcp`, resource_name: 'Roost', authorization_servers: [origin], bearer_methods_supported: ['header'], scopes_supported: ['tiles'] }, 200, CORS);
  }
  if (path.startsWith('/.well-known/oauth-authorization-server')) {
    return json(
      {
        issuer: origin,
        authorization_endpoint: `${origin}/mcp/authorize`,
        token_endpoint: `${origin}/mcp/token`,
        registration_endpoint: `${origin}/mcp/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: ['tiles'],
      },
      200,
      CORS,
    );
  }
  if (path === '/mcp/register' && method === 'POST') {
    if (!(await allowed(env.MCP_REGISTER_LIMIT, request))) fail(429, 'Too many registrations. Try again in a minute.', 'too_many_requests');
    return register(request, db);
  }
  if ((path === '/mcp/authorize' || path === '/mcp/authorize/continue') && method === 'GET') {
    if (!(await allowed(env.MCP_SIGNIN_LIMIT, request))) return page(429, 'Too many tries', '<p>Wait a minute, then start again from Claude.</p>');
    return path === '/mcp/authorize' ? authorize(db, url) : resume(db, url, request);
  }
  if (path === '/mcp/token' && method === 'POST') {
    if (!(await allowed(env.MCP_TOKEN_LIMIT, request))) fail(429, 'Too many token requests. Try again in a minute.', 'too_many_requests');
    return token(request, db);
  }
  if (path === '/mcp') {
    if (method !== 'POST') return json({ error: 'This server answers POST only.' }, 405, { ...CORS, allow: 'POST' });
    return mcp(request, db, origin);
  }
  if (path === '/api/cloud/mcp/request' && method === 'POST') {
    await authenticate(request, db);
    const row = await openRequest(db, (await readJson(request)).request);
    return json({ client: row.client_name, redirectHost: returnTo(row.redirect_uri), approved: Boolean(row.user_id), expiresAt: row.expires_at });
  }
  if (path === '/api/cloud/mcp/approve' && method === 'POST') return approve(request, db, origin);
  if (path === '/api/cloud/mcp/tokens' && method === 'DELETE') return revoke(request, db);
  if (path === '/api/cloud/tiles' && method === 'GET') return pickUp(request, db, url);
  fail(404, 'Not found');
}

/** A Workers rate limit per IP. Without the binding (the tests, wrangler dev) nothing is limited. */
async function allowed(limiter, request) {
  if (!limiter) return true;
  const { success } = await limiter.limit({ key: request.headers.get('cf-connecting-ip') ?? 'unknown' });
  return success;
}

/** A JSON object; with `oauth`, a bad body gets an OAuth error, else the {error} of the rest of /api/cloud. */
async function readJson(request, oauth) {
  try {
    const input = await request.json();
    if (input && typeof input === 'object' && !Array.isArray(input)) return input;
  } catch {}
  fail(400, 'Expected a JSON object.', oauth);
}

// --- OAuth ---

const isLoopback = (url) => url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);

/**
 * Which app a sign-in comes from, by its OAuth client: claude when it goes back to claude.ai, grokbot when its return
 * address is one of Grok Bot's, else other. Anyone can register any name, so a Grok Bot name counts only when the code
 * goes back to the user's own computer (a loopback address). Never from what the model says.
 */
export function appOf(clientName, redirectUri) {
  if (GROK_REDIRECTS.includes(redirectUri)) return 'grokbot';
  let url;
  try {
    url = new URL(redirectUri);
  } catch {
    return 'other';
  }
  if (url.protocol === 'https:' && url.host === 'claude.ai') return 'claude';
  return isLoopback(url) && GROK_NAME.test(String(clientName ?? '').trim()) ? 'grokbot' : 'other';
}

function validRedirect(uri) {
  if (typeof uri !== 'string' || uri.length > LIMITS.redirectUri) return false;
  if (uri === GROK_APP_REDIRECT) return true;
  try {
    const parsed = new URL(uri);
    if (parsed.hash || parsed.username || parsed.password) return false;
    return parsed.protocol === 'https:' || isLoopback(parsed);
  } catch {
    return false;
  }
}

/** Where a sign-in goes back to, as the approve pages show it: a web address's host, else the whole address. */
function returnTo(uri) {
  const url = new URL(uri);
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.host : uri;
}

async function register(request, db) {
  const input = await readJson(request, 'invalid_request');
  const uris = input.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > LIMITS.redirectUris || !uris.every(validRedirect)) {
    fail(400, `redirect_uris: 1 to 10 https URLs, http URLs on localhost, or ${GROK_APP_REDIRECT}.`, 'invalid_redirect_uri');
  }
  const name = typeof input.client_name === 'string' && input.client_name.trim() ? input.client_name.trim().slice(0, LIMITS.clientName) : 'An app';
  const id = crypto.randomUUID();
  const now = Date.now();
  // Registration is open, so a client that got no token in a day goes, with the sign-ins that expired.
  await db.batch([
    db.prepare('DELETE FROM mcp_clients WHERE used_at IS NULL AND created_at < ?').bind(now - UNUSED_CLIENT_MS),
    db.prepare('DELETE FROM mcp_requests WHERE expires_at < ?').bind(now),
    db.prepare('INSERT INTO mcp_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)').bind(id, name, JSON.stringify(uris), now),
  ]);
  // Every client is public: it proves itself with PKCE, so it gets no secret, whatever it asked for.
  return json(
    { client_id: id, client_id_issued_at: Math.floor(now / 1000), client_name: name, redirect_uris: uris, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' },
    201,
    CORS,
  );
}

function withParams(uri, params) {
  const target = new URL(uri);
  for (const [key, value] of Object.entries(params)) if (value != null) target.searchParams.set(key, value);
  return target.href;
}

const escape = (text) => String(text).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** The cookie that binds a sign-in to the browser that started it: one per sign-in, so two at once do not clash. */
const browserCookie = (idHash) => `roost_signin_${idHash.slice(0, 16)}`;

function cookieOf(request, name) {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=');
  }
  return '';
}

function page(status, title, html, headers = {}) {
  const body = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · Roost</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/style.css">
</head>
<body class="site">
<main class="wrap doc">
<h1>${escape(title)}</h1>
${html}
</main>
</body>
</html>`;
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      ...headers,
    },
  });
}

async function authorize(db, url) {
  const query = url.searchParams;
  const client = await db.prepare('SELECT * FROM mcp_clients WHERE id = ?').bind(query.get('client_id') ?? '').first();
  if (!client) return page(400, 'Unknown app', '<p>This app is not registered with Roost. Connect it again from Claude.</p>');
  const uris = JSON.parse(client.redirect_uris);
  const redirect = query.get('redirect_uri') ?? (uris.length === 1 ? uris[0] : null);
  if (!uris.includes(redirect)) return page(400, 'Unknown return address', '<p>This app did not register this return address. Connect it again from Claude.</p>');
  // Before approval every error is a page, never a redirect: anyone can register a client, so a redirect here
  // would be an open redirect (RFC 9700 §4.11.2).
  const refuse = (reason) => page(400, 'This sign-in cannot start', `<p>${escape(reason)} Connect it again from Claude.</p>`);
  const state = query.get('state');
  if (query.get('response_type') !== 'code') return refuse('The app must ask for response_type=code.');
  const challenge = query.get('code_challenge') ?? '';
  if (query.get('code_challenge_method') !== 'S256' || !/^[\w-]{43}$/.test(challenge)) return refuse('The app must use PKCE with S256.');
  if (state && state.length > LIMITS.state) return refuse('The state is too long.');
  const resource = query.get('resource');
  if (resource && resource !== `${url.origin}/mcp`) return refuse(`The resource must be ${url.origin}/mcp.`);

  const id = randomToken();
  const idHash = await sha256(id);
  // Only this browser gets the code: someone who sends the victim the approve link of their own sign-in has no cookie.
  const browser = randomToken();
  const now = Date.now();
  await db.batch([
    db.prepare('DELETE FROM mcp_requests WHERE expires_at < ?').bind(now),
    db
      .prepare('INSERT INTO mcp_requests (id_hash, browser_hash, client_id, redirect_uri, state, challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(idHash, await sha256(browser), client.id, redirect, state, challenge, now + REQUEST_MS),
  ]);
  const cookie = `${browserCookie(idHash)}=${browser}; Path=/mcp/authorize; Max-Age=${REQUEST_MS / 1000}; Secure; HttpOnly; SameSite=Lax`;
  const host = returnTo(redirect);
  return page(
    200,
    `Connect ${client.name} to Roost`,
    `<p><strong>${escape(client.name)}</strong> asks to set the tiles of your Claude sessions in Roost. Once you approve, you go back to <strong>${escape(host)}</strong>.</p>
<p><a class="button primary" href="${LOCAL_ROOST}/mcp-approve?request=${id}">Approve in Roost</a></p>
<p class="muted">Open this page on the Mac where Roost runs, signed in to Circles. The request expires in 10 minutes.</p>`,
    { 'set-cookie': cookie },
  );
}

/** A sign-in that still waits: neither expired nor finished. */
async function openRequest(db, id) {
  const row = await db
    .prepare('SELECT r.*, c.name AS client_name FROM mcp_requests r JOIN mcp_clients c ON c.id = r.client_id WHERE r.id_hash = ?')
    .bind(await sha256(String(id ?? '')))
    .first();
  if (!row || row.expires_at <= Date.now() || row.code_hash) fail(404, 'This request is unknown or has expired. Start again from Claude.');
  return row;
}

/**
 * The Mac's Roost approves a sign-in for its own user: once, before it expires. The continue URL it gets back
 * carries a one-time secret, so only the browser that Roost sends there gets the code, not whoever started the
 * sign-in and knows the request id.
 */
async function approve(request, db, origin) {
  const me = await authenticate(request, db);
  const id = String((await readJson(request)).request ?? '');
  const secret = randomToken();
  const row = await db
    .prepare('UPDATE mcp_requests SET user_id = ?, secret_hash = ? WHERE id_hash = ? AND user_id IS NULL AND code_hash IS NULL AND expires_at > ? RETURNING client_id')
    .bind(me.id, await sha256(secret), await sha256(id), Date.now())
    .first();
  if (!row) {
    await openRequest(db, id);
    fail(409, 'This request was approved already.');
  }
  return json({ ok: true, continue: `${origin}/mcp/authorize/continue?${new URLSearchParams({ request: id, secret })}` });
}

/**
 * Back from Roost with the secret: an approved request becomes a code, once, and the browser takes it to the app. It
 * needs the cookie of the browser that started the sign-in too.
 */
async function resume(db, url, request) {
  const id = url.searchParams.get('request') ?? '';
  const secret = url.searchParams.get('secret') ?? '';
  const refused = page(403, 'This link does not work', '<p>Open it from Roost on your Mac, after you approve there. Or start again from Claude.</p>');
  // Without a well-formed secret there is nothing to look up, so polling a request id costs one regex and changes nothing.
  if (!/^[0-9a-f]{48}$/.test(id) || !/^[0-9a-f]{48}$/.test(secret)) return refused;
  const hash = await sha256(id);
  const secretHash = await sha256(secret);
  const browserHash = await sha256(cookieOf(request, browserCookie(hash)));
  const code = randomToken();
  const now = Date.now();
  const row = await db
    .prepare('UPDATE mcp_requests SET code_hash = ?, expires_at = ? WHERE id_hash = ? AND secret_hash = ? AND browser_hash = ? AND code_hash IS NULL AND expires_at > ? RETURNING redirect_uri, state')
    .bind(await sha256(code), now + CODE_MS, hash, secretHash, browserHash, now)
    .first();
  if (row) return Response.redirect(withParams(row.redirect_uri, { code, state: row.state }), 302);
  // Only a holder of the secret learns why it failed.
  const known = await db.prepare('SELECT code_hash, expires_at, browser_hash FROM mcp_requests WHERE id_hash = ? AND secret_hash = ?').bind(hash, secretHash).first();
  if (!known) return refused;
  if (known.browser_hash !== browserHash) {
    return page(403, 'Finish in the browser where you started', '<p>This sign-in started in another browser. If you did not add Roost to Claude yourself just now, someone may have sent you their link: close this page. Otherwise start again from Claude, in this browser.</p>');
  }
  if (known.code_hash) return page(409, 'This link was used already', '<p>It works once. If Claude does not show Roost as connected, start again from Claude.</p>');
  return page(400, 'This request has expired', '<p>Start again from Claude.</p>');
}

async function readForm(request) {
  const text = await request.text();
  if ((request.headers.get('content-type') ?? '').includes('json')) {
    try {
      return JSON.parse(text) ?? {};
    } catch {
      fail(400, 'Expected JSON.', 'invalid_request');
    }
  }
  return Object.fromEntries(new URLSearchParams(text));
}

/** A public client may still send its id in HTTP Basic auth. */
function basicClientId(request) {
  const match = /^Basic (\S+)$/.exec(request.headers.get('authorization') ?? '');
  if (!match) return null;
  try {
    return decodeURIComponent(atob(match[1]).split(':')[0]);
  } catch {
    return null;
  }
}

async function pkceMatches(verifier, challenge) {
  if (typeof verifier !== 'string' || !/^[\w.~-]{43,128}$/.test(verifier)) return false;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...digest)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') === challenge;
}

async function token(request, db) {
  const input = await readForm(request);
  const clientId = input.client_id ?? basicClientId(request);
  if (!clientId) fail(401, 'client_id is required.', 'invalid_client');
  const now = Date.now();
  if (input.grant_type === 'authorization_code') {
    // The code goes at its first use, also when that use fails. The row stays until the tokens exist, so a
    // Disconnect in between deletes it and no token is made.
    const row = await db
      .prepare('UPDATE mcp_requests SET redeemed_at = ? WHERE code_hash = ? AND redeemed_at IS NULL AND expires_at > ? RETURNING *')
      .bind(now, await sha256(String(input.code ?? '')), now)
      .first();
    const matches = row && row.client_id === clientId && (input.redirect_uri ?? row.redirect_uri) === row.redirect_uri && (await pkceMatches(input.code_verifier, row.challenge));
    if (!matches) fail(400, 'The code is unknown, expired or used, or does not match this request.', 'invalid_grant');
    const parent = { sql: 'SELECT 1 FROM mcp_requests WHERE id_hash = ?', args: [row.id_hash] };
    const done = db.prepare('DELETE FROM mcp_requests WHERE id_hash = ?').bind(row.id_hash);
    const client = await db.prepare('SELECT name FROM mcp_clients WHERE id = ?').bind(clientId).first();
    const app = appOf(client?.name, row.redirect_uri);
    return issue(db, { userId: row.user_id, clientId, app, family: crypto.randomUUID(), familyEnds: now + REFRESH_MS, parent, done }, now);
  }
  if (input.grant_type === 'refresh_token') {
    // A refresh token works once: each use gives a new pair and marks it used.
    const hash = await sha256(String(input.refresh_token ?? ''));
    const parent = { sql: 'SELECT 1 FROM mcp_tokens WHERE hash = ?', args: [hash] };
    const fresh = await db
      .prepare("UPDATE mcp_tokens SET used_at = ? WHERE hash = ? AND kind = 'refresh' AND used_at IS NULL AND client_id = ? AND expires_at > ? RETURNING *")
      .bind(now, hash, clientId, now)
      .first();
    if (fresh) return issue(db, { userId: fresh.user_id, clientId, app: fresh.app, family: fresh.family, familyEnds: fresh.expires_at, parent }, now);
    // A lost answer, or two refreshes at once: within 60 seconds the token just used gives one more pair, once.
    const grace = await db
      .prepare("UPDATE mcp_tokens SET grace_used = 1 WHERE hash = ? AND kind = 'refresh' AND used_at >= ? AND grace_used = 0 AND client_id = ? AND expires_at > ? RETURNING *")
      .bind(hash, now - REFRESH_GRACE_MS, clientId, now)
      .first();
    if (grace) return issue(db, { userId: grace.user_id, clientId, app: grace.app, family: grace.family, familyEnds: grace.expires_at, parent }, now);
    // Used again after that: someone else may hold it, so every token of that sign-in goes.
    const used = await db.prepare("SELECT family FROM mcp_tokens WHERE hash = ? AND kind = 'refresh' AND used_at IS NOT NULL AND client_id = ? AND expires_at > ?").bind(hash, clientId, now).first();
    if (used) await db.prepare('DELETE FROM mcp_tokens WHERE family = ?').bind(used.family).run();
    fail(400, 'The refresh token is unknown, expired or used.', 'invalid_grant');
  }
  fail(400, 'Use authorization_code or refresh_token.', 'unsupported_grant_type');
}

/**
 * A new access and refresh token for a sign-in (a family), with the app it comes from. The family ends 90 days after
 * the code exchange; refreshing does not move that. The tokens are only made while `parent` (the request or the refresh token they
 * come from) still exists, in the same batch, so a Disconnect while this runs leaves no token behind.
 */
async function issue(db, { userId, clientId, app, family, familyEnds, parent, done }, now) {
  const access = `rma_${randomToken()}`;
  const refresh = `rmr_${randomToken()}`;
  const accessHash = await sha256(access);
  const insert = (sql) =>
    db.prepare(`INSERT INTO mcp_tokens (hash, kind, user_id, client_id, family, app, expires_at) SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (${sql})`);
  await db.batch([
    db.prepare('DELETE FROM mcp_tokens WHERE expires_at < ?').bind(now),
    db.prepare('UPDATE mcp_clients SET used_at = ? WHERE id = ? AND used_at IS NULL').bind(now, clientId),
    insert(parent.sql).bind(accessHash, 'access', userId, clientId, family, app ?? null, Math.min(now + ACCESS_MS, familyEnds), ...parent.args),
    insert(parent.sql).bind(await sha256(refresh), 'refresh', userId, clientId, family, app ?? null, familyEnds, ...parent.args),
    ...(done ? [done] : []),
    // At most 20 rows per family: the newest pair, a grace pair, and the used refresh tokens that catch a reuse.
    db.prepare('DELETE FROM mcp_tokens WHERE family = ? AND rowid NOT IN (SELECT rowid FROM mcp_tokens WHERE family = ? ORDER BY rowid DESC LIMIT ?)').bind(family, family, LIMITS.familyTokens),
  ]);
  if (!(await db.prepare('SELECT 1 FROM mcp_tokens WHERE hash = ?').bind(accessHash).first())) fail(400, 'This sign-in was disconnected.', 'invalid_grant');
  const expiresIn = Math.floor((Math.min(now + ACCESS_MS, familyEnds) - now) / 1000);
  return json({ access_token: access, token_type: 'Bearer', expires_in: expiresIn, refresh_token: refresh, scope: 'tiles' }, 200, { ...CORS, pragma: 'no-cache' });
}

/** DELETE /api/cloud/mcp/tokens: the Mac's Roost disconnects every app of its user, also a sign-in not yet redeemed. */
async function revoke(request, db) {
  const me = await authenticate(request, db);
  await db.batch([db.prepare('DELETE FROM mcp_tokens WHERE user_id = ?').bind(me.id), db.prepare('DELETE FROM mcp_requests WHERE user_id = ?').bind(me.id)]);
  return json({ ok: true });
}

// --- MCP ---

async function tokenUser(request, db) {
  const match = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '');
  if (!match) return null;
  return db
    .prepare("SELECT u.id, COALESCE(t.app, 'other') AS app FROM mcp_tokens t JOIN users u ON u.id = t.user_id WHERE t.hash = ? AND t.kind = 'access' AND t.expires_at > ?")
    .bind(await sha256(match[1]), Date.now())
    .first();
}

async function mcp(request, db, origin) {
  const user = await tokenUser(request, db);
  if (!user) {
    const challenge = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;
    return json({ error: 'invalid_token', error_description: 'Connect Roost again.' }, 401, { ...CORS, 'www-authenticate': challenge });
  }
  let message;
  try {
    message = await request.json();
  } catch {
    return json(rpcError(null, -32700, 'Parse error'), 400, CORS);
  }
  const reply = await answer(db, user, message);
  return reply ? json(reply, 200, CORS) : new Response(null, { status: 202, headers: CORS });
}

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

async function answer(db, user, message) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') return rpcError(null, -32600, 'Invalid request');
  // A notification (no id), or an answer to a question this server never asks.
  if (message.id === undefined || typeof message.method !== 'string') return null;
  const { id, method, params } = message;
  switch (method) {
    case 'initialize': {
      const protocolVersion = VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : VERSIONS[0];
      return rpcResult(id, { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'roost', title: 'Roost', version: '1.0.0' }, instructions: INSTRUCTIONS });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: [SET_TILE] });
    case 'tools/call':
      if (params?.name !== SET_TILE.name) return rpcError(id, -32602, `Unknown tool: ${params?.name}`);
      return rpcResult(id, await setTile(db, user, params.arguments));
    default:
      return rpcError(id, -32601, `Unknown method: ${method}`);
  }
}

/**
 * The session a tile belongs to: a Code session's session_… id (also from its link or its cse_… id), or the chat_…
 * key this server gave a chat. A chat cannot see its own title or id, so it leaves session out on its first call.
 */
function sessionOf(value) {
  let session = typeof value === 'string' ? value.trim() : '';
  const link = /^https:\/\/claude\.ai\/code\/(session_[A-Za-z0-9]+)/.exec(session);
  if (link) session = link[1];
  const remote = /^cse_([A-Za-z0-9]+)$/.exec(session);
  if (remote) session = `session_${remote[1]}`;
  const valid = session.length <= LIMITS.session && /^(session_[A-Za-z0-9]+|chat_[0-9a-f]{16})$/.test(session);
  if (!valid) throw new Error("session: the session_… id from this session's claude.ai/code link, or the chat_… key an earlier call returned. In a chat's first call, leave it out.");
  return session;
}

function httpsUrl(value) {
  if (typeof value !== 'string' || value.length > LIMITS.photo) return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * The same fields and limits as validatePatch on the Mac (src/store.js), but the photo is an https URL. The url is a
 * claude.ai chat's page, or from Grok Bot (`app`) a Grok Bot conversation's link, as readTile on the Mac takes it.
 */
function validTile(args, app) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected an object.');
  const unknown = Object.keys(args).filter((key) => !FIELDS.includes(key));
  if (unknown.length) throw new Error(`Unknown field: ${unknown.join(', ')}. set_tile takes ${FIELDS.join(', ')}.`);
  const tile = { session: args.session == null ? null : sessionOf(args.session) };
  for (const key of ['title', 'emoji']) {
    if (!(key in args)) continue;
    if (typeof args[key] !== 'string' || args[key].length > LIMITS[key]) throw new Error(`${key}: a string of at most ${LIMITS[key]} characters.`);
    tile[key] = args[key];
  }
  if ('notes' in args) {
    if (args.notes !== null && (typeof args.notes !== 'string' || args.notes.length > LIMITS.notes)) throw new Error(`notes: a string of at most ${LIMITS.notes} characters, or null.`);
    tile.notes = args.notes === null ? null : args.notes.trim();
  }
  if ('color' in args) {
    if (args.color !== null && !(typeof args.color === 'string' && /^#[0-9a-f]{6}$/i.test(args.color))) throw new Error('color: #rrggbb, or null.');
    tile.color = args.color;
  }
  if ('photo' in args) {
    if (args.photo !== null && !httpsUrl(args.photo)) throw new Error(`photo: an https URL of at most ${LIMITS.photo} characters, or null.`);
    tile.photo = args.photo;
  }
  if ('url' in args) {
    const grok = app === 'grokbot';
    if (typeof args.url !== 'string' || !(grok ? GROK_THREAD : CHAT_URL).test(args.url)) {
      throw new Error(grok ? "url: this conversation's grokbot://app/v1/thread?agent=…&id=… link." : "url: this chat's https://claude.ai/chat/… link.");
    }
    tile.url = args.url;
  }
  if (Object.keys(tile).length === 1) throw new Error('Give at least one of title, emoji, photo, color, notes or url.');
  return tile;
}

async function setTile(db, user, args) {
  let tile;
  try {
    tile = validTile(args, user.app);
  } catch (error) {
    return { content: [{ type: 'text', text: error.message }], isError: true };
  }
  const now = Date.now();
  const session = tile.session ?? `chat_${randomToken().slice(0, 16)}`;
  // Each field is stored as JSON, so null (remove it) differs from a field this call leaves out (SQL NULL), and a
  // field left out keeps the value an earlier call set, until the Mac picks the tile up.
  const field = (key) => (key in tile ? JSON.stringify(tile[key]) : null);
  await db.batch([
    db.prepare('DELETE FROM mcp_tiles WHERE updated_at < ?').bind(now - TILE_MS),
    db.prepare("UPDATE counters SET value = value + 1 WHERE name = 'tiles'"),
    db.prepare(
      `INSERT INTO mcp_tiles (user_id, session, title, emoji, photo, color, notes, url, app, seq, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT value FROM counters WHERE name = 'tiles'), ?)
       ON CONFLICT (user_id, session) DO UPDATE SET title = COALESCE(excluded.title, mcp_tiles.title), emoji = COALESCE(excluded.emoji, mcp_tiles.emoji),
       photo = COALESCE(excluded.photo, mcp_tiles.photo), color = COALESCE(excluded.color, mcp_tiles.color), notes = COALESCE(excluded.notes, mcp_tiles.notes),
       url = COALESCE(excluded.url, mcp_tiles.url), app = excluded.app, seq = excluded.seq, updated_at = excluded.updated_at`,
    ).bind(user.id, session, field('title'), field('emoji'), field('photo'), field('color'), field('notes'), field('url'), user.app, now),
    // At most 500 tiles wait per user: the ones updated longest ago go first.
    db.prepare('DELETE FROM mcp_tiles WHERE user_id = ? AND seq <= (SELECT seq FROM mcp_tiles WHERE user_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?)').bind(user.id, user.id, LIMITS.tiles),
  ]);
  const text = tile.session
    ? "Saved. Roost shows it once the user's Mac picks it up."
    : `Saved. This chat's Roost key is ${session}. Pass session: "${session}" on every later set_tile call in this chat, or the chat gets a second tile.`;
  return { content: [{ type: 'text', text }] };
}

/**
 * GET /api/cloud/tiles?ack=<cursor>: first drops what the Mac applied (up to the cursor of its last pick-up), then
 * returns what waits, at most 200 at a time, with a new cursor, each tile with the app of the sign-in that set it. A
 * pick-up whose answer got lost comes again, and an update that arrives after a pick-up gets a newer number, so an ack
 * never drops it.
 */
async function pickUp(request, db, url) {
  const me = await authenticate(request, db);
  const ack = Number(url.searchParams.get('ack') ?? 0) || 0;
  const now = Date.now();
  await db.prepare('DELETE FROM mcp_tiles WHERE user_id = ? AND (seq <= ? OR updated_at < ?)').bind(me.id, ack, now - TILE_MS).run();
  const { results } = await db.prepare('SELECT * FROM mcp_tiles WHERE user_id = ? ORDER BY seq LIMIT ?').bind(me.id, LIMITS.page).all();
  const tiles = results.map((row) => {
    const patch = {};
    for (const key of FIELDS.slice(1)) if (row[key] !== null) patch[key] = JSON.parse(row[key]);
    return { session: row.session, app: row.app ?? 'other', patch, at: row.updated_at };
  });
  return json({ tiles, cursor: results.length ? results[results.length - 1].seq : ack });
}
