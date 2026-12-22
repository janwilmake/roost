// Roost Team billing: one Stripe subscription per circle, one seat per member, servers included.
// A circle where one person shares sessions is free, whoever watches. Once a second person or server shares, the circle
// is a team: it is free for 7 days from then. After that, with BILLING=on, an unpaid team circle is locked: its members
// still see who is in it, can stop sharing and can subscribe, but nothing is shared until an admin pays.
// Stripe: on Firmkit, env.STRIPE_KEY and env.STRIPE_API_HOST (test in the preview, live in production) and env.STRIPE_WEBHOOK_SECRET.
// Elsewhere: the secrets STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SIGNING_SECRET of an own Stripe account; the webhook takes both signatures,
// so events of subscriptions made on the old account still arrive. Vars: BILLING, CURRENCY, TEAM_MONTH_CENTS, TEAM_YEAR_CENTS, STRIPE_TAX.

export const TRIAL_MS = 7 * 24 * 3600_000;
const STRIPE = 'https://api.stripe.com/v1';
const PAID = new Set(['active', 'trialing', 'past_due']);
const SIGNATURE_TOLERANCE_S = 300;

/** What the members see about a circle's plan. */
export function billingOf(env, circle) {
  const enabled = env.BILLING === 'on';
  const paid = PAID.has(circle.plan_status);
  const sharers = circle.sharers ?? 0;
  const team = sharers >= 2;
  // The trial starts when the second sharer shares; until that write lands, it counts from now.
  const trialEndsAt = team ? circle.trial_ends_at || Date.now() + TRIAL_MS : null;
  return {
    enabled,
    status: paid ? 'active' : !team ? 'free' : Date.now() < trialEndsAt || !enabled ? 'trial' : 'locked',
    trialEndsAt,
    interval: circle.plan_interval ?? null,
    sharers,
  };
}

/** The SQL column with the number of people who share sessions with circle `c`. */
export const SHARERS = "(SELECT COUNT(DISTINCT i.owner_id) FROM items i WHERE i.circle_id = c.id AND i.kind = 'session' AND i.data IS NOT NULL) AS sharers";

export const isLocked = (env, circle) => billingOf(env, circle).status === 'locked';

/** Firmkit's key (STRIPE_KEY, STRIPE_API_HOST) when the app has one, in the preview and live; else an own Stripe account. */
const account = (env) => (env.STRIPE_KEY
  ? { api: `https://${env.STRIPE_API_HOST}/v1`, key: env.STRIPE_KEY }
  : { api: STRIPE, key: env.STRIPE_SECRET_KEY });

export async function stripe(env, method, path, params) {
  const { api, key } = account(env);
  if (!key) throw Object.assign(new Error('Payments are not set up yet.'), { status: 503 });
  const response = await fetch(`${api}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/x-www-form-urlencoded', 'stripe-version': '2024-06-20' },
    body: params ? form(params).toString() : undefined,
  });
  const body = await response.json();
  if (!response.ok) throw new Error(`Stripe: ${body.error?.message ?? response.status}`);
  return body;
}

/** Stripe's form encoding: nested objects and arrays become key[sub][0]=value. */
export function form(params, prefix = '', out = new URLSearchParams()) {
  for (const [key, value] of Object.entries(params)) {
    const name = prefix ? `${prefix}[${key}]` : key;
    if (value === undefined || value === null) continue;
    if (typeof value === 'object') form(value, name, out);
    else out.append(name, String(value));
  }
  return out;
}

const seatsOf = async (db, circleId) => (await db.prepare('SELECT COUNT(*) AS n FROM members WHERE circle_id = ?').bind(circleId).first()).n;

/** A Stripe Checkout page for the circle's subscription; the trial days that are left stay free. */
export async function checkout(env, db, circle, origin, interval) {
  if (interval !== 'month' && interval !== 'year') throw Object.assign(new Error('Pick month or year.'), { status: 400 });
  // A circle has one subscription: a second checkout would charge twice.
  if (PAID.has(circle.plan_status) || circle.plan_status === 'paused') throw Object.assign(new Error('This circle already pays: change the plan under Manage plan.'), { status: 409 });
  const tax = env.STRIPE_TAX === 'on';
  const cents = Number(interval === 'year' ? env.TEAM_YEAR_CENTS || 19200 : env.TEAM_MONTH_CENTS || 2000);
  // Stripe accepts a trial end only 48 hours or more ahead.
  const trialEnd = Math.floor(circle.trial_ends_at / 1000);
  const keepTrial = trialEnd > Date.now() / 1000 + 48 * 3600;
  const session = await stripe(env, 'POST', '/checkout/sessions', {
    mode: 'subscription',
    client_reference_id: circle.id,
    customer: circle.stripe_customer ?? undefined,
    line_items: [{
      quantity: await seatsOf(db, circle.id),
      price_data: {
        currency: env.CURRENCY || 'usd',
        unit_amount: cents,
        recurring: { interval },
        ...(tax ? { tax_behavior: 'exclusive' } : {}),
        product_data: { name: 'Roost Team', description: 'Per member of the circle, servers included.' },
      },
    }],
    subscription_data: { description: `Roost Team: ${circle.name}`, metadata: { circle_id: circle.id }, ...(keepTrial ? { trial_end: trialEnd } : {}) },
    metadata: { circle_id: circle.id },
    allow_promotion_codes: true,
    success_url: `${origin}/app?subscribed=1`,
    cancel_url: `${origin}/app`,
    ...(tax ? { automatic_tax: { enabled: true }, billing_address_collection: 'required', tax_id_collection: { enabled: true } } : {}),
  });
  return session.url;
}

/** Stripe's own page to change the card, see invoices, switch to yearly or cancel. */
export async function portal(env, circle, origin) {
  if (!circle.stripe_customer) throw Object.assign(new Error('This circle has no subscription yet.'), { status: 404 });
  // STRIPE_PORTAL_CONFIGURATION: a portal without pausing (a paused subscription stays active at Stripe) and without plan switches.
  const session = await stripe(env, 'POST', '/billing_portal/sessions', { customer: circle.stripe_customer, return_url: `${origin}/app`, configuration: env.STRIPE_PORTAL_CONFIGURATION || undefined });
  return session.url;
}

/** After someone joins or leaves: the subscription counts the members. */
export async function syncSeats(env, db, circleId) {
  const circle = await db.prepare('SELECT stripe_subscription FROM circles WHERE id = ?').bind(circleId).first();
  if (!circle?.stripe_subscription || !account(env).key) return;
  try {
    const subscription = await stripe(env, 'GET', `/subscriptions/${circle.stripe_subscription}`);
    const item = subscription.items.data[0];
    const seats = await seatsOf(db, circleId);
    if (!item || item.quantity === seats || subscription.status === 'canceled') return;
    await stripe(env, 'POST', `/subscriptions/${subscription.id}`, { items: [{ id: item.id, quantity: seats }], proration_behavior: 'create_prorations' });
  } catch (error) {
    console.error(`seats ${circleId}: ${error.message}`);
  }
}

/** Stripe's events about subscriptions, checked against the signing secret. */
export async function webhook(request, env, db) {
  const payload = await request.text();
  // Events come from both Stripe accounts while subscriptions run on both
  const signature = request.headers.get('stripe-signature') ?? '';
  let valid = false;
  for (const secret of [env.STRIPE_WEBHOOK_SIGNING_SECRET, env.STRIPE_WEBHOOK_SECRET]) {
    if (secret) valid ||= await verifySignature(payload, signature, secret);
  }
  if (!valid) {
    throw Object.assign(new Error('Bad signature.'), { status: 400 });
  }
  const event = JSON.parse(payload);
  const object = event.data?.object ?? {};
  if (event.type === 'checkout.session.completed' && object.mode === 'subscription' && object.metadata?.circle_id) {
    const current = await db.prepare('SELECT stripe_subscription, plan_status FROM circles WHERE id = ?').bind(object.metadata.circle_id).first();
    if (current?.stripe_subscription && current.stripe_subscription !== object.subscription && PAID.has(current.plan_status)) {
      // Two checkouts paid for one circle: it keeps the one it has; the other needs a refund by hand.
      console.error(`second subscription ${object.subscription} for circle ${object.metadata.circle_id}, which pays with ${current.stripe_subscription}: cancel and refund it`);
      return { received: true };
    }
    await db.prepare('UPDATE circles SET stripe_customer = ?, stripe_subscription = ? WHERE id = ?').bind(object.customer, object.subscription, object.metadata.circle_id).run();
  }
  if (event.type?.startsWith('customer.subscription.') && object.metadata?.circle_id) {
    // A circle has one subscription: while it pays, an event about another one (an old one on the other Stripe account)
    // leaves it alone. A circle that doesn't pay takes the subscription the event is about.
    const current = await db.prepare('SELECT stripe_subscription, plan_status FROM circles WHERE id = ?').bind(object.metadata.circle_id).first();
    if (current?.stripe_subscription && current.stripe_subscription !== object.id && PAID.has(current.plan_status)) return { received: true };
    // Events can come out of order: Stripe's current state of the subscription counts (the event's own, if it can't be read).
    // Only a subscription Stripe doesn't know here (one on the other account) falls back to the event; another failure is retried.
    const now = event.type === 'customer.subscription.deleted' ? null : await stripe(env, 'GET', `/subscriptions/${object.id}`).catch((error) => {
      if (/No such subscription/i.test(error.message)) return null;
      throw Object.assign(new Error(`Stripe could not be read: ${error.message}`), { status: 503 });
    });
    const sub = now?.id === object.id ? now : object;
    const status = event.type === 'customer.subscription.deleted' ? 'canceled' : sub.pause_collection ? 'paused' : sub.status;
    const interval = sub.items?.data?.[0]?.price?.recurring?.interval ?? null;
    await db
      .prepare('UPDATE circles SET plan_status = ?, plan_interval = ?, stripe_customer = ?, stripe_subscription = ? WHERE id = ?')
      .bind(status, interval, sub.customer, sub.id, object.metadata.circle_id)
      .run();
    // A seat change that waited (for the founder's approval on Firmkit, or a failure) is made again now.
    if (PAID.has(status)) await syncSeats(env, db, object.metadata.circle_id);
  }
  return { received: true };
}

export async function verifySignature(payload, header, secret, now = Date.now()) {
  const fields = header.split(',').map((part) => part.split('='));
  const time = Number(fields.find(([key]) => key === 't')?.[1]);
  const signatures = fields.filter(([key]) => key === 'v1').map(([, value]) => value);
  if (!time || !signatures.length || Math.abs(now / 1000 - time) > SIGNATURE_TOLERANCE_S) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${time}.${payload}`)));
  const expected = [...mac].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return signatures.some((signature) => signature.length === expected.length && timingSafe(signature, expected));
}

function timingSafe(a, b) {
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
