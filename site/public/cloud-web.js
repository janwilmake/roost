// Roost in a browser: the account, the circle keys and the API, for join.html, app.html and watch.html.
// The keys stay in this browser's localStorage; roostmac.com only ever sees sealed text.
import { seal, unseal } from '/seal.js';

const STORE = 'roost.web';

export function load() {
  try {
    return JSON.parse(localStorage.getItem(STORE)) ?? { token: null, user: null, circles: {} };
  } catch {
    return { token: null, user: null, circles: {} };
  }
}

export function save(state) {
  localStorage.setItem(STORE, JSON.stringify(state));
}

export async function api(method, path, { body, token = load().token } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`/api/cloud/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error ?? `The server answered ${response.status}.`);
  return result;
}

/** Reads the values after # as key=value pairs, then takes them out of the address bar and the history. */
export function takeFragment() {
  const values = Object.fromEntries(new URLSearchParams(location.hash.slice(1)));
  if (location.hash) history.replaceState(null, '', location.pathname);
  return values;
}

/** Everything the circles share, decrypted: { circles: [{ id, name, members, sessions, topics, layout, handoffs }] }. */
// What this page already read, per circle: the next sync asks only for what changed since.
const held = new Map();

/** The circles this browser holds keys for, with their sessions, topics, layout and pictures, opened. */
export async function syncAll(token, keys) {
  const since = Object.fromEntries([...held].map(([id, circle]) => [id, circle.cursor]));
  const result = await api('GET', `sync?since=${encodeURIComponent(JSON.stringify(since))}`, { token });
  const circles = [];
  for (const circle of result.circles) {
    const key = keys[circle.id];
    if (!key) continue;
    const mine = held.get(circle.id) ?? { cursor: 0, items: new Map() };
    for (const item of circle.items) {
      const slot = `${item.kind}:${item.id}`;
      if (item.data === null) {
        mine.items.delete(slot);
        continue;
      }
      try {
        mine.items.set(slot, { kind: item.kind, id: item.id, owner: item.owner, data: await unseal(key, item.data) });
      } catch {
        mine.items.delete(slot);
      }
    }
    mine.cursor = circle.cursor;
    held.set(circle.id, mine);
    const sessions = [];
    const topics = [];
    let layout = [];
    for (const item of mine.items.values()) {
      const owner = circle.members.find((member) => member.id === item.owner);
      if (item.kind === 'session') {
        const photo = mine.items.get(`photo:${item.id}`)?.data?.photo ?? null;
        sessions.push({ ...item.data, id: item.id, photo, owner: owner?.name ?? 'Someone', ownerId: item.owner, ownerPhoto: owner?.photo ?? null });
      }
      if (item.kind === 'topic') topics.push({ ...item.data, id: item.id });
      if (item.kind === 'layout') layout = item.data.ids ?? [];
    }
    circles.push({ ...circle, sessions, topics, layout });
  }
  return { user: result.user, circles };
}

/** A person's or a session's picture: an image when it is one, else the emoji or initials. */
export function avatar(photo, fallback) {
  if (typeof photo === 'string' && photo.startsWith('data:image/')) return `<img src="${escapeHtml(photo)}" alt="">`;
  return escapeHtml(photo || fallback);
}

export { seal, unseal };

export const escapeHtml = (text) => String(text ?? '').replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
export const initials = (name) => String(name).split(/\s+/).filter(Boolean).slice(0, 2).map((word) => [...word][0].toUpperCase()).join('') || '?';
