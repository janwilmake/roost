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
export async function syncAll(token, keys) {
  const result = await api('GET', 'sync', { token });
  const circles = [];
  for (const circle of result.circles) {
    const key = keys[circle.id];
    if (!key) continue;
    const sessions = [];
    const topics = [];
    let layout = [];
    for (const item of circle.items) {
      if (item.data === null) continue;
      let data;
      try {
        data = await unseal(key, item.data);
      } catch {
        continue;
      }
      const owner = circle.members.find((member) => member.id === item.owner);
      if (item.kind === 'session') sessions.push({ ...data, id: item.id, owner: owner?.name ?? 'Someone' });
      if (item.kind === 'topic') topics.push({ ...data, id: item.id });
      if (item.kind === 'layout') layout = data.ids ?? [];
    }
    circles.push({ ...circle, sessions, topics, layout });
  }
  return { user: result.user, circles };
}

export { seal, unseal };

export const escapeHtml = (text) => String(text ?? '').replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
export const initials = (name) => String(name).split(/\s+/).filter(Boolean).slice(0, 2).map((word) => [...word][0].toUpperCase()).join('') || '?';
