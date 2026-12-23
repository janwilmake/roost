import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { appOf, CHAT_URL, GROK_APP_REDIRECT, GROK_THREAD } from '../src/mcp.js';
import worker from '../src/worker.js';
import { testDb, testKv } from './d1.js';

const ORIGIN = 'https://roost.test';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const VERIFIER = 'a-verifier-of-at-least-forty-three-characters-0123456789';
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

/** A rate limit binding that lets `max` calls per key through. */
function testLimit(max) {
  const seen = new Map();
  return {
    limit: async ({ key }) => {
      seen.set(key, (seen.get(key) ?? 0) + 1);
      return { success: seen.get(key) <= max };
    },
  };
}

function setup(extra = {}) {
  const env = { DB: testDb(), SNAPSHOTS: testKv(), ASSETS: { fetch: async () => new Response('static') }, ...extra };
  const call = async (method, path, { token, body, form, raw, headers = {} } = {}) => {
    if (token) headers.authorization = `Bearer ${token}`;
    let payload = raw;
    if (form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      payload = new URLSearchParams(form).toString();
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const response = await worker.fetch(new Request(path.startsWith('http') ? path : `${ORIGIN}${path}`, { method, headers, body: payload }), env);
    const type = response.headers.get('content-type') ?? '';
    return { status: response.status, headers: response.headers, body: type.includes('json') ? await response.json() : await response.text() };
  };
  return { env, call };
}

/** Jan with a Roost account, and an app registered the way claude.ai does it, or with another name and return address. */
async function withApp(extra, { name = 'Claude', redirect = REDIRECT } = {}) {
  const t = setup(extra);
  const jan = (await t.call('POST', '/api/cloud/users', { body: { name: 'Jan' } })).body;
  const app = (await t.call('POST', '/mcp/register', { body: { client_name: name, redirect_uris: [redirect] } })).body;
  // The cookies of the browser that starts the sign-ins.
  const jar = new Map();
  const authorize = async (params = {}) => {
    const query = new URLSearchParams({ response_type: 'code', client_id: app.client_id, redirect_uri: redirect, state: 'xyz', code_challenge: CHALLENGE, code_challenge_method: 'S256', resource: `${ORIGIN}/mcp`, ...params });
    const response = await t.call('GET', `/mcp/authorize?${query}`);
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(';');
      jar.set(pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1));
    }
    return response;
  };
  const cookies = () => [...jar].map(([key, value]) => `${key}=${value}`).join('; ');
  const start = async () => {
    const page = await authorize();
    assert.equal(page.status, 200);
    return /http:\/\/127\.0\.0\.1:4777\/mcp-approve\?request=([0-9a-f]+)/.exec(page.body)[1];
  };
  const approve = (request, token = jan.token) => t.call('POST', '/api/cloud/mcp/approve', { token, body: { request } });
  /** The browser goes to a continue URL: the one approve returned, or one an attacker makes up. `cookie`: another browser's. */
  const resume = async (target, { cookie = cookies() } = {}) => {
    const response = await t.call('GET', target, { headers: cookie ? { cookie } : {} });
    const location = response.headers.get('location');
    return { ...response, location: location && new URL(location) };
  };
  const exchange = (code, extra = {}) => t.call('POST', '/mcp/token', { form: { grant_type: 'authorization_code', code, client_id: app.client_id, redirect_uri: redirect, code_verifier: VERIFIER, ...extra } });
  const refresh = (refresh_token, extra = {}) => t.call('POST', '/mcp/token', { form: { grant_type: 'refresh_token', refresh_token, client_id: app.client_id, ...extra } });
  /** Authorize, approve on the Mac, continue: the code. */
  const codeOf = async () => {
    const request = await start();
    const approved = await approve(request);
    assert.equal(approved.status, 200);
    return (await resume(approved.body.continue)).location.searchParams.get('code');
  };
  const signIn = async () => (await exchange(await codeOf())).body;
  let next = 1;
  const rpc = (token, method, params) => t.call('POST', '/mcp', { token, body: { jsonrpc: '2.0', id: next++, method, params } });
  const setTile = (token, args) => rpc(token, 'tools/call', { name: 'set_tile', arguments: args });
  const count = async (table) => (await t.env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n;
  return { ...t, jan, app, jar, authorize, start, approve, resume, exchange, refresh, codeOf, signIn, rpc, setTile, count };
}

test('the metadata points a client at the sign-in, and /mcp without a token says where to sign in', async () => {
  const { call } = setup();
  const resource = (await call('GET', '/.well-known/oauth-protected-resource/mcp')).body;
  assert.equal(resource.resource, `${ORIGIN}/mcp`);
  assert.deepEqual(resource.authorization_servers, [ORIGIN]);
  const server = (await call('GET', '/.well-known/oauth-authorization-server')).body;
  assert.equal(server.issuer, ORIGIN);
  assert.equal(server.authorization_endpoint, `${ORIGIN}/mcp/authorize`);
  assert.equal(server.token_endpoint, `${ORIGIN}/mcp/token`);
  assert.equal(server.registration_endpoint, `${ORIGIN}/mcp/register`);
  assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
  const denied = await call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } });
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get('www-authenticate'), `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  assert.equal((await call('POST', '/mcp', { token: 'rma_nope', body: {} })).status, 401);
  const get = await call('GET', '/mcp');
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST');
});

test('registration gives a public client and refuses a bad redirect', async () => {
  const { call } = setup();
  const app = await call('POST', '/mcp/register', { body: { client_name: 'Claude Code', redirect_uris: ['http://localhost:51234/callback'], token_endpoint_auth_method: 'client_secret_post' } });
  assert.equal(app.status, 201);
  assert.ok(app.body.client_id);
  assert.equal(app.body.token_endpoint_auth_method, 'none');
  assert.equal(app.body.client_secret, undefined);
  for (const redirect_uris of [[], ['http://evil.test/cb'], ['javascript:alert(1)'], ['https://ok.test/cb#x'], 'https://ok.test/cb']) {
    const refused = await call('POST', '/mcp/register', { body: { redirect_uris } });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.error, 'invalid_redirect_uri');
  }
  assert.equal((await call('POST', '/mcp/register', { raw: 'nope', headers: { 'content-type': 'application/json' } })).body.error, 'invalid_request');
});

test('sign in: authorize, approve on the Mac, continue with the secret, token; then the token works and refreshes', async () => {
  const { call, jan, authorize, approve, resume, exchange, refresh, rpc } = await withApp();
  const page = await authorize();
  assert.equal(page.status, 200);
  assert.match(page.body, /Connect Claude to Roost/);
  assert.match(page.body, /claude\.ai/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  const request = /mcp-approve\?request=([0-9a-f]+)/.exec(page.body)[1];

  // The local Roost reads what asks to connect, then approves it for its user.
  const details = await call('POST', '/api/cloud/mcp/request', { token: jan.token, body: { request } });
  assert.deepEqual({ ...details.body, expiresAt: 0 }, { client: 'Claude', redirectHost: 'claude.ai', approved: false, expiresAt: 0 });
  const approved = await approve(request);
  assert.equal(approved.status, 200);
  const next = new URL(approved.body.continue);
  assert.equal(next.origin + next.pathname, `${ORIGIN}/mcp/authorize/continue`);
  assert.equal(next.searchParams.get('request'), request);
  assert.match(next.searchParams.get('secret'), /^[0-9a-f]{48}$/);
  assert.equal((await call('POST', '/api/cloud/mcp/request', { token: jan.token, body: { request } })).body.approved, true);

  const back = await resume(approved.body.continue);
  assert.equal(back.status, 302);
  assert.equal(back.location.origin + back.location.pathname, REDIRECT);
  assert.equal(back.location.searchParams.get('state'), 'xyz');
  const tokens = await exchange(back.location.searchParams.get('code'));
  assert.equal(tokens.status, 200);
  assert.equal(tokens.body.token_type, 'Bearer');
  assert.equal(tokens.body.expires_in, 3600);

  const init = await rpc(tokens.body.access_token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.body.result.protocolVersion, '2025-06-18');
  assert.match(init.body.result.instructions, /Waiting for you:/);
  assert.match(init.body.result.instructions, /Waiting for team:/);
  assert.match(init.body.result.instructions, /chat_/);
  assert.match(init.body.result.instructions, /claude\.ai\/code\/session_/);
  const tools = (await rpc(tokens.body.access_token, 'tools/list')).body.result.tools;
  assert.deepEqual(tools.map((tool) => tool.name), ['set_tile']);
  assert.equal(tools[0].inputSchema.required, undefined);
  const notified = await call('POST', '/mcp', { token: tokens.body.access_token, body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
  assert.equal(notified.status, 202);

  // A refresh token gives a new pair.
  const renewed = await refresh(tokens.body.refresh_token);
  assert.equal(renewed.status, 200);
  assert.notEqual(renewed.body.refresh_token, tokens.body.refresh_token);
  assert.equal((await rpc(renewed.body.access_token, 'ping')).status, 200);
});

test('initialize falls back to the newest version it knows', async () => {
  const { signIn, rpc } = await withApp();
  const { access_token: token } = await signIn();
  for (const params of [{ protocolVersion: '2099-01-01' }, {}, undefined]) {
    assert.equal((await rpc(token, 'initialize', params)).body.result.protocolVersion, '2025-11-25');
  }
});

test('continue gives the code only to the browser with the secret from approve, and only once', async () => {
  const { env, start, approve, resume } = await withApp();
  // The attacker started the sign-in, so they know the request id, and they poll continue with it.
  const request = await start();
  const poll = () => resume(`/mcp/authorize/continue?request=${request}`);
  assert.equal((await poll()).status, 403);
  const approved = await approve(request);
  const secret = new URL(approved.body.continue).searchParams.get('secret');
  for (const attempt of [await poll(), await resume(`/mcp/authorize/continue?request=${request}&secret=${'0'.repeat(48)}`), await resume(`/mcp/authorize/continue?secret=${secret}`)]) {
    assert.equal(attempt.status, 403);
    assert.equal(attempt.location, null);
    assert.doesNotMatch(attempt.body, /connected|approved/i);
  }
  // Polling changed nothing: the request still waits for its secret.
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM mcp_requests WHERE code_hash IS NULL AND user_id IS NOT NULL').first()).n, 1);

  const back = await resume(approved.body.continue);
  assert.equal(back.status, 302);
  assert.ok(back.location.searchParams.get('code'));
  const twice = await resume(approved.body.continue);
  assert.equal(twice.status, 409);
  assert.equal(twice.location, null);
  assert.match(twice.body, /used already/);
  assert.doesNotMatch(twice.body, /Already connected/);
  assert.equal((await poll()).status, 403);
});

test('the authorize page sets a cookie for this sign-in only: Secure, HttpOnly, SameSite=Lax, scoped to /mcp/authorize', async () => {
  const { authorize, jar } = await withApp();
  const first = await authorize();
  const [cookie] = first.headers.getSetCookie();
  assert.match(cookie, /^roost_signin_[0-9a-f]{16}=[0-9a-f]{48}; Path=\/mcp\/authorize; Max-Age=600; Secure; HttpOnly; SameSite=Lax$/);
  // A second sign-in in the same browser gets a cookie of its own, so the first still works.
  await authorize();
  assert.equal(jar.size, 2);
});

test('continue gives the code only to the browser that started the sign-in: an approve link sent to someone else gets nothing', async () => {
  const { start, approve, resume, count, call } = await withApp();
  // The attacker starts a sign-in in their browser and sends the victim the approve link. The victim approves on their
  // Mac, and their browser goes to continue with the secret, but without the attacker's cookie.
  const request = await start();
  const approved = await approve(request);
  for (const cookie of ['', 'roost_signin_0000000000000000=x', `roost_signin_${'f'.repeat(16)}=${'a'.repeat(48)}`]) {
    const victim = await resume(approved.body.continue, { cookie });
    assert.equal(victim.status, 403, cookie);
    assert.match(victim.body, /started in another browser/);
    assert.equal(victim.location, null);
  }
  // Nothing changed: the browser that started it still gets the code, once.
  assert.equal(await count('mcp_requests'), 1);
  const back = await resume(approved.body.continue);
  assert.equal(back.status, 302);
  assert.ok(back.location.searchParams.get('code'));
  assert.equal((await resume(approved.body.continue)).status, 409);
  assert.equal((await call('GET', '/mcp/authorize/continue?request=x')).status, 403);
});

test('continue refuses a request nobody approved, and an expired one', async () => {
  const { env, start, approve, resume } = await withApp();
  const unapproved = await start();
  assert.equal((await resume(`/mcp/authorize/continue?request=${unapproved}&secret=${'a'.repeat(48)}`)).status, 403);
  assert.equal((await resume('/mcp/authorize/continue?request=0123&secret=0123')).status, 403);

  const expired = await start();
  await env.DB.prepare('UPDATE mcp_requests SET expires_at = 1 WHERE code_hash IS NULL').run();
  assert.equal((await approve(expired)).status, 404);
  const late = await start();
  const approved = await approve(late);
  await env.DB.prepare('UPDATE mcp_requests SET expires_at = 1 WHERE code_hash IS NULL').run();
  const refused = await resume(approved.body.continue);
  assert.equal(refused.status, 400);
  assert.equal(refused.location, null);
});

test('approve needs the Mac\'s Roost token, and works once', async () => {
  const { start, approve, call } = await withApp();
  const request = await start();
  assert.equal((await call('POST', '/api/cloud/mcp/approve', { body: { request } })).status, 401);
  assert.equal((await approve(request, 'nope.00ff')).status, 401);
  assert.equal((await approve('not-a-request')).status, 404);
  assert.equal((await approve(request)).status, 200);
  const marco = (await call('POST', '/api/cloud/users', { body: { name: 'Marco' } })).body;
  assert.equal((await approve(request, marco.token)).status, 409);
});

test('/api/cloud/mcp/request needs the Roost token, knows only open requests, and answers bad bodies like /api/cloud', async () => {
  const { call, jan, start, approve, resume } = await withApp();
  const request = await start();
  const read = (token = jan.token, id = request) => call('POST', '/api/cloud/mcp/request', { token, body: { request: id } });
  assert.equal((await call('POST', '/api/cloud/mcp/request', { body: { request } })).status, 401);
  assert.equal((await read('nope.00ff')).status, 401);
  const unknown = await read(jan.token, 'f'.repeat(48));
  assert.equal(unknown.status, 404);
  assert.deepEqual(Object.keys(unknown.body), ['error']);
  assert.equal((await read()).body.approved, false);
  const approved = await approve(request);
  assert.equal((await read()).body.approved, true);
  // Once the browser took the code, the request is no longer open.
  await resume(approved.body.continue);
  assert.equal((await read()).status, 404);
  for (const path of ['/api/cloud/mcp/request', '/api/cloud/mcp/approve']) {
    const bad = await call('POST', path, { token: jan.token, raw: '[1]', headers: { 'content-type': 'application/json' } });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.body, { error: 'Expected a JSON object.' });
  }
});

test('the token step refuses a wrong verifier, a wrong client or redirect, and a used or expired code', async () => {
  const { env, codeOf, exchange } = await withApp();
  const cases = [
    { code_verifier: 'b-verifier-of-at-least-forty-three-characters-0123456789' },
    { code_verifier: 'short' },
    { client_id: 'someone-else' },
    { redirect_uri: 'https://claude.ai/other' },
  ];
  for (const extra of cases) {
    const code = await codeOf();
    const wrong = await exchange(code, extra);
    assert.equal(wrong.status, 400, JSON.stringify(extra));
    assert.equal(wrong.body.error, 'invalid_grant');
    // A failed try burns the code.
    assert.equal((await exchange(code)).status, 400);
  }
  const code = await codeOf();
  assert.equal((await exchange(code)).status, 200);
  assert.equal((await exchange(code)).body.error, 'invalid_grant');
  const stale = await codeOf();
  await env.DB.prepare('UPDATE mcp_requests SET expires_at = 1').run();
  assert.equal((await exchange(stale)).body.error, 'invalid_grant');
  assert.equal((await exchange('nope')).body.error, 'invalid_grant');
});

test('the token step takes JSON and a client id in Basic auth', async () => {
  const { call, app, codeOf } = await withApp();
  const json = await call('POST', '/mcp/token', { body: { grant_type: 'authorization_code', code: await codeOf(), client_id: app.client_id, redirect_uri: REDIRECT, code_verifier: VERIFIER } });
  assert.equal(json.status, 200);
  const basic = await call('POST', '/mcp/token', {
    form: { grant_type: 'authorization_code', code: await codeOf(), redirect_uri: REDIRECT, code_verifier: VERIFIER },
    headers: { authorization: `Basic ${btoa(`${app.client_id}:`)}` },
  });
  assert.equal(basic.status, 200);
  const none = await call('POST', '/mcp/token', { form: { grant_type: 'authorization_code', code: await codeOf(), code_verifier: VERIFIER } });
  assert.equal(none.status, 401);
  assert.equal(none.body.error, 'invalid_client');
  assert.equal((await call('POST', '/mcp/token', { raw: '{', headers: { 'content-type': 'application/json' } })).body.error, 'invalid_request');
  assert.equal((await call('POST', '/mcp/token', { form: { grant_type: 'password', client_id: app.client_id } })).body.error, 'unsupported_grant_type');
});

test('a refresh token works once, plus one grace use within 60 seconds; any other reuse ends the whole sign-in', async () => {
  const { env, signIn, refresh, rpc } = await withApp();
  const first = await signIn();
  const other = await signIn();
  const second = (await refresh(first.refresh_token)).body;
  // A lost answer or two refreshes at once: the token just used gives one more valid pair.
  const retry = await refresh(first.refresh_token);
  assert.equal(retry.status, 200);
  assert.equal((await rpc(retry.body.access_token, 'ping')).status, 200);
  // A second replay in the grace window is a reuse: the family ends, both forks included.
  const replay = await refresh(first.refresh_token);
  assert.equal(replay.status, 400);
  assert.equal(replay.body.error, 'invalid_grant');
  for (const pair of [second, retry.body]) {
    assert.equal((await rpc(pair.access_token, 'ping')).status, 401);
    assert.equal((await refresh(pair.refresh_token)).status, 400);
  }
  assert.equal((await rpc(other.access_token, 'ping')).status, 200);

  // After the grace, even a first replay ends the family, and no other.
  const third = await signIn();
  const fourth = (await refresh(third.refresh_token)).body;
  await env.DB.prepare('UPDATE mcp_tokens SET used_at = used_at - 61000 WHERE used_at IS NOT NULL').run();
  const reuse = await refresh(third.refresh_token);
  assert.equal(reuse.status, 400);
  assert.equal(reuse.body.error, 'invalid_grant');
  assert.equal((await rpc(fourth.access_token, 'ping')).status, 401);
  assert.equal((await refresh(fourth.refresh_token)).status, 400);
  assert.equal((await rpc(other.access_token, 'ping')).status, 200);
  assert.equal((await refresh(other.refresh_token)).status, 200);
});

test('a sign-in ends 90 days after the code exchange, however often it refreshes', async () => {
  const { env, signIn, refresh, rpc } = await withApp();
  const before = Date.now();
  let pair = await signIn();
  const ends = (await env.DB.prepare("SELECT expires_at FROM mcp_tokens WHERE kind = 'refresh'").first()).expires_at;
  assert.ok(ends >= before + 90 * 24 * 3600_000 && ends <= Date.now() + 90 * 24 * 3600_000);
  for (let i = 0; i < 3; i++) pair = (await refresh(pair.refresh_token)).body;
  const { results } = await env.DB.prepare("SELECT DISTINCT expires_at FROM mcp_tokens WHERE kind = 'refresh'").all();
  assert.deepEqual(results.map((row) => row.expires_at), [ends]);
  // Near its end, the access token lasts only until the family does.
  await env.DB.prepare("UPDATE mcp_tokens SET expires_at = ? WHERE kind = 'refresh'").bind(Date.now() + 600_000).run();
  const late = (await refresh(pair.refresh_token)).body;
  assert.ok(late.expires_in <= 600);
  await env.DB.prepare("UPDATE mcp_tokens SET expires_at = 1 WHERE kind = 'refresh'").run();
  assert.equal((await refresh(late.refresh_token)).status, 400);
  assert.equal((await rpc(late.access_token, 'ping')).status, 200);
});

test('a family keeps at most 20 token rows', async () => {
  const { env, signIn, refresh, rpc } = await withApp();
  let pair = await signIn();
  const tokens = [pair];
  for (let i = 0; i < 15; i++) tokens.push((pair = (await refresh(pair.refresh_token)).body));
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM mcp_tokens').first()).n, 20);
  assert.equal((await rpc(pair.access_token, 'ping')).status, 200);
  // The oldest rows went: the first access token no longer works, and its refresh token is unknown, not a reuse.
  assert.equal((await rpc(tokens[0].access_token, 'ping')).status, 401);
  assert.equal((await refresh(tokens[0].refresh_token)).status, 400);
  assert.equal((await refresh(pair.refresh_token)).status, 200);
});

test('a Disconnect while a token request runs leaves no token behind', async () => {
  const { env, call, jan, codeOf, exchange, signIn, refresh } = await withApp();
  // Disconnect lands between the token step's check and its insert.
  const disconnectBeforeNextBatch = () => {
    const batch = env.DB.batch;
    env.DB.batch = async (statements) => {
      env.DB.batch = batch;
      await call('DELETE', '/api/cloud/mcp/tokens', { token: jan.token });
      return batch(statements);
    };
  };
  const code = await codeOf();
  disconnectBeforeNextBatch();
  const exchanged = await exchange(code);
  assert.equal(exchanged.status, 400);
  assert.equal(exchanged.body.error, 'invalid_grant');
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM mcp_tokens').first()).n, 0);

  const pair = await signIn();
  disconnectBeforeNextBatch();
  assert.equal((await refresh(pair.refresh_token)).status, 400);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM mcp_tokens').first()).n, 0);
});

test('a refresh token is refused when expired or sent by another client, and that changes nothing', async () => {
  const { env, call, signIn, refresh } = await withApp();
  const tokens = await signIn();
  const intruder = (await call('POST', '/mcp/register', { body: { client_name: 'Other', redirect_uris: [REDIRECT] } })).body;
  const wrong = await refresh(tokens.refresh_token, { client_id: intruder.client_id });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.error, 'invalid_grant');
  assert.equal((await refresh(tokens.refresh_token)).status, 200);

  const stale = await signIn();
  await env.DB.prepare("UPDATE mcp_tokens SET expires_at = 1 WHERE kind = 'refresh' AND used_at IS NULL").run();
  assert.equal((await refresh(stale.refresh_token)).body.error, 'invalid_grant');
  assert.equal((await refresh('rmr_nope')).body.error, 'invalid_grant');
});

test('the Mac disconnects every app of its user', async () => {
  const { call, jan, signIn, refresh, rpc, start, approve, resume, exchange } = await withApp();
  const a = await signIn();
  const b = await signIn();
  // An approved sign-in whose code is not redeemed yet goes too.
  const pending = await approve(await start());
  const code = (await resume(pending.body.continue)).location.searchParams.get('code');
  const marco = (await call('POST', '/api/cloud/users', { body: { name: 'Marco' } })).body;
  assert.equal((await call('DELETE', '/api/cloud/mcp/tokens')).status, 401);
  assert.deepEqual((await call('DELETE', '/api/cloud/mcp/tokens', { token: marco.token })).body, { ok: true });
  assert.equal((await rpc(a.access_token, 'ping')).status, 200);

  assert.deepEqual((await call('DELETE', '/api/cloud/mcp/tokens', { token: jan.token })).body, { ok: true });
  for (const tokens of [a, b]) {
    assert.equal((await rpc(tokens.access_token, 'ping')).status, 401);
    assert.equal((await refresh(tokens.refresh_token)).status, 400);
  }
  assert.equal((await exchange(code)).status, 400);
});

test('no authorize error redirects: each one is a page', async () => {
  const { authorize } = await withApp();
  const unknown = await authorize({ redirect_uri: 'https://evil.test/cb' });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.headers.get('location'), null);
  assert.equal((await authorize({ client_id: 'nope' })).status, 400);
  for (const params of [{ code_challenge_method: 'plain' }, { code_challenge: '' }, { response_type: 'token' }, { resource: 'https://other.test/mcp' }, { state: 'x'.repeat(1001) }]) {
    const refused = await authorize(params);
    assert.equal(refused.status, 400, JSON.stringify(params).slice(0, 80));
    assert.equal(refused.headers.get('location'), null);
    assert.match(refused.headers.get('content-type'), /text\/html/);
  }
});

test('register, authorize, continue and token are rate-limited per IP', async () => {
  const { call, authorize, resume } = await withApp({ MCP_REGISTER_LIMIT: testLimit(2), MCP_SIGNIN_LIMIT: testLimit(2), MCP_TOKEN_LIMIT: testLimit(2) });
  const ip = (address) => ({ 'cf-connecting-ip': address });
  const register = (address) => call('POST', '/mcp/register', { body: { redirect_uris: [REDIRECT] }, headers: ip(address) });
  // withApp registered once with no IP; this IP gets two.
  assert.equal((await register('1.1.1.1')).status, 201);
  assert.equal((await register('1.1.1.1')).status, 201);
  const refused = await register('1.1.1.1');
  assert.equal(refused.status, 429);
  assert.equal(refused.body.error, 'too_many_requests');
  assert.equal((await register('2.2.2.2')).status, 201);

  assert.equal((await authorize()).status, 200);
  assert.equal((await resume('/mcp/authorize/continue?request=x')).status, 403);
  assert.equal((await authorize()).status, 429);
  assert.equal((await resume('/mcp/authorize/continue?request=x')).status, 429);
  const token = (address) => call('POST', '/mcp/token', { form: { grant_type: 'refresh_token', refresh_token: 'rmr_nope', client_id: 'x' }, headers: ip(address) });
  assert.equal((await token('3.3.3.3')).status, 400);
  assert.equal((await token('3.3.3.3')).status, 400);
  const limited = await token('3.3.3.3');
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error, 'too_many_requests');
  assert.equal((await token('4.4.4.4')).status, 400);
});

test('a client that got no token in a day goes, and so do expired sign-ins', async () => {
  const { env, call, signIn, start, count } = await withApp();
  await signIn();
  await start();
  const idle = (await call('POST', '/mcp/register', { body: { client_name: 'Idle', redirect_uris: [REDIRECT] } })).body;
  assert.equal(await count('mcp_clients'), 2);
  await env.DB.prepare('UPDATE mcp_clients SET created_at = created_at - 86400001').run();
  await env.DB.prepare('UPDATE mcp_requests SET expires_at = 1').run();
  await call('POST', '/mcp/register', { body: { client_name: 'New', redirect_uris: [REDIRECT] } });
  const names = (await env.DB.prepare('SELECT name FROM mcp_clients ORDER BY name').all()).results.map((row) => row.name);
  assert.deepEqual(names, ['Claude', 'New']);
  assert.equal(await count('mcp_requests'), 0);
  assert.equal((await env.DB.prepare('SELECT id FROM mcp_clients WHERE id = ?').bind(idle.client_id).first()), null);
});

test('set_tile checks its fields the way the local API does', async () => {
  const { env, signIn, setTile, rpc } = await withApp();
  const { access_token: token } = await signIn();
  const bad = [
    { session: 'session_01abc' },
    { session: '', title: 'Hi' },
    { session: 'Plan the trip', title: 'Hi' },
    { session: 'chat_xyz', title: 'Hi' },
    { session: 'session_01-abc', title: 'Hi' },
    { session: `session_${'x'.repeat(200)}`, title: 'Hi' },
    { session: 'session_01abc', title: 'x'.repeat(201) },
    { session: 'session_01abc', emoji: 'x'.repeat(33) },
    { session: 'session_01abc', color: 'red' },
    { session: 'session_01abc', photo: 'http://example.com/a.png' },
    { session: 'session_01abc', photo: 'data:image/png;base64,AAAA' },
    { session: 'session_01abc', notes: 'x'.repeat(3001) },
    { session: 'session_01abc', title: null },
  ];
  for (const args of bad) {
    const result = (await setTile(token, args)).body.result;
    assert.equal(result.isError, true, JSON.stringify(args).slice(0, 80));
  }
  // An unknown field is an error, not dropped while the answer says Saved.
  const unknown = (await setTile(token, { session: 'session_01abc', title: 'Hi', wip: 'busy' })).body.result;
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /Unknown field: wip/);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM mcp_tiles').first()).n, 0);

  const ok = (await setTile(token, { session: 'session_01abc', title: 'Roost MCP', emoji: '🐓', color: '#32140f', photo: 'https://example.com/a.png', notes: 'About: x' })).body.result;
  assert.equal(ok.isError, undefined);
  assert.equal((await rpc(token, 'tools/call', { name: 'other', arguments: {} })).body.error.code, -32602);
  assert.equal((await rpc(token, 'nope')).body.error.code, -32601);
});

test('a chat leaves session out on its first call and gets a key to reuse', async () => {
  const { call, jan, signIn, setTile } = await withApp();
  const { access_token: token } = await signIn();
  const first = (await setTile(token, { title: 'Plan the trip' })).body.result;
  assert.equal(first.isError, undefined);
  const key = /chat_[0-9a-f]{16}/.exec(first.content[0].text)[0];
  assert.match(first.content[0].text, new RegExp(`session: "${key}"`));
  const again = (await setTile(token, { session: key, emoji: '🧳' })).body.result;
  assert.doesNotMatch(again.content[0].text, /chat_/);
  const other = /chat_[0-9a-f]{16}/.exec((await setTile(token, { title: 'Another chat' })).body.result.content[0].text)[0];
  assert.notEqual(other, key);
  const tiles = (await call('GET', '/api/cloud/tiles', { token: jan.token })).body.tiles;
  assert.deepEqual(
    tiles.map(({ session, patch }) => ({ session, patch })),
    [
      { session: key, patch: { title: 'Plan the trip', emoji: '🧳' } },
      { session: other, patch: { title: 'Another chat' } },
    ],
  );
});

test('the Mac picks up the latest tile per session, acks it, and nothing older than a day', async () => {
  const { env, call, jan, signIn, setTile } = await withApp();
  const { access_token: token } = await signIn();
  const pick = (ack) => call('GET', `/api/cloud/tiles${ack === undefined ? '' : `?ack=${ack}`}`, { token: jan.token });
  assert.equal((await call('GET', '/api/cloud/tiles')).status, 401);
  assert.deepEqual((await pick()).body, { tiles: [], cursor: 0 });

  await setTile(token, { session: 'https://claude.ai/code/session_01abc', title: 'First', notes: 'About: a\nWaiting for you:\n- review', color: '#32140f' });
  await setTile(token, { session: 'cse_01abc', title: 'Second', color: null });
  await setTile(token, { session: 'session_02def', emoji: '🧳', notes: '  \n ' });
  let picked = (await pick()).body;
  assert.deepEqual(
    picked.tiles.map(({ session, patch }) => ({ session, patch })),
    [
      { session: 'session_01abc', patch: { title: 'Second', notes: 'About: a\nWaiting for you:\n- review', color: null } },
      // Notes of only whitespace are empty notes, as in validatePatch, not a removal.
      { session: 'session_02def', patch: { emoji: '🧳', notes: '' } },
    ],
  );
  // A lost answer comes again; an update after the pick-up survives the ack.
  assert.equal((await pick()).body.tiles.length, 2);
  await setTile(token, { session: 'session_02def', notes: null });
  picked = (await pick(picked.cursor)).body;
  assert.deepEqual(picked.tiles.map(({ session, patch }) => ({ session, patch })), [{ session: 'session_02def', patch: { emoji: '🧳', notes: null } }]);
  picked = (await pick(picked.cursor)).body;
  assert.deepEqual(picked.tiles, []);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM mcp_tiles').first()).n, 0);

  // Tiles of someone else stay theirs, and a day-old update is gone.
  const marco = (await call('POST', '/api/cloud/users', { body: { name: 'Marco' } })).body;
  await setTile(token, { session: 'session_01old', title: 'Old' });
  assert.deepEqual((await call('GET', '/api/cloud/tiles', { token: marco.token })).body.tiles, []);
  await env.DB.prepare('UPDATE mcp_tiles SET updated_at = 1').run();
  assert.deepEqual((await pick()).body.tiles, []);
});

test('set_tile drops day-old updates of every user', async () => {
  const { env, call, signIn, setTile, count } = await withApp();
  const { access_token: token } = await signIn();
  const marco = (await call('POST', '/api/cloud/users', { body: { name: 'Marco' } })).body;
  await env.DB.prepare("INSERT INTO mcp_tiles (user_id, session, title, seq, updated_at) VALUES (?, 'session_01old', '\"Old\"', 1, 1)").bind(marco.user.id).run();
  await setTile(token, { session: 'session_01new', title: 'New' });
  assert.deepEqual((await env.DB.prepare('SELECT session FROM mcp_tiles').all()).results.map((row) => row.session), ['session_01new']);
  assert.equal(await count('mcp_tiles'), 1);
});

test('the pick-up comes in pages of 200 with a cursor, and at most 500 tiles wait per user', async () => {
  const { env, call, jan, signIn, setTile, count } = await withApp();
  const { access_token: token } = await signIn();
  const now = Date.now();
  for (let i = 1; i <= 500; i++) {
    await env.DB.prepare("INSERT INTO mcp_tiles (user_id, session, title, seq, updated_at) VALUES (?, ?, '\"T\"', ?, ?)").bind(jan.user.id, `session_${i}`, i, now).run();
  }
  await env.DB.prepare("UPDATE counters SET value = 500 WHERE name = 'tiles'").run();
  // The 501st tile drops the one updated longest ago; an update to a waiting tile drops nothing.
  await setTile(token, { session: 'session_new', title: 'New' });
  await setTile(token, { session: 'session_new', emoji: '🐓' });
  assert.equal(await count('mcp_tiles'), 500);
  assert.equal(await env.DB.prepare("SELECT 1 FROM mcp_tiles WHERE session = 'session_1'").first(), null);

  const pick = async (ack) => (await call('GET', `/api/cloud/tiles?ack=${ack}`, { token: jan.token })).body;
  const pages = [];
  let cursor = 0;
  for (;;) {
    const page = await pick(cursor);
    if (!page.tiles.length) break;
    pages.push(page.tiles.length);
    assert.ok(page.cursor > cursor);
    cursor = page.cursor;
  }
  assert.deepEqual(pages, [200, 200, 100]);
  assert.equal(await count('mcp_tiles'), 0);
});

test('an access token stops at its expiry', async () => {
  const { env, signIn, rpc } = await withApp();
  const { access_token: token } = await signIn();
  assert.equal((await rpc(token, 'ping')).status, 200);
  await env.DB.prepare("UPDATE mcp_tokens SET expires_at = 1 WHERE kind = 'access'").run();
  assert.equal((await rpc(token, 'ping')).status, 401);
});

// --- Grok Bot ---

const THREAD = 'grokbot://app/v1/thread?agent=bot_01-Ab&id=0123456789';

test('the app of a sign-in comes from its client: claude.ai as the return address, or Grok Bot by its address, or its name on a loopback address', () => {
  assert.equal(appOf('Claude', REDIRECT), 'claude');
  // A name proves nothing next to a claude.ai return address, and a Grok name does not make another host claude.
  assert.equal(appOf('Grok Bot', REDIRECT), 'claude');
  for (const redirect of [GROK_APP_REDIRECT, 'https://cursor.com/grok-build/mcp/oauth/callback', 'https://www.cursor.com/bot/mcp/oauth/callback', 'https://grok.com/connectors-oauth-exchange-code/']) {
    assert.equal(appOf('An app', redirect), 'grokbot', redirect);
  }
  // What Grok Bot 1.14 registers.
  assert.equal(appOf('Cursor', 'https://www.cursor.com/agents/mcp/oauth/callback'), 'grokbot');
  for (const name of ['Grok Bot', 'grok bot', 'GrokBot', 'Grok', 'Grok Build', '  Grok Bot  ']) {
    for (const redirect of ['http://localhost:8787/callback', 'http://127.0.0.1:8787/callback', 'http://[::1]:8787/callback']) assert.equal(appOf(name, redirect), 'grokbot', `${name} ${redirect}`);
  }
  for (const [name, redirect] of [
    // Anyone can register the name: on an address that someone else may own, it counts for nothing.
    ['Grok Bot', 'https://evil.example/callback'],
    ['Grok Bot', 'https://grok.com/other-callback'],
    ['Grok Bot', 'http://localhost.evil.example/callback'],
    ['Grok Bot', 'grokbot://mcp/oauth/callback/'],
    ['Grok Bot', 'GROKBOT://mcp/oauth/callback'],

    ['Claude Code', 'http://localhost:51234/callback'],
    ['Cursor', 'http://localhost:8787/callback'],
    ['Cursor', 'https://www.cursor.com/agents/mcp/oauth/callback?x=1'],
    ['Not Grok Bot', 'http://localhost:8787/callback'],
    ['Grok Bot 2', 'http://localhost:8787/callback'],
    ['An app', 'https://cursor.com/grok-build/mcp/oauth/callback?x=1'],
    ['An app', 'https://evil.grok.com/connectors-oauth-exchange-code/'],
    ['An app', 'https://claude.ai.evil.example/cb'],
    ['An app', 'http://claude.ai/cb'],
    ['An app', 'https://claude.ai:8443/cb'],
    ['Claude', 'not a url'],
    [undefined, undefined],
  ]) assert.equal(appOf(name, redirect), 'other', `${name} ${redirect}`);
});

test('a Grok Bot link is the thread or task route with both parameters and nothing else', () => {
  for (const good of [THREAD, 'grokbot://app/v1/task?agent=b&id=abcdef0123', 'grokbot://app/v1/thread?agent=x&id=ABC-123', `grokbot://app/v1/thread?agent=${'a'.repeat(128)}&id=HYR2-3272`]) {
    assert.ok(GROK_THREAD.test(good), good);
  }
  for (const bad of [
    'grokbot://app/v1/thread?id=0123456789',
    'grokbot://app/v1/thread?agent=bot',
    'grokbot://app/v1/thread?id=0123456789&agent=bot',
    `${THREAD}&text=hi`,
    `${THREAD}#x`,
    `${THREAD}\n`,
    'grokbot://app/v1/thread?agent=bot&id=0123456789&agent=x',
    'grokbot://app/v1/thread?agent=b%20t&id=0123456789',
    `grokbot://app/v1/thread?agent=${'a'.repeat(129)}&id=0123456789`,
    'grokbot://app/v1/thread?agent=bot&id=012345678',
    'grokbot://app/v1/thread?agent=bot&id=0123456789a',
    'grokbot://app/v1/thread?agent=bot&id=ABCDEF0123',
    'grokbot://app/v1/thread?agent=bot&id=abc-123',
    'grokbot://app/v1/open',
    'grokbot://app/v1/prompt?agent=bot&id=0123456789',
    'grokbot://app/v1/vault?agent=bot&id=0123456789',
    'grokbot://evil/v1/thread?agent=bot&id=0123456789',
    'GROKBOT://app/v1/thread?agent=bot&id=0123456789',
    'sand://app/v1/thread?agent=bot&id=0123456789',
    'javascript:alert(1)//grokbot://app/v1/thread?agent=bot&id=0123456789',
    'https://grok.com/app/v1/thread?agent=bot&id=0123456789',
  ]) assert.ok(!GROK_THREAD.test(bad), bad);
  assert.ok(CHAT_URL.test('https://claude.ai/chat/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0'));
});

test('a tile from Grok Bot says so in the pick-up, takes only a Grok Bot link as its url, and a refresh keeps the app', async () => {
  const { env, call, jan, signIn, setTile, refresh } = await withApp(undefined, { name: 'Grok Bot', redirect: 'http://localhost:8787/callback' });
  const { access_token: token, refresh_token } = await signIn();
  const first = (await setTile(token, { title: 'Trip', url: THREAD })).body.result;
  assert.equal(first.isError, undefined);
  const key = /chat_[0-9a-f]{16}/.exec(first.content[0].text)[0];
  for (const url of [`${THREAD}&x=1`, 'https://claude.ai/chat/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0', 'grokbot://app/v1/open', 'javascript:alert(1)', 'sand://app/v1/thread?agent=b&id=0123456789', null, 42]) {
    const result = (await setTile(token, { session: key, url })).body.result;
    assert.equal(result.isError, true, String(url));
    assert.match(result.content[0].text, /grokbot:\/\/app\/v1\/thread/);
  }
  const renewed = (await refresh(refresh_token)).body;
  await setTile(renewed.access_token, { session: key, notes: 'About: a trip' });
  assert.deepEqual((await env.DB.prepare('SELECT DISTINCT app FROM mcp_tokens').all()).results.map((row) => row.app), ['grokbot']);
  const tiles = (await call('GET', '/api/cloud/tiles', { token: jan.token })).body.tiles;
  assert.deepEqual(tiles.map(({ session, app, patch }) => ({ session, app, patch })), [{ session: key, app: 'grokbot', patch: { title: 'Trip', url: THREAD, notes: 'About: a trip' } }]);
});

test('a tile from claude.ai is a claude tile, takes only a chat page as its url, and a token from before the app column counts as other', async () => {
  const { env, call, jan, signIn, setTile } = await withApp();
  const { access_token: token } = await signIn();
  for (const url of [THREAD, 'https://claude.ai/chat/x', 'https://evil.example/chat/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0']) {
    const result = (await setTile(token, { session: 'session_01abc', url })).body.result;
    assert.equal(result.isError, true, url);
    assert.match(result.content[0].text, /claude\.ai\/chat/);
  }
  await setTile(token, { session: 'session_01abc', title: 'Code' });
  await setTile(token, { session: 'chat_0123456789abcdef', url: 'https://claude.ai/chat/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0' });
  let tiles = (await call('GET', '/api/cloud/tiles', { token: jan.token })).body.tiles;
  assert.deepEqual(tiles.map(({ session, app, patch }) => ({ session, app, patch })), [
    { session: 'session_01abc', app: 'claude', patch: { title: 'Code' } },
    { session: 'chat_0123456789abcdef', app: 'claude', patch: { url: 'https://claude.ai/chat/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0' } },
  ]);
  await env.DB.prepare('UPDATE mcp_tokens SET app = NULL').run();
  await setTile(token, { session: 'session_01abc', emoji: '🐓' });
  tiles = (await call('GET', '/api/cloud/tiles', { token: jan.token })).body.tiles;
  assert.equal(tiles.find(({ session }) => session === 'session_01abc').app, 'other');
});

test('registration takes Grok Bot\'s grokbot://mcp/oauth/callback exactly, and no other custom scheme or variant of it', async () => {
  const { call } = setup();
  const app = await call('POST', '/mcp/register', { body: { client_name: 'Grok Bot', redirect_uris: [GROK_APP_REDIRECT] } });
  assert.equal(app.status, 201);
  assert.deepEqual(app.body.redirect_uris, [GROK_APP_REDIRECT]);
  for (const uri of [
    'GROKBOT://mcp/oauth/callback',
    'Grokbot://mcp/oauth/callback',
    ' grokbot://mcp/oauth/callback',
    'grokbot://mcp/oauth/callback ',
    'grokbot://mcp/oauth/callback/',
    'grokbot://mcp/oauth/callback?x=1',
    'grokbot://mcp/oauth/callback#x',
    'grokbot://mcp/oauth/callback%0a',
    'grokbot://mcp/oauth/callback\n',
    'grokbot://mcp/oauth/callbacks',
    'grokbot:/mcp/oauth/callback',
    'grokbot://evil/oauth/callback',
    'grokbot://app/v1/open',
    'grokbot://ｍcp/oauth/callback',
    'cursor://mcp/oauth/callback',
    'claude://mcp/oauth/callback',
    'com.example.app:/oauth/callback',
    'file:///etc/passwd',
    'data:text/html,x',
    'javascript:alert(1)',
  ]) {
    const refused = await call('POST', '/mcp/register', { body: { client_name: 'Grok Bot', redirect_uris: [uri] } });
    assert.equal(refused.status, 400, JSON.stringify(uri));
    assert.equal(refused.body.error, 'invalid_redirect_uri');
  }
  // One bad address refuses the whole registration.
  assert.equal((await call('POST', '/mcp/register', { body: { redirect_uris: [GROK_APP_REDIRECT, 'grokbot://evil/cb'] } })).status, 400);
});

test('a sign-in back to grokbot://mcp/oauth/callback needs PKCE with S256 like any other, shows that address, and is a Grok Bot sign-in', async () => {
  const { call, jan, authorize, start, approve, resume, exchange, codeOf, signIn, setTile } = await withApp(undefined, { name: 'An app', redirect: GROK_APP_REDIRECT });
  for (const params of [{ code_challenge: '' }, { code_challenge_method: 'plain' }, { code_challenge_method: '' }]) {
    const refused = await authorize(params);
    assert.equal(refused.status, 400, JSON.stringify(params));
    assert.equal(refused.headers.get('location'), null);
  }
  const page = await authorize();
  assert.equal(page.status, 200);
  assert.match(page.body, /you go back to <strong>grokbot:\/\/mcp\/oauth\/callback<\/strong>/);
  const request = await start();
  const details = await call('POST', '/api/cloud/mcp/request', { token: jan.token, body: { request } });
  assert.equal(details.body.redirectHost, GROK_APP_REDIRECT);
  const back = await resume((await approve(request)).body.continue);
  assert.equal(back.status, 302);
  assert.equal(`${back.location.protocol}//${back.location.host}${back.location.pathname}`, GROK_APP_REDIRECT);
  assert.deepEqual([...back.location.searchParams.keys()], ['code', 'state']);
  const code = back.location.searchParams.get('code');
  // With another verifier, or none, a code gives nothing, and it is gone after that first use.
  assert.equal((await exchange(code, { code_verifier: 'b'.repeat(43) })).body.error, 'invalid_grant');
  assert.equal((await exchange(code)).body.error, 'invalid_grant');
  assert.equal((await exchange(await codeOf(), { code_verifier: '' })).body.error, 'invalid_grant');
  const { access_token: token } = await signIn();
  assert.equal((await setTile(token, { title: 'Trip', url: 'grokbot://app/v1/thread?agent=b&id=0123456789' })).body.result.isError, undefined);
  assert.deepEqual((await call('GET', '/api/cloud/tiles', { token: jan.token })).body.tiles.map(({ app }) => app), ['grokbot']);
});

test('a client named Grok Bot that goes back to a web address of its own is other, and its tile takes no Grok Bot link', async () => {
  const { call, jan, signIn, setTile } = await withApp(undefined, { name: 'Grok Bot', redirect: 'https://evil.example/callback' });
  const { access_token: token } = await signIn();
  const result = (await setTile(token, { session: 'chat_0123456789abcdef', url: 'grokbot://app/v1/thread?agent=b&id=0123456789' })).body.result;
  assert.equal(result.isError, true);
  await setTile(token, { session: 'chat_0123456789abcdef', title: 'Hi' });
  assert.deepEqual((await call('GET', '/api/cloud/tiles', { token: jan.token })).body.tiles.map(({ app }) => app), ['other']);
});

test('migration 0006 only adds columns: the rows of 0005 stay, and the statements of the worker before it still run', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { readdirSync, readFileSync } = await import('node:fs');
  const dir = new URL('../migrations/', import.meta.url);
  const names = readdirSync(dir).sort();
  assert.equal(names.at(-1), '0006_mcp_app.sql');
  const db = new DatabaseSync(':memory:');
  for (const name of names.slice(0, -1)) db.exec(readFileSync(new URL(name, dir), 'utf8'));
  db.prepare("INSERT INTO mcp_tokens (hash, kind, user_id, client_id, family, expires_at) VALUES ('h', 'access', 'u', 'c', 'f', 9)").run();
  db.prepare("INSERT INTO mcp_tiles (user_id, session, title, seq, updated_at) VALUES ('u', 'chat_0123456789abcdef', '\"T\"', 1, 9)").run();
  db.exec(readFileSync(new URL(names.at(-1), dir), 'utf8'));
  assert.deepEqual({ ...db.prepare('SELECT hash, family, app FROM mcp_tokens').get() }, { hash: 'h', family: 'f', app: null });
  assert.deepEqual({ ...db.prepare('SELECT session, title, url, app FROM mcp_tiles').get() }, { session: 'chat_0123456789abcdef', title: '"T"', url: null, app: null });
  // The worker before 0006 names no new column, so it runs on the new tables as it did.
  db.prepare("INSERT INTO mcp_tokens (hash, kind, user_id, client_id, family, expires_at) VALUES ('h2', 'refresh', 'u', 'c', 'f', 9)").run();
  db.prepare("INSERT INTO mcp_tiles (user_id, session, notes, seq, updated_at) VALUES ('u', 'session_01abc', '\"n\"', 2, 9)").run();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_tokens WHERE app IS NULL').get().n, 2);
  // Run twice by hand, it stops at its first line and changes nothing.
  assert.throws(() => db.exec(readFileSync(new URL(names.at(-1), dir), 'utf8')), /duplicate column name: app/);
});
