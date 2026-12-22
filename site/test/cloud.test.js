import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../src/worker.js';
import { testDb, testKv } from './d1.js';

function setup() {
  const env = { DB: testDb(), SNAPSHOTS: testKv(), ASSETS: { fetch: async () => new Response('static') } };
  const call = async (method, path, { token, body, raw } = {}) => {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await worker.fetch(new Request(`https://roost.test/api/cloud/${path}`, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) }), env);
    const type = response.headers.get('content-type') ?? '';
    return { status: response.status, body: type.includes('json') ? await response.json() : new Uint8Array(await response.arrayBuffer()) };
  };
  const signUp = async (name, bot = false) => (await call('POST', 'users', { body: { name, bot } })).body;
  return { env, call, signUp };
}

async function circleWithMember(permission = 'takeover') {
  const t = setup();
  const jan = await t.signUp('Jan');
  const marco = await t.signUp('Marco');
  const circle = (await t.call('POST', 'circles', { token: jan.token, body: { name: 'Hyre' } })).body.circle;
  const { invite } = (await t.call('POST', `circles/${circle.id}/invites`, { token: jan.token, body: { permission } })).body;
  const joined = await t.call('POST', 'join', { token: marco.token, body: { invite } });
  assert.equal(joined.status, 200);
  return { ...t, jan, marco, circle };
}

const SESSION = '3a5a690b-094c-4741-b433-50b658a53d82';

test('an account needs its token, and a wrong token is refused', async () => {
  const { call, signUp } = setup();
  const jan = await signUp('Jan');
  assert.equal((await call('GET', 'me', { token: jan.token })).body.user.name, 'Jan');
  assert.equal((await call('GET', 'me', { token: `${jan.user.id}.00ff` })).status, 401);
  assert.equal((await call('GET', 'me')).status, 401);
  assert.equal((await call('POST', 'users', { body: { name: '' } })).status, 400);
});

test('an invite adds a member with its permission; only an admin invites', async () => {
  const { call, jan, marco, circle } = await circleWithMember('watch');
  const circles = (await call('GET', 'me', { token: marco.token })).body.circles;
  assert.deepEqual(circles.map(({ name, role, permission }) => ({ name, role, permission })), [{ name: 'Hyre', role: 'member', permission: 'watch' }]);
  assert.equal((await call('POST', `circles/${circle.id}/invites`, { token: marco.token, body: {} })).status, 403);
  assert.equal((await call('POST', 'join', { token: jan.token, body: { invite: 'nope' } })).status, 404);
});

test('an invite link shows its circle, who sent it and the members, without an account', async () => {
  const { call, jan, circle } = await circleWithMember('watch');
  const { invite } = (await call('POST', `circles/${circle.id}/invites`, { token: jan.token, body: { permission: 'takeover' } })).body;
  const preview = (await call('POST', 'invite', { body: { invite } })).body;
  assert.equal(preview.circle.name, 'Hyre');
  assert.equal(preview.by.name, 'Jan');
  assert.deepEqual(preview.members.map((member) => member.name), ['Jan', 'Marco']);
  assert.equal(preview.permission, 'takeover');
  assert.equal((await call('POST', 'invite', { body: { invite: 'nope' } })).status, 404);
});

test('an item belongs to whoever shared it; sync returns what changed since the cursor', async () => {
  const { call, jan, marco, circle } = await circleWithMember();
  assert.equal((await call('PUT', `circles/${circle.id}/items/session/${SESSION}`, { token: jan.token, body: { data: 'sealed-1' } })).status, 200);
  assert.equal((await call('PUT', `circles/${circle.id}/items/session/${SESSION}`, { token: marco.token, body: { data: 'x' } })).status, 403);
  assert.equal((await call('PUT', `circles/${circle.id}/items/layout/layout`, { token: marco.token, body: { data: 'x' } })).status, 403);
  let sync = (await call('GET', 'sync', { token: marco.token })).body;
  const mine = sync.circles[0];
  assert.deepEqual(mine.items.map(({ kind, id, data, owner }) => [kind, id, data, owner]), [['session', SESSION, 'sealed-1', jan.user.id]]);
  assert.deepEqual(mine.members.map((member) => member.name), ['Jan', 'Marco']);
  sync = (await call('GET', `sync?since=${encodeURIComponent(JSON.stringify({ [circle.id]: mine.cursor }))}`, { token: marco.token })).body;
  assert.equal(sync.circles[0].items.length, 0);
  await call('PUT', `circles/${circle.id}/items/session/${SESSION}`, { token: jan.token, body: { data: null } });
  sync = (await call('GET', `sync?since=${encodeURIComponent(JSON.stringify({ [circle.id]: mine.cursor }))}`, { token: marco.token })).body;
  assert.deepEqual(sync.circles[0].items.map(({ data }) => data), [null]);
});

test('take over: the owner online prepares, the taker claims, and the session becomes the taker\'s', async () => {
  const { call, jan, marco, circle } = await circleWithMember();
  await call('PUT', `circles/${circle.id}/items/session/${SESSION}`, { token: jan.token, body: { data: 'sealed' } });
  assert.equal((await call('POST', `circles/${circle.id}/handoffs/${SESSION}`, { token: jan.token, body: { action: 'request' } })).status, 409);
  const asked = await call('POST', `circles/${circle.id}/handoffs/${SESSION}`, { token: marco.token, body: { action: 'request' } });
  assert.deepEqual(asked.body, { state: 'requested', stale: false });
  assert.equal((await call('POST', `circles/${circle.id}/handoffs/${SESSION}`, { token: marco.token, body: { action: 'claim' } })).status, 409);
  assert.equal((await call('POST', `circles/${circle.id}/handoffs/${SESSION}`, { token: marco.token, body: { action: 'force' } })).status, 409);
  const janSees = (await call('GET', 'sync', { token: jan.token })).body.circles[0].handoffs;
  assert.deepEqual(janSees.map(({ session, state, to }) => [session, state, to]), [[SESSION, 'requested', marco.user.id]]);

  const snapshot = new Uint8Array([1, 2, 3, 4]);
  assert.equal((await call('PUT', `circles/${circle.id}/snapshots/${SESSION}`, { token: marco.token, raw: snapshot })).status, 403);
  assert.equal((await call('PUT', `circles/${circle.id}/snapshots/${SESSION}`, { token: jan.token, raw: snapshot })).status, 200);
  await call('POST', `circles/${circle.id}/handoffs/${SESSION}`, { token: jan.token, body: { action: 'ready' } });
  assert.deepEqual([...(await call('GET', `circles/${circle.id}/snapshots/${SESSION}`, { token: marco.token })).body], [1, 2, 3, 4]);
  assert.deepEqual((await call('POST', `circles/${circle.id}/handoffs/${SESSION}`, { token: marco.token, body: { action: 'claim' } })).body, { state: 'claimed' });

  const after = (await call('GET', 'sync', { token: jan.token })).body.circles[0];
  assert.equal(after.items.find((item) => item.id === SESSION).owner, marco.user.id);
  assert.equal(after.handoffs.length, 0);
  assert.equal((await call('PUT', `circles/${circle.id}/items/session/${SESSION}`, { token: jan.token, body: { data: 'x' } })).status, 403);
  assert.equal((await call('PUT', `circles/${circle.id}/items/session/${SESSION}`, { token: marco.token, body: { data: 'y' } })).status, 200);
  // Jan's code does not stay on the server once Marco runs the session.
  assert.equal(after.snapshots.length, 0);
  assert.equal((await call('GET', `circles/${circle.id}/snapshots/${SESSION}`, { token: marco.token })).status, 404);
});

test('take over: an owner that is offline is not waited for', async () => {
  const { env, call, jan, marco, circle } = await circleWithMember();
  await call('PUT', `circles/${circle.id}/items/session/${SESSION}`, { token: jan.token, body: { data: 'sealed' } });
  await env.DB.prepare('UPDATE users SET last_seen = 0 WHERE id = ?').bind(jan.user.id).run();
  // With no saved copy there is nothing to take over.
  assert.equal((await call('POST', `circles/${circle.id}/handoffs/${SESSION}`, { token: marco.token, body: { action: 'request' } })).status, 409);
  await env.DB.prepare('UPDATE users SET last_seen = ? WHERE id = ?').bind(Date.now(), jan.user.id).run();
  await call('PUT', `circles/${circle.id}/snapshots/${SESSION}`, { token: jan.token, raw: new Uint8Array([7]) });
  await env.DB.prepare('UPDATE users SET last_seen = 0 WHERE id = ?').bind(jan.user.id).run();
  const asked = await call('POST', `circles/${circle.id}/handoffs/${SESSION}`, { token: marco.token, body: { action: 'request' } });
  assert.deepEqual(asked.body, { state: 'ready', stale: true });
});

test('hand to: the owner offers a session to one member, who can claim it at once', async () => {
  const { call, signUp, jan, marco, circle } = await circleWithMember();
  await call('PUT', `circles/${circle.id}/items/session/${SESSION}`, { token: jan.token, body: { data: 'sealed' } });
  assert.equal((await call('POST', `circles/${circle.id}/handoffs/${SESSION}`, { token: jan.token, body: { action: 'offer', to: (await signUp('Stranger')).user.id } })).status, 400);
  assert.deepEqual((await call('POST', `circles/${circle.id}/handoffs/${SESSION}`, { token: jan.token, body: { action: 'offer', to: marco.user.id } })).body, { state: 'ready' });
  const offered = (await call('GET', 'sync', { token: marco.token })).body.circles[0].handoffs[0];
  assert.equal(offered.offered, true);
  assert.equal((await call('POST', `circles/${circle.id}/handoffs/${SESSION}`, { token: marco.token, body: { action: 'claim' } })).status, 200);
});

test('a watcher cannot take over or download a snapshot', async () => {
  const { call, jan, marco, circle } = await circleWithMember('watch');
  await call('PUT', `circles/${circle.id}/items/session/${SESSION}`, { token: jan.token, body: { data: 'sealed' } });
  assert.equal((await call('POST', `circles/${circle.id}/handoffs/${SESSION}`, { token: marco.token, body: { action: 'request' } })).status, 403);
  await call('PUT', `circles/${circle.id}/snapshots/${SESSION}`, { token: jan.token, raw: new Uint8Array([1]) });
  assert.equal((await call('GET', `circles/${circle.id}/snapshots/${SESSION}`, { token: marco.token })).status, 403);
});

test('transcripts append and page; suggestions reach the owner and leave when done', async () => {
  const { call, jan, marco, circle } = await circleWithMember('watch');
  await call('PUT', `circles/${circle.id}/items/session/${SESSION}`, { token: jan.token, body: { data: 'sealed' } });
  assert.deepEqual((await call('POST', `circles/${circle.id}/transcripts/${SESSION}`, { token: jan.token, body: { chunks: ['a', 'b'] } })).body, { last: 2 });
  assert.equal((await call('POST', `circles/${circle.id}/transcripts/${SESSION}`, { token: marco.token, body: { chunks: ['x'] } })).status, 403);
  const page = (await call('GET', `circles/${circle.id}/transcripts/${SESSION}?after=1`, { token: marco.token })).body.chunks;
  assert.deepEqual(page, [{ n: 2, data: 'b', reset: 0 }]);
  // A reset goes on counting, and marks its first chunk, so a Watch page at n=2 sees it and starts over.
  assert.deepEqual((await call('POST', `circles/${circle.id}/transcripts/${SESSION}`, { token: jan.token, body: { chunks: ['c'], reset: true } })).body, { last: 3 });
  assert.deepEqual((await call('GET', `circles/${circle.id}/transcripts/${SESSION}?after=0`, { token: marco.token })).body.chunks, [{ n: 3, data: 'c', reset: 1 }]);

  await call('POST', `circles/${circle.id}/suggestions/${SESSION}`, { token: marco.token, body: { data: 'sealed-text' } });
  const [suggestion] = (await call('GET', 'sync', { token: jan.token })).body.suggestions;
  assert.equal(suggestion.from, marco.user.id);
  assert.equal(suggestion.data, 'sealed-text');
  await call('POST', `suggestions/${suggestion.id}/done`, { token: jan.token });
  assert.equal((await call('GET', 'sync', { token: jan.token })).body.suggestions.length, 0);
});

test('a member leaves, and what they shared leaves the circle with them', async () => {
  const { call, jan, marco, circle } = await circleWithMember();
  await call('PUT', `circles/${circle.id}/items/session/${SESSION}`, { token: marco.token, body: { data: 'sealed' } });
  await call('POST', `circles/${circle.id}/transcripts/${SESSION}`, { token: marco.token, body: { chunks: ['a'] } });
  await call('PUT', `circles/${circle.id}/snapshots/${SESSION}`, { token: marco.token, raw: new Uint8Array([1]) });
  const cursor = (await call('GET', 'sync', { token: jan.token })).body.circles[0].cursor;
  assert.equal((await call('DELETE', `circles/${circle.id}/members/${marco.user.id}`, { token: marco.token })).status, 200);
  assert.equal((await call('GET', `circles/${circle.id}/members`, { token: marco.token })).status, 404);
  assert.equal((await call('GET', 'sync', { token: marco.token })).body.circles.length, 0);
  const after = (await call('GET', `sync?since=${encodeURIComponent(JSON.stringify({ [circle.id]: cursor }))}`, { token: jan.token })).body.circles[0];
  assert.deepEqual(after.items.map(({ id, data }) => [id, data]), [[SESSION, null]]);
  assert.equal(after.snapshots.length, 0);
  assert.deepEqual((await call('GET', `circles/${circle.id}/transcripts/${SESSION}`, { token: jan.token })).body.chunks, []);
});

test('a member sets a picture that the circle sees; a session picture belongs to its session', async () => {
  const { call, jan, marco, circle } = await circleWithMember();
  assert.equal((await call('PATCH', 'me', { token: jan.token, body: { photo: 'data:image/jpeg;base64,/9j/4AAQ' } })).status, 200);
  assert.equal((await call('PATCH', 'me', { token: marco.token, body: { photo: '🦀' } })).body.user.photo, '🦀');
  assert.equal((await call('PATCH', 'me', { token: marco.token, body: { photo: '<img src=x>' } })).status, 400);
  assert.equal((await call('PATCH', 'me', { token: marco.token, body: { photo: 'data:image/svg+xml;base64,AAAA' } })).status, 400);
  const members = (await call('GET', 'sync', { token: marco.token })).body.circles[0].members;
  assert.deepEqual(members.map(({ name, photo }) => [name, photo]).sort(), [['Jan', 'data:image/jpeg;base64,/9j/4AAQ'], ['Marco', '🦀']]);
  assert.equal((await call('GET', 'me', { token: jan.token })).body.user.name, 'Jan');
  assert.equal((await call('PUT', `circles/${circle.id}/items/photo/${SESSION}`, { token: jan.token, body: { data: 'sealed-photo' } })).status, 200);
  assert.equal((await call('PUT', `circles/${circle.id}/items/photo/${SESSION}`, { token: marco.token, body: { data: 'x' } })).status, 403);
});

// Billing: the Stripe API is a stub that records its calls.
function stubStripe(answer) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method, body: new URLSearchParams(init?.body ?? '') });
    return new Response(JSON.stringify(answer(String(url), init)), { status: 200 });
  };
  return { calls, restore: () => (globalThis.fetch = real) };
}

async function signed(payload, secret, time = Math.floor(Date.now() / 1000)) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${time}.${payload}`))).toString('hex');
  return `t=${time},v1=${mac}`;
}

test('one sharer is free; a second sharer starts 7 free days; after that, with billing on, it shares nothing until it pays', async () => {
  const t = await circleWithMember();
  Object.assign(t.env, { BILLING: 'on', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x' });
  const share = (who, data = 'sealed', id = SESSION) => t.call('PUT', `circles/${t.circle.id}/items/session/${id}`, { token: t[who].token, body: { data } });
  const status = async () => (await t.call('GET', 'me', { token: t.jan.token })).body.circles[0].billing;

  assert.equal((await share('jan')).status, 200);
  assert.deepEqual([(await status()).status, (await status()).sharers], ['free', 1]);
  t.env.DB.prepare('UPDATE circles SET trial_ends_at = ?').bind(Date.now() - 1).sqlite();
  assert.equal((await status()).status, 'free', 'a circle with one sharer never locks');
  t.env.DB.prepare('UPDATE circles SET trial_ends_at = 0').sqlite();

  assert.equal((await share('marco', 'sealed', 'b6a8c1d2-0000-4000-8000-000000000002')).status, 200);
  const trial = await status();
  assert.equal(trial.status, 'trial');
  assert.ok(trial.trialEndsAt > Date.now() + 6 * 24 * 3600_000);

  t.env.DB.prepare('UPDATE circles SET trial_ends_at = ?').bind(Date.now() - 1).sqlite();
  assert.equal((await share('jan')).status, 402);
  const locked = (await t.call('GET', 'sync', { token: t.marco.token })).body.circles[0];
  assert.equal(locked.billing.status, 'locked');
  assert.deepEqual(locked.items, []);
  assert.equal(locked.members.length, 2, 'the members still see each other');

  // Only an admin opens the checkout; it bills one seat per member.
  assert.equal((await t.call('POST', `circles/${t.circle.id}/billing/checkout`, { token: t.marco.token, body: { interval: 'month' } })).status, 403);
  const stripe = stubStripe(() => ({ url: 'https://checkout.stripe.com/c/pay/cs_test_1' }));
  const opened = await t.call('POST', `circles/${t.circle.id}/billing/checkout`, { token: t.jan.token, body: { interval: 'year' } });
  stripe.restore();
  assert.equal(opened.body.url, 'https://checkout.stripe.com/c/pay/cs_test_1');
  assert.equal(stripe.calls[0].body.get('line_items[0][quantity]'), '2');
  assert.equal(stripe.calls[0].body.get('line_items[0][price_data][unit_amount]'), '19200');
  assert.equal(stripe.calls[0].body.get('line_items[0][price_data][recurring][interval]'), 'year');
  assert.equal(stripe.calls[0].body.get('subscription_data[metadata][circle_id]'), t.circle.id);

  // Stripe tells the cloud the subscription is active, with a valid signature only.
  const event = JSON.stringify({ type: 'customer.subscription.created', data: { object: { id: 'sub_1', customer: 'cus_1', status: 'active', metadata: { circle_id: t.circle.id }, items: { data: [{ price: { recurring: { interval: 'year' } } }] } } } });
  assert.equal((await t.call('POST', 'stripe', { raw: event })).status, 400);
  const read = stubStripe(() => JSON.parse(event).data.object);
  const webhook = await worker.fetch(new Request('https://roost.test/api/cloud/stripe', { method: 'POST', body: event, headers: { 'stripe-signature': await signed(event, 'whsec_x') } }), t.env);
  read.restore();
  assert.equal(webhook.status, 200);
  // A circle that pays can't open a second checkout.
  assert.equal((await t.call('POST', `circles/${t.circle.id}/billing/checkout`, { token: t.jan.token, body: { interval: 'month' } })).status, 409);
  const paid = (await t.call('GET', 'sync', { token: t.marco.token })).body.circles[0];
  assert.deepEqual([paid.billing.status, paid.billing.interval, paid.items.length], ['active', 'year', 2]);
});

test('a locked circle is free again once only one person shares', async () => {
  const t = await circleWithMember();
  Object.assign(t.env, { BILLING: 'on' });
  const other = 'b6a8c1d2-0000-4000-8000-000000000002';
  await t.call('PUT', `circles/${t.circle.id}/items/session/${SESSION}`, { token: t.jan.token, body: { data: 'sealed' } });
  await t.call('PUT', `circles/${t.circle.id}/items/session/${other}`, { token: t.marco.token, body: { data: 'sealed' } });
  t.env.DB.prepare('UPDATE circles SET trial_ends_at = ?').bind(Date.now() - 1).sqlite();
  assert.equal((await t.call('PUT', `circles/${t.circle.id}/items/session/${other}`, { token: t.marco.token, body: { data: null } })).status, 200, 'stopping to share works while locked');
  const circle = (await t.call('GET', 'sync', { token: t.jan.token })).body.circles[0];
  assert.deepEqual([circle.billing.status, circle.items.filter((item) => item.data).length], ['free', 1]);
});

test('the subscription follows the number of members', async () => {
  const t = await circleWithMember();
  Object.assign(t.env, { BILLING: 'on', STRIPE_SECRET_KEY: 'sk_test_x' });
  t.env.DB.prepare("UPDATE circles SET plan_status = 'active', stripe_customer = 'cus_1', stripe_subscription = 'sub_1'").sqlite();
  const stripe = stubStripe((url) => (url.endsWith('/subscriptions/sub_1') ? { id: 'sub_1', status: 'active', items: { data: [{ id: 'si_1', quantity: 2 }] } } : {}));
  assert.equal((await t.call('DELETE', `circles/${t.circle.id}/members/${t.marco.user.id}`, { token: t.jan.token })).status, 200);
  stripe.restore();
  const update = stripe.calls.find((call) => call.method === 'POST');
  assert.equal(update.body.get('items[0][id]'), 'si_1');
  assert.equal(update.body.get('items[0][quantity]'), '1');
});

test('with billing off, an old team circle stays open', async () => {
  const t = await circleWithMember();
  await t.call('PUT', `circles/${t.circle.id}/items/session/b6a8c1d2-0000-4000-8000-000000000002`, { token: t.marco.token, body: { data: 'sealed' } });
  t.env.DB.prepare('UPDATE circles SET trial_ends_at = ?').bind(Date.now() - 1).sqlite();
  assert.equal((await t.call('PUT', `circles/${t.circle.id}/items/session/${SESSION}`, { token: t.jan.token, body: { data: 'sealed' } })).status, 200);
});

test("on Firmkit, live too: Firmkit's key and host; while a circle pays, events about another subscription leave it alone", async () => {
  const t = await circleWithMember();
  Object.assign(t.env, { BILLING: 'on', STRIPE_SECRET_KEY: 'sk_live_old', STRIPE_WEBHOOK_SIGNING_SECRET: 'whsec_old', STRIPE_KEY: 'opsk_live_x', STRIPE_API_HOST: 'stripe.firmkit.test', STRIPE_WEBHOOK_SECRET: 'whsec_new' });
  const opened = stubStripe(() => ({ url: 'https://checkout.stripe.com/c/pay/cs_live_1' }));
  await t.call('POST', `circles/${t.circle.id}/billing/checkout`, { token: t.jan.token, body: { interval: 'month' } });
  opened.restore();
  assert.equal(opened.calls[0].url, 'https://stripe.firmkit.test/v1/checkout/sessions');

  // Stripe's current state of each subscription, as a GET answers it; the old account's can't be read on Firmkit.
  const at = { sub_new: 'active', sub_again: 'active' };
  const object = (id, status) => ({ id, customer: 'cus_1', status, metadata: { circle_id: t.circle.id }, items: { data: [{ id: 'si_1', quantity: 2, price: { recurring: { interval: 'month' } } }] } });
  const send = async (type, id, status, secret = 'whsec_new') => {
    const event = JSON.stringify({ type, data: { object: object(id, status) } });
    const stripe = stubStripe((url) => { const sub = url.split('/subscriptions/')[1]; return at[sub] ? object(sub, at[sub]) : { error: { message: 'No such subscription' } }; });
    const answer = (await worker.fetch(new Request('https://roost.test/api/cloud/stripe', { method: 'POST', body: event, headers: { 'stripe-signature': await signed(event, secret) } }), t.env)).status;
    stripe.restore();
    return answer;
  };
  const plan = async () => (await t.call('GET', 'sync', { token: t.jan.token })).body.circles[0].billing.status;
  // An update that comes before its created event still counts: Stripe's current state is active.
  assert.equal(await send('customer.subscription.updated', 'sub_new', 'incomplete'), 200);
  assert.equal(await plan(), 'active');
  assert.equal(await send('customer.subscription.created', 'sub_new', 'incomplete'), 200);
  assert.equal(await plan(), 'active');
  // The old subscription on the other account ends: the circle keeps its new one.
  assert.equal(await send('customer.subscription.deleted', 'sub_old', 'canceled', 'whsec_old'), 200);
  assert.equal(await plan(), 'active');
  // Its own subscription ending does count, and then it can subscribe again.
  at.sub_new = 'canceled';
  assert.equal(await send('customer.subscription.deleted', 'sub_new', 'canceled'), 200);
  assert.notEqual(await plan(), 'active');
  assert.equal(await send('customer.subscription.created', 'sub_again', 'active'), 200);
  assert.equal(await plan(), 'active');
});

test('a second paid checkout leaves a paying circle on its subscription; a failed read is retried, not guessed', async () => {
  const t = await circleWithMember();
  Object.assign(t.env, { BILLING: 'on', STRIPE_KEY: 'opsk_live_x', STRIPE_API_HOST: 'stripe.firmkit.test', STRIPE_WEBHOOK_SECRET: 'whsec_new' });
  t.env.DB.prepare("UPDATE circles SET plan_status = 'active', stripe_customer = 'cus_1', stripe_subscription = 'sub_a'").sqlite();
  const post = async (payload, answer) => {
    const event = JSON.stringify(payload);
    const real = globalThis.fetch;
    globalThis.fetch = async () => answer();
    const status = (await worker.fetch(new Request('https://roost.test/api/cloud/stripe', { method: 'POST', body: event, headers: { 'stripe-signature': await signed(event, 'whsec_new') } }), t.env)).status;
    globalThis.fetch = real;
    return status;
  };
  const ok = () => new Response('{}', { status: 200 });
  assert.equal(await post({ type: 'checkout.session.completed', data: { object: { mode: 'subscription', customer: 'cus_2', subscription: 'sub_b', metadata: { circle_id: t.circle.id } } } }, ok), 200);
  const circle = () => t.env.DB.prepare('SELECT stripe_subscription AS s, plan_status AS p FROM circles').first();
  assert.equal((await circle()).s, 'sub_a');
  // Stripe can't be read: the webhook fails (Firmkit retries it) and the circle stays as it was.
  const down = () => new Response(JSON.stringify({ error: { message: 'Too many requests' } }), { status: 429 });
  assert.equal(await post({ type: 'customer.subscription.updated', data: { object: { id: 'sub_a', customer: 'cus_1', status: 'canceled', metadata: { circle_id: t.circle.id } } } }, down), 503);
  assert.equal((await circle()).p, 'active');
});
