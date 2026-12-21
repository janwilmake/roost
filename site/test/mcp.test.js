import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import worker from '../src/worker.js';
import { testDb, testKv } from './d1.js';

const ORIGIN = 'https://roost.test';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const VERIFIER = 'a-verifier-of-at-least-forty-three-characters-0123456789';
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

function setup() {
  const env = { DB: testDb(), SNAPSHOTS: testKv(), ASSETS: { fetch: async () => new Response('static') } };
  const call = async (method, path, { token, body, form, headers = {} } = {}) => {
    if (token) headers.authorization = `Bearer ${token}`;
    let payload;
    if (form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      payload = new URLSearchParams(form).toString();
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const response = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers, body: payload }), env);
    const type = response.headers.get('content-type') ?? '';
    return { status: response.status, headers: response.headers, body: type.includes('json') ? await response.json() : await response.text() };
  };
  return { env, call };
}

/** Jan with a Roost account, and an app registered the way claude.ai does it. */
async function withApp() {
  const t = setup();
  const jan = (await t.call('POST', '/api/cloud/users', { body: { name: 'Jan' } })).body;
  const app = (await t.call('POST', '/mcp/register', { body: { client_name: 'Claude', redirect_uris: [REDIRECT] } })).body;
  const authorize = (params = {}) => {
    const query = new URLSearchParams({ response_type: 'code', client_id: app.client_id, redirect_uri: REDIRECT, state: 'xyz', code_challenge: CHALLENGE, code_challenge_method: 'S256', resource: `${ORIGIN}/mcp`, ...params });
    return t.call('GET', `/mcp/authorize?${query}`);
  };
  const start = async () => {
    const page = await authorize();
    assert.equal(page.status, 200);
    return /http:\/\/127\.0\.0\.1:4777\/mcp-approve\?request=([0-9a-f]+)/.exec(page.body)[1];
  };
  const approve = (request, token = jan.token) => t.call('POST', '/api/cloud/mcp/approve', { token, body: { request } });
  const resume = async (request) => {
    const response = await t.call('GET', `/mcp/authorize/continue?request=${request}`);
    const location = response.headers.get('location');
    return { ...response, location: location && new URL(location) };
  };
  const exchange = (code, extra = {}) => t.call('POST', '/mcp/token', { form: { grant_type: 'authorization_code', code, client_id: app.client_id, redirect_uri: REDIRECT, code_verifier: VERIFIER, ...extra } });
  /** The whole sign-in: authorize, approve on the Mac, continue, token. */
  const signIn = async () => {
    const request = await start();
    assert.equal((await approve(request)).status, 200);
    const back = await resume(request);
    return (await exchange(back.location.searchParams.get('code'))).body;
  };
  let next = 1;
  const rpc = (token, method, params) => t.call('POST', '/mcp', { token, body: { jsonrpc: '2.0', id: next++, method, params } });
  const setTile = (token, args) => rpc(token, 'tools/call', { name: 'set_tile', arguments: args });
  return { ...t, jan, app, authorize, start, approve, resume, exchange, signIn, rpc, setTile };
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
});

test('sign in: authorize, approve on the Mac, continue, token; then the token works and refreshes', async () => {
  const { call, jan, app, authorize, approve, resume, exchange, rpc } = await withApp();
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
  assert.equal(approved.body.continue, `${ORIGIN}/mcp/authorize/continue?request=${request}`);

  const back = await resume(request);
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
  assert.match(init.body.result.instructions, /claude\.ai\/code\/session_/);
  const tools = (await rpc(tokens.body.access_token, 'tools/list')).body.result.tools;
  assert.deepEqual(tools.map((tool) => tool.name), ['set_tile']);
  const notified = await call('POST', '/mcp', { token: tokens.body.access_token, body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
  assert.equal(notified.status, 202);

  // A refresh token gives a new pair and works once.
  const refresh = { grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: app.client_id };
  const renewed = await call('POST', '/mcp/token', { form: refresh });
  assert.equal(renewed.status, 200);
  assert.notEqual(renewed.body.refresh_token, tokens.body.refresh_token);
  assert.equal((await rpc(renewed.body.access_token, 'ping')).status, 200);
  const again = await call('POST', '/mcp/token', { form: refresh });
  assert.equal(again.status, 400);
  assert.equal(again.body.error, 'invalid_grant');
});

test('continue refuses a request nobody approved, an expired one, and a used one', async () => {
  const { env, start, approve, resume } = await withApp();
  const unapproved = await start();
  const refused = await resume(unapproved);
  assert.equal(refused.status, 403);
  assert.equal(refused.location, null);
  assert.equal((await resume('0123')).status, 400);

  const used = await start();
  await approve(used);
  assert.equal((await resume(used)).status, 302);
  const twice = await resume(used);
  assert.equal(twice.status, 409);
  assert.equal(twice.location, null);

  const expired = await start();
  await env.DB.prepare('UPDATE mcp_requests SET expires_at = 1 WHERE code_hash IS NULL').run();
  assert.equal((await approve(expired)).status, 404);
  const late = await start();
  await approve(late);
  await env.DB.prepare('UPDATE mcp_requests SET expires_at = 1 WHERE code_hash IS NULL').run();
  assert.equal((await resume(late)).status, 400);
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

test('the token step refuses a wrong verifier, a wrong client or redirect, and a used or expired code', async () => {
  const { env, start, approve, resume, exchange } = await withApp();
  const codeOf = async () => {
    const request = await start();
    await approve(request);
    return (await resume(request)).location.searchParams.get('code');
  };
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

test('authorize sends errors back to a registered redirect only', async () => {
  const { authorize } = await withApp();
  const unknown = await authorize({ redirect_uri: 'https://evil.test/cb' });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.headers.get('location'), null);
  assert.equal((await authorize({ client_id: 'nope' })).status, 400);
  for (const [params, error] of [
    [{ code_challenge_method: 'plain' }, 'invalid_request'],
    [{ code_challenge: '' }, 'invalid_request'],
    [{ response_type: 'token' }, 'unsupported_response_type'],
    [{ resource: 'https://other.test/mcp' }, 'invalid_target'],
  ]) {
    const back = new URL((await authorize(params)).headers.get('location'));
    assert.equal(back.searchParams.get('error'), error);
    assert.equal(back.searchParams.get('state'), 'xyz');
  }
});

test('set_tile checks its fields the way the local API does', async () => {
  const { signIn, setTile, rpc } = await withApp();
  const { access_token: token } = await signIn();
  const bad = [
    {},
    { session: '' },
    { session: 'session_01abc' },
    { session: 'x'.repeat(201), title: 'Hi' },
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
  const ok = (await setTile(token, { session: 'session_01abc', title: 'Roost MCP', emoji: '🐓', color: '#32140f', photo: 'https://example.com/a.png', notes: 'About: x' })).body.result;
  assert.equal(ok.isError, undefined);
  assert.equal((await rpc(token, 'tools/call', { name: 'other', arguments: {} })).body.error.code, -32602);
  assert.equal((await rpc(token, 'nope')).body.error.code, -32601);
});

test('the Mac picks up the latest tile per session, acks it, and nothing older than a day', async () => {
  const { env, call, jan, signIn, setTile } = await withApp();
  const { access_token: token } = await signIn();
  const pick = (ack) => call('GET', `/api/cloud/tiles${ack === undefined ? '' : `?ack=${ack}`}`, { token: jan.token });
  assert.equal((await call('GET', '/api/cloud/tiles')).status, 401);
  assert.deepEqual((await pick()).body, { tiles: [], cursor: 0 });

  await setTile(token, { session: 'https://claude.ai/code/session_01abc', title: 'First', notes: 'About: a\nWaiting for you:\n- review', color: '#32140f' });
  await setTile(token, { session: 'cse_01abc', title: 'Second', color: null });
  await setTile(token, { session: 'Plan the trip', emoji: '🧳' });
  let picked = (await pick()).body;
  assert.deepEqual(
    picked.tiles.map(({ session, patch }) => ({ session, patch })),
    [
      { session: 'session_01abc', patch: { title: 'Second', notes: 'About: a\nWaiting for you:\n- review', color: null } },
      { session: 'Plan the trip', patch: { emoji: '🧳' } },
    ],
  );
  // A lost answer comes again; an update after the pick-up survives the ack.
  assert.equal((await pick()).body.tiles.length, 2);
  await setTile(token, { session: 'Plan the trip', notes: null });
  picked = (await pick(picked.cursor)).body;
  assert.deepEqual(picked.tiles.map(({ session, patch }) => ({ session, patch })), [{ session: 'Plan the trip', patch: { emoji: '🧳', notes: null } }]);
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

test('an access token stops at its expiry', async () => {
  const { env, signIn, rpc } = await withApp();
  const { access_token: token } = await signIn();
  assert.equal((await rpc(token, 'ping')).status, 200);
  await env.DB.prepare("UPDATE mcp_tokens SET expires_at = 1 WHERE kind = 'access'").run();
  assert.equal((await rpc(token, 'ping')).status, 401);
});
