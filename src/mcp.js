// The Mac side of the Roost connector (site/src/mcp.js): a claude.ai chat, a cloud Code session or a Grok Bot
// conversation sets its tile with the connector's set_tile on roostmac.com, and this Roost picks those tiles up and
// shows them on the strip. Each tile names the app of the sign-in that set it: claude, grokbot or other.
// - The approve page: http://127.0.0.1:4777/mcp-approve?request=<id> shows what asks to connect. Only a click on
//   Approve, posted from that page, approves it (server.js).
// - The tiles: each is a tile of the `mcp` adapter. Its title, picture, color and notes live in the store like any tile's.
//   Notes from the cloud never land on a session on this Mac: a tile whose id is a local session's Remote Control id is
//   dropped.
import { validatePatch } from './store.js';

// The worker keeps a tile for 24 hours; so does the Mac, from its last update.
export const TILE_MS = 24 * 3600_000;
const SESSION = /^(session_[A-Za-z0-9]{1,100}|chat_[0-9a-f]{16})$/;
export const CHAT_URL = /^https:\/\/claude\.ai\/chat\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A Grok Bot conversation: both parameters, in this order, and nothing else. The worker checks the same.
export const GROK_THREAD = /^grokbot:\/\/app\/v1\/(?:thread|task)\?agent=[A-Za-z0-9_-]{1,128}&id=(?:[0-9a-f]{10}|[A-Z][A-Z0-9]{0,9}-[0-9]{1,10})$/;
// Brings Grok Bot to the front: the click of a Grok Bot tile without its conversation's link.
export const GROK_OPEN = 'grokbot://app/v1/open';
// A chat's key says nothing about where the chat is: its click opens the list of chats.
const CHATS_URL = 'https://claude.ai/recents';
const PHOTOS_AT_ONCE = 4;
// At most this many connector tiles: a leaked token could otherwise fill the strip.
export const MAX_TILES = 50;

const appOf = (tile) => (tile.app === 'claude' || tile.app === 'grokbot' ? tile.app : 'other');
const linkOf = (app) => (app === 'grokbot' ? GROK_THREAD : CHAT_URL);

/**
 * One tile of a pick-up, checked again on the Mac: { id, app, patch, photoUrl, url, at }, or null for one Roost does not
 * take. The fields and limits are validatePatch's; the photo is an https URL to download, and `url` only a Grok Bot
 * conversation's link from Grok Bot, else only a claude.ai chat page.
 */
export function readTile(tile) {
  if (!tile || typeof tile.session !== 'string' || !SESSION.test(tile.session) || !tile.patch || typeof tile.patch !== 'object') return null;
  const { title, emoji, notes, color, photo, url } = tile.patch;
  let patch;
  try {
    patch = validatePatch(Object.fromEntries(Object.entries({ title, emoji, notes, color }).filter(([, value]) => value !== undefined)));
  } catch {
    return null;
  }
  let photoUrl = null;
  if (photo === null) patch.photo = null;
  else if (typeof photo === 'string' && photo.length <= 2048 && photo.startsWith('https://')) photoUrl = photo;
  const app = appOf(tile);
  return { id: tile.session, app, patch, photoUrl, url: typeof url === 'string' && linkOf(app).test(url) ? url : null, at: Number.isFinite(tile.at) ? tile.at : Date.now() };
}

/**
 * Where a click on the tile goes. From Grok Bot: its conversation's link when it set one, else Grok Bot itself. Else a
 * Code session's page, a chat's page when the worker gave one, else the chats.
 */
export function tileUrl(id, url = null, app = 'other') {
  if (app === 'grokbot') return url && GROK_THREAD.test(url) ? url : GROK_OPEN;
  if (id.startsWith('session_')) return `https://claude.ai/code/${id}`;
  return url && CHAT_URL.test(url) ? url : CHATS_URL;
}

/** The command that opens a Grok Bot link: only GROK_OPEN or a conversation's link, else null. */
export function grokBotCommand(url) {
  return url === GROK_OPEN || (typeof url === 'string' && GROK_THREAD.test(url)) ? ['/usr/bin/open', [url]] : null;
}

/** Drops a tile of the connector and what it set: its title, picture, color and notes. */
export function forgetTile(store, id) {
  if (!store.state.mcp?.[id]) return false;
  delete store.state.mcp[id];
  delete store.state.sessions[id];
  store.setOrder(store.state.order.filter((other) => other !== id));
  return true;
}

/** Runs `work` on each item, a few at a time. */
async function eachFew(items, work) {
  const queue = [...items];
  await Promise.all(Array.from({ length: PHOTOS_AT_ONCE }, async () => {
    while (queue.length) await work(queue.shift());
  }));
}

/**
 * Stores what a pick-up brought, then saves, so the next pick-up may ack it. `isBridge(id)`: whether the id is a local
 * session's Remote Control id (also a Desktop session's); such a tile is dropped. `photo(url)` downloads a picture as a
 * data URL. Also drops tiles that got no update for 24 hours, and the ones updated longest ago past MAX_TILES.
 */
export async function applyTiles(store, tiles, { isBridge, photo, now = Date.now(), log = console.error }) {
  const mcp = (store.state.mcp ??= {});
  let changed = false;
  const fetches = [];
  for (const tile of tiles.map(readTile).filter(Boolean)) {
    if (isBridge(tile.id)) {
      changed = forgetTile(store, tile.id) || changed;
      continue;
    }
    if (!(now - tile.at < TILE_MS)) continue;
    const { patch } = tile;
    if ('notes' in patch) patch.notesAt = now;
    store.update(tile.id, patch);
    const before = mcp[tile.id];
    // tileUrl checks the link again against the app, so a link of another app never opens.
    mcp[tile.id] = { at: Math.max(tile.at, before?.at ?? 0), app: tile.app, url: tile.url ?? before?.url ?? null, photoUrl: 'photo' in patch ? null : (before?.photoUrl ?? null) };
    // The same picture again is not downloaded again.
    if (tile.photoUrl && !(tile.photoUrl === before?.photoUrl && store.get(tile.id).photo)) fetches.push(tile);
    changed = true;
  }
  await eachFew(fetches, async ({ id, photoUrl }) => {
    try {
      const dataUrl = await photo(photoUrl);
      if (!mcp[id]) return;
      store.update(id, { photo: dataUrl });
      mcp[id].photoUrl = photoUrl;
    } catch (error) {
      // The URL is a model's choice and may name a person: only say that it failed.
      log(`connector: a tile's picture could not be fetched: ${error.photo ? error.message : 'the download failed.'}`);
    }
  });
  for (const [id, tile] of Object.entries(mcp)) if (!(now - tile.at < TILE_MS)) changed = forgetTile(store, id) || changed;
  const byAge = Object.entries(mcp).sort(([, a], [, b]) => a.at - b.at);
  for (const [id] of byAge.slice(0, Math.max(0, byAge.length - MAX_TILES))) changed = forgetTile(store, id) || changed;
  if (changed) await store.save();
}

/**
 * The adapter of the connector's tiles. Such a tile has no session file and no window: it is never parked, quit or
 * restarted, and without a folder it never goes to a circle. `isBridge` as in applyTiles; `openUrl(url)` opens a
 * claude.ai page, `openGrokBot(url)` a Grok Bot link. The browser adapter comes first, so the tile of a cloud session
 * whose tab is open is that tab's.
 */
export function createMcp({ store, isBridge, openUrl, openGrokBot }) {
  return {
    name: 'mcp',
    failed: false,
    async list() {
      const now = Date.now();
      const entries = Object.entries(store.state.mcp ?? {})
        .filter(([id, tile]) => now - tile.at < TILE_MS && !isBridge(id))
        .map(([id, tile]) => ({
          id,
          adapter: 'mcp',
          // No session file: the tile shows as idle, and its badge comes from its notes.
          file: { sessionId: id, pid: null, status: 'idle', statusUpdatedAt: null, cwd: null, name: null },
          handle: { url: tileUrl(id, tile.url, tile.app) },
          // Until the chat or session sets a title.
          title: tile.app === 'grokbot' ? 'Grok Bot' : id.startsWith('chat_') ? 'Claude chat' : 'Claude Code on the web',
          icon: tile.app === 'grokbot' ? 'grokbot' : 'claude',
          bridge: null,
          screenName: null,
          openable: true,
          front: null,
          ownWindow: false,
          parkable: false,
          quittable: false,
        }));
      return { entries };
    },
    async open({ handle }) {
      await (grokBotCommand(handle.url) ? openGrokBot(handle.url) : openUrl(handle.url));
      return null;
    },
  };
}

const escape = (text) => String(text).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

// The approve page answers with these. Another site may neither frame it nor read where it was opened from.
export const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

/** A page of the approve flow. `html` is already escaped. */
export function page(title, html) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · Roost</title>
<style>
body { font: 16px/1.5 -apple-system, system-ui, sans-serif; max-width: 34rem; margin: 4rem auto; padding: 0 1.5rem; color: #222; }
h1 { font-size: 1.5rem; }
.warn { background: #fff4e5; border-left: 4px solid #e8590c; padding: .5rem 1rem; }
.muted { color: #666; font-size: .9rem; }
button { font: inherit; padding: .5rem 1.25rem; border-radius: 6px; border: 1px solid #999; background: #fff; margin-right: .5rem; cursor: pointer; }
button.primary { background: #c2410c; border-color: #c2410c; color: #fff; }
/* The buttons take no click for the first second, so a click meant for another page cannot land on them. */
form button { animation: arm 1.5s step-end both; }
@keyframes arm { from { pointer-events: none; opacity: .5; } }
</style>
</head>
<body>
<h1>${escape(title)}</h1>
${html}
</body>
</html>`;
}

/** The question: what asks to connect, where it goes back to, and the two buttons. claude.ai is the one known host. */
export function approvePage({ request, nonce, client, redirectHost }) {
  const known = redirectHost === 'claude.ai';
  const warning = known
    ? ''
    : `<p class="warn">${escape(redirectHost)} is not claude.ai. Approve only an app of your own, which you started yourself just now.</p>`;
  return page(
    `Connect ${client} to Roost?`,
    `<p><strong>${escape(client)}</strong> asks to set the titles, pictures, colors and notes of tiles in Roost on this Mac. It cannot read anything.</p>
<p>You go back to <strong>${escape(redirectHost)}</strong>${known ? ", Claude's own site" : ''}.</p>
${warning}
<p class="muted">The name of the app is its own choice, so it proves nothing. Approve only if you just added the Roost connector yourself.</p>
<form method="post" action="/mcp-approve">
<input type="hidden" name="request" value="${escape(request)}">
<input type="hidden" name="nonce" value="${escape(nonce)}">
<button class="primary" type="submit" name="action" value="approve">Approve</button>
<button type="submit" name="action" value="deny">Deny</button>
</form>`,
  );
}
