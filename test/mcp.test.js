// The Mac side of the Roost connector. First its parts: the picture download with a fake resolver and a fake server,
// and the tiles a pick-up brings. Then the server end to end: headless, on a spare port, with a temporary ROOST_HOME, a
// fake sessions folder, a fake Claude Desktop folder, a fake browser (test/fixtures) and a fake roostmac.com. A local
// session has Remote Control on (session_01Local) and a Desktop session shows on claude.ai (session_01Desk): tiles the
// connector sets under those ids never land on them.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { after, before, test } from 'node:test';
import { applyTiles, approvePage, CHAT_URL, createMcp, GROK_OPEN, GROK_THREAD, grokBotCommand, MAX_TILES, readTile, tileUrl, TILE_MS } from '../src/mcp.js';
import { CHAT_URL as WORKER_CHAT_URL, GROK_THREAD as WORKER_GROK_THREAD } from '../site/src/mcp.js';
import { fetchPhoto, imageSize, isPublicAddress, photoDataUrl, resolvePublic, sniffImage } from '../src/photo.js';
import { newKey } from '../src/seal.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- a picture ---

/** A PNG of one color, `width` by `height`. */
function png(width, height) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x80)]);
  const pixels = deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0))]);
}

const PNG = png(4, 2);

/** A fake resolver: host -> addresses, and every lookup it answered. */
function fakeLookup(table) {
  const asked = [];
  const lookup = async (host, options) => {
    asked.push(host);
    assert.deepEqual(options, { all: true, verbatim: true });
    const answer = typeof table[host] === 'function' ? table[host]() : table[host];
    if (!answer) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    return answer.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
  return { lookup, asked };
}

/** A fake server: URL -> { status, headers, body }, and the address each request went to. */
function fakeGet(routes) {
  const requests = [];
  const get = async (url, address) => {
    requests.push({ url: url.href, address: address.address });
    const route = routes[url.href];
    if (!route) return { status: 404, headers: {}, body: [] };
    if (route.hang) return new Promise(() => {});
    return { status: route.status ?? 200, headers: route.headers ?? { 'content-type': 'image/png' }, body: route.body ?? [PNG] };
  };
  return { get, requests };
}

test('only public addresses pass', () => {
  for (const address of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111', '2a00:1450:4001:80b::200e']) assert.equal(isPublicAddress(address), true, address);
  for (const address of [
    '127.0.0.1', '127.1.2.3', '10.0.0.1', '172.16.5.5', '172.31.255.255', '192.168.1.10', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:0:7f00:1', '::ffff:0:a00:1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', 'ff02::1', 'not an ip',
  ]) assert.equal(isPublicAddress(address), false, address);
});

test('a host is refused when any of its addresses is private, also an address given as the host', async () => {
  const { lookup } = fakeLookup({ 'ok.example': ['93.184.216.34'], 'lan.example': ['192.168.1.5'], 'mixed.example': ['93.184.216.34', '127.0.0.1'], 'six.example': ['::1'] });
  assert.deepEqual(await resolvePublic('ok.example', lookup), { address: '93.184.216.34', family: 4 });
  for (const host of ['lan.example', 'mixed.example', 'six.example', '127.0.0.1', '[::1]', '169.254.169.254']) {
    await assert.rejects(resolvePublic(host, lookup), /public internet/, host);
  }
  await assert.rejects(resolvePublic('none.example', lookup), /ENOTFOUND/);
});

test('a picture downloads over https from the address the resolver gave, once per host', async () => {
  // A rebinding resolver: public on the first lookup, loopback after. The connection uses the first answer.
  let lookups = 0;
  const { lookup } = fakeLookup({ 'cdn.example': () => (lookups++ === 0 ? ['93.184.216.34'] : ['127.0.0.1']) });
  const { get, requests } = fakeGet({ 'https://cdn.example/a.png': {} });
  const { type, bytes } = await fetchPhoto('https://cdn.example/a.png', { lookup, get });
  assert.equal(type, 'png');
  assert.deepEqual(bytes, PNG);
  assert.deepEqual(requests, [{ url: 'https://cdn.example/a.png', address: '93.184.216.34' }]);
  assert.equal(lookups, 1);
});

test('a picture is refused: http, another port, a user, a private host, a redirect to http or to a private host', async () => {
  const { lookup, asked } = fakeLookup({ 'cdn.example': ['93.184.216.34'], 'inside.example': ['10.1.2.3'] });
  const { get, requests } = fakeGet({
    'https://cdn.example/to-http': { status: 302, headers: { location: 'http://cdn.example/a.png' } },
    'https://cdn.example/to-inside': { status: 301, headers: { location: 'https://inside.example/a.png' } },
    'https://cdn.example/to-ip': { status: 307, headers: { location: 'https://127.0.0.1/a.png' } },
    'https://cdn.example/loop': { status: 302, headers: { location: '/loop' } },
    'https://cdn.example/nowhere': { status: 302, headers: {} },
  });
  await assert.rejects(fetchPhoto('http://cdn.example/a.png', { lookup, get }), /Only https/);
  await assert.rejects(fetchPhoto('https://cdn.example:8443/a.png', { lookup, get }), /port 443/);
  await assert.rejects(fetchPhoto('https://me:pw@cdn.example/a.png', { lookup, get }), /user or password/);
  await assert.rejects(fetchPhoto('file:///etc/passwd', { lookup, get }), /Only https/);
  await assert.rejects(fetchPhoto('https://inside.example/a.png', { lookup, get }), /public internet/);
  await assert.rejects(fetchPhoto('https://cdn.example/to-http', { lookup, get }), /Only https/);
  await assert.rejects(fetchPhoto('https://cdn.example/to-inside', { lookup, get }), /public internet/);
  await assert.rejects(fetchPhoto('https://cdn.example/to-ip', { lookup, get }), /public internet/);
  await assert.rejects(fetchPhoto('https://cdn.example/loop', { lookup, get }), /Too many redirects/);
  await assert.rejects(fetchPhoto('https://cdn.example/nowhere', { lookup, get }), /without a location/);
  // Nothing ever went to a private address, and the refused URLs before a lookup were never resolved.
  assert.ok(requests.every(({ address }) => address === '93.184.216.34'));
  assert.ok(!asked.includes('127.0.0.1'));
});

test('a picture is refused: not an image, too large, too slow, or not the image it says', async () => {
  const { lookup } = fakeLookup({ 'cdn.example': ['93.184.216.34'] });
  const big = Buffer.alloc(1024 * 1024 + 1);
  const { get } = fakeGet({
    'https://cdn.example/page': { headers: { 'content-type': 'text/html' }, body: [Buffer.from('<html>')] },
    'https://cdn.example/svg': { headers: { 'content-type': 'image/svg+xml' }, body: [Buffer.from('<svg/>')] },
    'https://cdn.example/said-big': { headers: { 'content-type': 'image/png', 'content-length': String(big.length) }, body: [PNG] },
    'https://cdn.example/is-big': { headers: { 'content-type': 'image/png' }, body: [PNG, big] },
    'https://cdn.example/lies': { headers: { 'content-type': 'image/png' }, body: [Buffer.from('<html>not a png</html>')] },
    'https://cdn.example/gone': { status: 404 },
    'https://cdn.example/slow': { hang: true },
  });
  await assert.rejects(fetchPhoto('https://cdn.example/page', { lookup, get }), /JPEG, PNG or WebP/);
  await assert.rejects(fetchPhoto('https://cdn.example/svg', { lookup, get }), /JPEG, PNG or WebP/);
  await assert.rejects(fetchPhoto('https://cdn.example/said-big', { lookup, get }), /1 MB/);
  await assert.rejects(fetchPhoto('https://cdn.example/is-big', { lookup, get }), /1 MB/);
  await assert.rejects(fetchPhoto('https://cdn.example/lies', { lookup, get }), /JPEG, PNG or WebP/);
  await assert.rejects(fetchPhoto('https://cdn.example/gone', { lookup, get }), /answered 404/);
  const started = Date.now();
  await assert.rejects(fetchPhoto('https://cdn.example/slow', { lookup, get, timeoutMs: 300 }), /Too slow/);
  assert.ok(Date.now() - started < 2000);
  // A resolver that never answers counts against the same time.
  await assert.rejects(fetchPhoto('https://cdn.example/a.png', { lookup: () => new Promise(() => {}), get, timeoutMs: 200 }), /Too slow/);
  assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpeg');
  assert.equal(sniffImage(Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1')), 'webp');
});

test('a picture whose header claims more than 4096 pixels a side or 16 megapixels is refused before sips', async () => {
  const bigPng = Buffer.from(PNG);
  bigPng.writeUInt32BE(100_000, 16);
  // A JPEG: start of image, an APP0 segment, then a start of frame of 5000 by 5000.
  const jpeg = (height, width) => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, ...Buffer.alloc(16)]);
  const vp8x = (width, height) => {
    const bytes = Buffer.alloc(30);
    bytes.write('RIFF', 0, 'latin1');
    bytes.write('WEBPVP8X', 8, 'latin1');
    bytes.writeUIntLE(width - 1, 24, 3);
    bytes.writeUIntLE(height - 1, 27, 3);
    return bytes;
  };
  assert.deepEqual(imageSize(PNG, 'png'), { width: 4, height: 2 });
  assert.deepEqual(imageSize(bigPng, 'png'), { width: 100_000, height: 2 });
  assert.deepEqual(imageSize(jpeg(5000, 4000), 'jpeg'), { width: 4000, height: 5000 });
  assert.deepEqual(imageSize(vp8x(20_000, 10), 'webp'), { width: 20_000, height: 10 });
  assert.equal(imageSize(Buffer.from([0xff, 0xd8, 0x00]), 'jpeg'), null);

  const { lookup } = fakeLookup({ 'cdn.example': ['93.184.216.34'] });
  const { get } = fakeGet({
    'https://cdn.example/wide.png': { body: [bigPng] },
    'https://cdn.example/tall.jpg': { headers: { 'content-type': 'image/jpeg' }, body: [jpeg(5000, 100)] },
    'https://cdn.example/many.jpg': { headers: { 'content-type': 'image/jpeg' }, body: [jpeg(4096, 4096)] },
    'https://cdn.example/ok.jpg': { headers: { 'content-type': 'image/jpeg' }, body: [jpeg(4000, 4000)] },
    'https://cdn.example/huge.webp': { headers: { 'content-type': 'image/webp' }, body: [vp8x(20_000, 10)] },
    'https://cdn.example/nosize.jpg': { headers: { 'content-type': 'image/jpeg' }, body: [Buffer.from([0xff, 0xd8, 0xff, 0x00])] },
  });
  for (const name of ['wide.png', 'tall.jpg', 'many.jpg', 'huge.webp']) {
    await assert.rejects(photoDataUrl(`https://cdn.example/${name}`, { lookup, get, square: process.platform === 'darwin' }), /4096 pixels a side or 16 megapixels/, name);
  }
  await assert.rejects(fetchPhoto('https://cdn.example/nosize.jpg', { lookup, get }), /does not say its size/);
  assert.equal((await fetchPhoto('https://cdn.example/ok.jpg', { lookup, get })).type, 'jpeg');
});

test('a picture is kept as a data URL; on a Mac, a square of 256 pixels', async () => {
  const { lookup } = fakeLookup({ 'cdn.example': ['93.184.216.34'] });
  const { get } = fakeGet({ 'https://cdn.example/a.png': { body: [png(600, 300)] } });
  assert.match(await photoDataUrl('https://cdn.example/a.png', { lookup, get, square: false }), /^data:image\/png;base64,iVBORw0KGgo/);
  if (process.platform !== 'darwin') return;
  const square = await photoDataUrl('https://cdn.example/a.png', { lookup, get, square: true });
  assert.match(square, /^data:image\/jpeg;base64,/);
  const jpeg = Buffer.from(square.split(',')[1], 'base64');
  // The JPEG's size, from its start-of-frame marker.
  const frame = jpeg.findIndex((byte, index) => byte === 0xff && [0xc0, 0xc2].includes(jpeg[index + 1]));
  assert.deepEqual([jpeg.readUInt16BE(frame + 5), jpeg.readUInt16BE(frame + 7)], [256, 256]);
});

// --- the tiles ---

/** A store in memory, with the methods applyTiles and createMcp use. */
function memoryStore(state = {}) {
  const store = { state: { order: [], sessions: {}, ...state }, saves: 0 };
  Object.assign(store, {
    get: (id) => store.state.sessions[id] ?? {},
    update: (id, fields) => (store.state.sessions[id] = { ...store.state.sessions[id], ...fields }),
    setOrder: (order) => (store.state.order = order),
    save: async () => (store.saves += 1),
  });
  return store;
}

test('a tile is checked again on the Mac: its id, its fields as validatePatch has them, and only a chat page as its URL', () => {
  const now = Date.now();
  assert.deepEqual(readTile({ session: 'session_01Abc', patch: { title: 'T', notes: '  n  ', color: '#101010', photo: 'https://x.example/p.png' }, at: now }), {
    id: 'session_01Abc',
    app: 'other',
    patch: { title: 'T', notes: 'n', color: '#101010' },
    photoUrl: 'https://x.example/p.png',
    url: null,
    at: now,
  });
  assert.deepEqual(readTile({ session: 'chat_0123456789abcdef', patch: { photo: null, url: 'https://claude.ai/chat/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0' }, at: now }).patch, { photo: null });
  assert.equal(readTile({ session: 'chat_0123456789abcdef', patch: { url: 'https://claude.ai/chat/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0' } }).url, 'https://claude.ai/chat/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0');
  for (const url of ['https://evil.example/chat/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0', 'javascript:alert(1)', 'https://claude.ai/chat/x']) {
    assert.equal(readTile({ session: 'chat_0123456789abcdef', patch: { url } }).url, null, url);
  }
  assert.equal(readTile({ session: 'chat_0123456789abcdef', patch: { photo: 'http://x.example/p.png' } }).photoUrl, null);
  for (const bad of [
    { session: '11111111-2222-4333-8444-555555555555', patch: { title: 'a local session' } },
    { session: 'chat_0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0', patch: { title: 'a browser chat' } },
    { session: 'session_01/../x', patch: {} },
    { session: 'session_01Abc', patch: { notes: 'x'.repeat(3001) } },
    { session: 'session_01Abc', patch: { color: 'red' } },
    { session: 'session_01Abc' },
  ]) assert.equal(readTile(bad), null, JSON.stringify(bad));
  assert.equal(tileUrl('session_01Abc'), 'https://claude.ai/code/session_01Abc');
  assert.equal(tileUrl('chat_0123456789abcdef'), 'https://claude.ai/recents');
  assert.equal(tileUrl('chat_0123456789abcdef', 'https://claude.ai/chat/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0'), 'https://claude.ai/chat/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0');
});

test('a pick-up stores its tiles, never on a bridge of a local session, and drops what is a day old', async () => {
  const now = Date.now();
  const store = memoryStore({ mcp: { session_01Old: { at: now - TILE_MS - 1 }, session_01Bridged: { at: now } }, sessions: { session_01Old: { title: 'old' }, session_01Bridged: { notes: 'came before the bridge was known' } }, order: ['session_01Old', 'session_01Bridged'] });
  const bridges = new Set(['session_01Local', 'session_01Desk', 'session_01Bridged']);
  const fetched = [];
  const photo = async (url) => {
    fetched.push(url);
    if (url.includes('broken')) throw Object.assign(new Error('The server answered 500.'), { photo: true });
    return 'data:image/jpeg;base64,AAAA';
  };
  const logs = [];
  const options = { isBridge: (id) => bridges.has(id), photo, now, log: (line) => logs.push(line) };
  await applyTiles(
    store,
    [
      { session: 'session_01Cloud', patch: { title: 'Cloud', notes: 'Waiting for you:\n- reply', photo: 'https://x.example/p.png' }, at: now - 1000 },
      { session: 'session_01Local', patch: { notes: 'Waiting for you:\n- from the cloud' }, at: now },
      { session: 'session_01Desk', patch: { title: 'from the cloud' }, at: now },
      { session: 'session_01Bridged', patch: { title: 'again' }, at: now },
      { session: 'chat_0123456789abcdef', patch: { emoji: '🐓', photo: 'https://x.example/broken.png' }, at: now },
      { session: 'session_01Stale', patch: { title: 'a day old' }, at: now - TILE_MS - 1 },
      { session: '11111111-2222-4333-8444-555555555555', patch: { notes: 'a local id' }, at: now },
    ],
    options,
  );
  assert.deepEqual(Object.keys(store.state.mcp).sort(), ['chat_0123456789abcdef', 'session_01Cloud']);
  assert.deepEqual(Object.keys(store.state.sessions).sort(), ['chat_0123456789abcdef', 'session_01Cloud']);
  assert.deepEqual(store.state.order, []);
  assert.deepEqual({ ...store.state.sessions.session_01Cloud, notesAt: 0 }, { title: 'Cloud', notes: 'Waiting for you:\n- reply', notesAt: 0, photo: 'data:image/jpeg;base64,AAAA' });
  assert.deepEqual(store.state.sessions.chat_0123456789abcdef, { emoji: '🐓' });
  assert.deepEqual(logs, ["connector: a tile's picture could not be fetched: The server answered 500."]);
  assert.equal(store.saves, 1);

  // The same picture again is not downloaded again; a new one is, and null removes it.
  await applyTiles(store, [{ session: 'session_01Cloud', patch: { photo: 'https://x.example/p.png' }, at: now }], options);
  assert.equal(fetched.filter((url) => url === 'https://x.example/p.png').length, 1);
  await applyTiles(store, [{ session: 'session_01Cloud', patch: { photo: null }, at: now }], options);
  assert.equal(store.state.sessions.session_01Cloud.photo, null);
});

test('at most 50 connector tiles: the ones updated longest ago go', async () => {
  const now = Date.now();
  const store = memoryStore();
  const tiles = Array.from({ length: MAX_TILES + 5 }, (_, index) => ({ session: `session_01T${index}`, patch: { title: `T${index}` }, at: now - (MAX_TILES + 5 - index) * 1000 }));
  // Out of order: the cap goes by the time of the update, not by the order of the pick-up.
  await applyTiles(store, [...tiles.slice(30), ...tiles.slice(0, 30)], { isBridge: () => false, photo: async () => null, now });
  assert.equal(Object.keys(store.state.mcp).length, MAX_TILES);
  for (let index = 0; index < 5; index += 1) {
    assert.equal(store.state.mcp[`session_01T${index}`], undefined);
    assert.equal(store.state.sessions[`session_01T${index}`], undefined);
  }
  assert.ok(store.state.mcp.session_01T5);
  // A new one pushes out the oldest left.
  await applyTiles(store, [{ session: 'session_01New', patch: { title: 'new' }, at: now }], { isBridge: () => false, photo: async () => null, now });
  assert.deepEqual([Boolean(store.state.mcp.session_01New), Boolean(store.state.mcp.session_01T5), Object.keys(store.state.mcp).length], [true, false, MAX_TILES]);
});

test('the connector adapter lists the tiles of the last day, without bridges, and opens their claude.ai page', async () => {
  const now = Date.now();
  const store = memoryStore({ mcp: { session_01Cloud: { at: now }, chat_0123456789abcdef: { at: now, url: null }, session_01Old: { at: now - TILE_MS - 1 }, session_01Local: { at: now } } });
  const opened = [];
  const adapter = createMcp({ store, isBridge: (id) => id === 'session_01Local', openUrl: async (url) => opened.push(url) });
  const { entries } = await adapter.list();
  assert.deepEqual(entries.map(({ id }) => id), ['session_01Cloud', 'chat_0123456789abcdef']);
  assert.deepEqual(
    entries.map(({ adapter: name, file, parkable, quittable, ownWindow, title }) => ({ name, cwd: file.cwd, pid: file.pid, parkable, quittable, ownWindow, title })),
    [
      { name: 'mcp', cwd: null, pid: null, parkable: false, quittable: false, ownWindow: false, title: 'Claude Code on the web' },
      { name: 'mcp', cwd: null, pid: null, parkable: false, quittable: false, ownWindow: false, title: 'Claude chat' },
    ],
  );
  for (const entry of entries) await adapter.open(entry);
  assert.deepEqual(opened, ['https://claude.ai/code/session_01Cloud', 'https://claude.ai/recents']);
});

const THREAD = 'grokbot://app/v1/thread?agent=bot_01-Ab&id=0123456789';

test('a Grok Bot tile: its link only from Grok Bot and only a thread or task link, else Grok Bot itself; claude tiles as before', () => {
  // The worker checks the same links.
  assert.equal(GROK_THREAD.source, WORKER_GROK_THREAD.source);
  assert.equal(CHAT_URL.source, WORKER_CHAT_URL.source);
  const chat = 'https://claude.ai/chat/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
  const grok = (url) => readTile({ session: 'chat_0123456789abcdef', app: 'grokbot', patch: { url } });
  assert.deepEqual([grok(THREAD).app, grok(THREAD).url], ['grokbot', THREAD]);
  assert.equal(grok('grokbot://app/v1/task?agent=b&id=ABC-123').url, 'grokbot://app/v1/task?agent=b&id=ABC-123');
  for (const url of [`${THREAD}&x=1`, 'grokbot://app/v1/thread?id=0123456789', 'grokbot://app/v1/open', 'grokbot://app/v1/prompt?agent=b&id=0123456789', 'sand://app/v1/thread?agent=b&id=0123456789', 'javascript:alert(1)', chat]) {
    assert.equal(grok(url).url, null, url);
  }
  // A claude.ai or other tile takes no Grok Bot link; an unknown app is other.
  for (const app of ['claude', 'other', undefined, 'evil']) {
    assert.equal(readTile({ session: 'chat_0123456789abcdef', app, patch: { url: THREAD } }).url, null);
    assert.equal(readTile({ session: 'chat_0123456789abcdef', app, patch: { url: chat } }).url, chat);
  }
  assert.equal(readTile({ session: 'chat_0123456789abcdef', app: 'evil', patch: { title: 'x' } }).app, 'other');

  assert.equal(tileUrl('chat_0123456789abcdef', THREAD, 'grokbot'), THREAD);
  assert.equal(tileUrl('chat_0123456789abcdef', null, 'grokbot'), GROK_OPEN);
  assert.equal(tileUrl('session_01Abc', null, 'grokbot'), GROK_OPEN);
  assert.equal(tileUrl('chat_0123456789abcdef', `${THREAD}&x=1`, 'grokbot'), GROK_OPEN);
  assert.equal(tileUrl('chat_0123456789abcdef', chat, 'grokbot'), GROK_OPEN);
  for (const app of ['claude', 'other']) {
    assert.equal(tileUrl('chat_0123456789abcdef', THREAD, app), 'https://claude.ai/recents');
    assert.equal(tileUrl('chat_0123456789abcdef', chat, app), chat);
    assert.equal(tileUrl('session_01Abc', null, app), 'https://claude.ai/code/session_01Abc');
  }

  // The only commands that open Grok Bot.
  assert.deepEqual(grokBotCommand(THREAD), ['/usr/bin/open', [THREAD]]);
  assert.deepEqual(grokBotCommand(GROK_OPEN), ['/usr/bin/open', [GROK_OPEN]]);
  for (const url of [`${THREAD}&x=1`, 'grokbot://app/v1/prompt?agent=b&id=0123456789&text=rm', 'grokbot://app/v1/open?x=1', 'sand://app/v1/open', 'claude://x', 'javascript:alert(1)', chat, '-a Terminal', null]) {
    assert.equal(grokBotCommand(url), null, String(url));
  }
});

test('the connector adapter titles a Grok Bot tile Grok Bot with its own mark, and opens it in Grok Bot', async () => {
  const now = Date.now();
  const store = memoryStore();
  await applyTiles(
    store,
    [
      { session: 'chat_00000000000000aa', app: 'grokbot', patch: { notes: 'About: a trip' }, at: now },
      { session: 'chat_00000000000000bb', app: 'grokbot', patch: { title: 'Taxes', url: THREAD }, at: now },
      { session: 'chat_0123456789abcdef', app: 'claude', patch: { title: 'A chat' }, at: now },
    ],
    { isBridge: () => false, photo: async () => null, now },
  );
  // A later update without a url keeps the link.
  await applyTiles(store, [{ session: 'chat_00000000000000bb', app: 'grokbot', patch: { emoji: '🧾' }, at: now }], { isBridge: () => false, photo: async () => null, now });
  const opened = [];
  const adapter = createMcp({ store, isBridge: () => false, openUrl: async (url) => opened.push(['browser', url]), openGrokBot: async (url) => opened.push(['grokbot', url]) });
  const { entries } = await adapter.list();
  assert.deepEqual(
    entries.map(({ id, title, icon, handle }) => ({ id, title, icon, url: handle.url })),
    [
      { id: 'chat_00000000000000aa', title: 'Grok Bot', icon: 'grokbot', url: GROK_OPEN },
      { id: 'chat_00000000000000bb', title: 'Grok Bot', icon: 'grokbot', url: THREAD },
      { id: 'chat_0123456789abcdef', title: 'Claude chat', icon: 'claude', url: 'https://claude.ai/recents' },
    ],
  );
  for (const entry of entries) await adapter.open(entry);
  assert.deepEqual(opened, [['grokbot', GROK_OPEN], ['grokbot', THREAD], ['browser', 'https://claude.ai/recents']]);
});

test('the approve page escapes what it shows, and warns for a host that is not claude.ai', () => {
  const html = approvePage({ request: 'a'.repeat(48), nonce: 'b'.repeat(48), client: '<script>alert(1)</script>', redirectHost: 'evil.example"><img>' });
  assert.ok(!html.includes('<script>alert'));
  assert.ok(!html.includes('"><img>'));
  assert.match(html, /&#60;script&#62;alert\(1\)&#60;\/script&#62;/);
  assert.match(html, /is not claude\.ai/);
  assert.doesNotMatch(approvePage({ request: 'a'.repeat(48), nonce: 'b'.repeat(48), client: 'Claude', redirectHost: 'claude.ai' }), /is not claude\.ai/);
  // Grok Bot's return address as an app: shown in full, with the same warning, and nothing that vouches for it.
  const grok = approvePage({ request: 'a'.repeat(48), nonce: 'b'.repeat(48), client: 'Grok Bot', redirectHost: 'grokbot://mcp/oauth/callback' });
  assert.match(grok, /You go back to <strong>grokbot:\/\/mcp\/oauth\/callback<\/strong>\./);
  assert.match(grok, /grokbot:\/\/mcp\/oauth\/callback is not claude\.ai/);
  assert.match(grok, /proves nothing/);
});

// --- the server, end to end ---

const LOCAL = '11111111-2222-4333-8444-555555555555';
const DESK_LOCAL = 'local_22222222-1111-4111-8111-111111111111';
const REQUEST = 'a1'.repeat(24);
const EVIL_REQUEST = 'e1'.repeat(24);
const SECRET = 'c0ffee'.repeat(8);
const CHAT = 'chat_0123456789abcdef';

let dir;
let port;
let server;
let cloud;
let cloudPort;
let sleeper;
let browserFile;
let serverOutput = '';
// What the fake roostmac.com got: approvals, pick-ups with their ack, disconnects, and every PUT to a circle.
const approvals = [];
const acks = [];
const disconnects = [];
const puts = [];
let waiting = [];

const freePort = () =>
  new Promise((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address();
      probe.close(() => resolve(free));
    });
  });

async function api(path, body) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

async function snapshotWhen(ready) {
  let last;
  for (let tries = 0; tries < 300; tries += 1) {
    last = (await api('/api/sessions?fresh')).body;
    if (ready(last)) return last;
    await wait(100);
  }
  assert.fail(`The snapshot never got there: ${JSON.stringify(last)}`);
}

const tile = (snapshot, id) => snapshot.sessions.find((session) => session.id === id);
const calls = () => (existsSync(`${browserFile}.calls`) ? readFileSync(`${browserFile}.calls`, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
// What the browser was asked to open or focus: a poll may list the tabs at any moment.
const opens = () => calls().filter(([name]) => name !== 'listTabs');

/** The approve page as a browser gets it, and the nonce in its form. */
async function approvePageFor(request) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp-approve?request=${request}`);
  const html = await response.text();
  return { response, html, nonce: /name="nonce" value="([0-9a-f]+)"/.exec(html)?.[1] };
}

function postForm(fields, headers = {}) {
  return fetch(`http://127.0.0.1:${port}/mcp-approve`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: `http://127.0.0.1:${port}`, ...headers },
    body: new URLSearchParams(fields).toString(),
  });
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'roost-mcp-test-'));
  mkdirSync(join(dir, 'sessions'));
  mkdirSync(join(dir, 'home'));
  mkdirSync(join(dir, 'fakehome'));
  const org = join(dir, 'support', 'claude-code-sessions', 'account', 'org');
  mkdirSync(org, { recursive: true });
  browserFile = join(dir, 'browser.json');
  writeFileSync(browserFile, JSON.stringify({ tabs: [], failed: [] }));

  const now = Date.now();
  sleeper = spawn('sleep', ['300'], { stdio: 'ignore' });
  writeFileSync(
    join(dir, 'sessions', `${sleeper.pid}.json`),
    JSON.stringify({ pid: sleeper.pid, sessionId: LOCAL, cwd: dir, status: 'idle', statusUpdatedAt: now, kind: 'interactive', entrypoint: 'cli', bridgeSessionId: 'session_01Local' }),
  );
  // A Claude Desktop session, not running, that shows on claude.ai as session_01Desk.
  writeFileSync(
    join(org, `${DESK_LOCAL}.json`),
    JSON.stringify({ sessionId: DESK_LOCAL, cliSessionId: '22222222-2222-4222-8222-222222222222', cwd: dir, title: 'Desk', isArchived: false, createdAt: now - 3600_000, lastActivityAt: now - 60_000, bridgeSessionIds: ['session_01Desk'] }),
  );

  cloudPort = await freePort();
  cloud = createHttpServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text.startsWith('{') ? JSON.parse(text) : {};
    const reply = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    assert.equal(req.headers.authorization, 'Bearer t');
    if (req.method === 'PUT') puts.push(req.url);
    if (req.url.startsWith('/api/cloud/sync')) return reply(200, { circles: [{ id: 'c1', name: 'c1', role: 'admin', permission: 'takeover', members: [{ id: 'u1', name: 'Me' }], items: [], handoffs: [], snapshots: [], cursor: 1 }], suggestions: [], user: { id: 'u1', name: 'Me' } });
    if (req.url === '/api/cloud/mcp/request') {
      if (body.request === REQUEST) return reply(200, { client: 'Claude', redirectHost: 'claude.ai', approved: approvals.length > 0, expiresAt: now + 600_000 });
      if (body.request === EVIL_REQUEST) return reply(200, { client: '<img src=x onerror=alert(1)>', redirectHost: 'evil.example', approved: false, expiresAt: now + 600_000 });
      return reply(404, { error: 'This request is unknown or has expired. Start again from Claude.' });
    }
    if (req.url === '/api/cloud/mcp/approve') {
      approvals.push(body.request);
      if (approvals.length > 1) return reply(409, { error: 'This request was approved already.' });
      return reply(200, { ok: true, continue: `http://127.0.0.1:${cloudPort}/mcp/authorize/continue?request=${body.request}&secret=${SECRET}` });
    }
    if (req.url.startsWith('/api/cloud/tiles')) {
      const ack = Number(new URL(req.url, 'http://x').searchParams.get('ack'));
      acks.push(ack);
      waiting = waiting.filter((row) => row.seq > ack);
      return reply(200, { tiles: waiting.map(({ seq, ...rest }) => rest), cursor: waiting.length ? waiting.at(-1).seq : ack });
    }
    if (req.method === 'DELETE' && req.url === '/api/cloud/mcp/tokens') {
      disconnects.push(req.url);
      return reply(200, { ok: true });
    }
    return reply(200, { ok: true });
  }).listen(cloudPort, '127.0.0.1');
  writeFileSync(join(dir, 'home', 'cloud.json'), JSON.stringify({ user: { id: 'u1', name: 'Me' }, token: 't', circles: { c1: { key: newKey(), name: 'c1', strip: true, transcripts: false } }, rules: [] }));

  port = await freePort();
  server = spawn(process.execPath, ['--import', new URL('./fixtures/fake-browser.js', import.meta.url).href, new URL('../src/server.js', import.meta.url).pathname], {
    env: {
      ...process.env,
      HOME: join(dir, 'fakehome'),
      ROOST_HOME: join(dir, 'home'),
      ROOST_SESSIONS_DIR: join(dir, 'sessions'),
      ROOST_HISTORY_FILE: join(dir, 'history.jsonl'),
      ROOST_PORT: String(port),
      ROOST_HEADLESS: '1',
      ROOST_BROWSER: '1',
      ROOST_DESKTOP: '',
      ROOST_DESKTOP_DIR: join(dir, 'support', 'claude-code-sessions'),
      ROOST_CLOUD: `http://127.0.0.1:${cloudPort}`,
      ROOST_TILES_EVERY_MS: '200',
      ROOST_TEST_BROWSER: browserFile,
      ROOST_TEST_DESKTOP: join(dir, 'desktop-opened.txt'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (chunk) => (serverOutput += chunk));
  server.stderr.on('data', (chunk) => (serverOutput += chunk));
  for (let tries = 0; tries < 100; tries += 1) {
    if (await api('/api/health').then(({ status }) => status === 200, () => false)) return;
    await wait(100);
  }
  assert.fail('The server did not start.');
});

after(async () => {
  sleeper?.kill();
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill();
    await exited;
  }
  cloud?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('the approve page shows the request, approves nothing on load, and cannot be framed', async () => {
  const { response, html, nonce } = await approvePageFor(REQUEST);
  assert.equal(response.status, 200);
  assert.match(html, /Connect Claude to Roost\?/);
  assert.match(html, /claude\.ai<\/strong>, Claude's own site/);
  assert.ok(nonce);
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  // The buttons take no click for the first second.
  assert.match(html, /form button \{ animation: arm 1.5s step-end both; \}/);
  assert.match(html, /@keyframes arm \{ from \{ pointer-events: none;/);
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(approvals, []);

  const evil = await approvePageFor(EVIL_REQUEST);
  assert.ok(!evil.html.includes('<img src=x'));
  assert.match(evil.html, /evil\.example is not claude\.ai/);

  assert.equal((await approvePageFor('nope')).response.status, 400);
  const unknown = await approvePageFor('f'.repeat(48));
  assert.equal(unknown.response.status, 404);
  assert.match(unknown.html, /unknown or has expired/);
  // Another host name for this server, such as a DNS rebinding, gets nothing.
  const rebound = await new Promise((resolve, reject) =>
    httpRequest({ host: '127.0.0.1', port, path: `/mcp-approve?request=${REQUEST}`, headers: { host: `evil.example:${port}` } }, (res) => resolve(res.resume().statusCode)).on('error', reject).end(),
  );
  assert.equal(rebound, 403);
  assert.deepEqual(approvals, []);
});

test('only a post from the page itself approves: its origin, its nonce, once', async () => {
  const { nonce } = await approvePageFor(REQUEST);
  const fields = { request: REQUEST, nonce, action: 'approve' };
  // Another site's form, a form without an origin, a cross-site fetch, JSON, a wrong nonce or another request.
  assert.equal((await postForm(fields, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await postForm(fields, { origin: 'null' })).status, 403);
  assert.equal((await postForm(fields, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await postForm(fields, { 'content-type': 'application/json' })).status, 403);
  assert.equal((await postForm({ ...fields, nonce: 'f'.repeat(48) })).status, 403);
  assert.equal((await postForm({ ...fields, request: EVIL_REQUEST })).status, 403);
  assert.deepEqual(approvals, []);

  // The nonce went with the post that named another request: a new page gives a new one.
  let fresh = await approvePageFor(REQUEST);
  // An Approve within 1.5 s of the page is a click meant for something else: the page shows again, with a new nonce.
  const early = await postForm({ request: REQUEST, nonce: fresh.nonce, action: 'approve' });
  assert.equal(early.status, 200);
  const earlyHtml = await early.text();
  assert.match(earlyHtml, /Connect Claude to Roost\?/);
  const reissued = /name="nonce" value="([0-9a-f]+)"/.exec(earlyHtml)[1];
  assert.notEqual(reissued, fresh.nonce);
  assert.deepEqual(approvals, []);
  assert.equal((await postForm({ request: REQUEST, nonce: fresh.nonce, action: 'approve' })).status, 403);
  fresh = { nonce: reissued };
  await wait(1600);
  const approved = await postForm({ request: REQUEST, nonce: fresh.nonce, action: 'approve' }, { 'sec-fetch-site': 'same-origin' });
  assert.equal(approved.status, 303);
  assert.equal(approved.headers.get('location'), `http://127.0.0.1:${cloudPort}/mcp/authorize/continue?request=${REQUEST}&secret=${SECRET}`);
  assert.equal(approved.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(await approved.text(), '');
  assert.deepEqual(approvals, [REQUEST]);
  assert.equal((await postForm({ request: REQUEST, nonce: fresh.nonce, action: 'approve' })).status, 403);
  // Approved now: the page says so and offers no button.
  const again = await approvePageFor(REQUEST);
  assert.equal(again.response.status, 409);
  assert.equal(again.nonce, undefined);
  assert.equal((await api('/api/cloud')).body.mcp, true);
  // The continue URL and its secret are never logged, nor kept.
  await wait(300);
  assert.ok(!serverOutput.includes(SECRET));
  assert.ok(!readFileSync(join(dir, 'home', 'cloud.json'), 'utf8').includes(SECRET));
  if (existsSync(join(dir, 'home', 'state.json'))) assert.ok(!readFileSync(join(dir, 'home', 'state.json'), 'utf8').includes(SECRET));
});

test('Deny approves nothing', async () => {
  const { nonce } = await approvePageFor(EVIL_REQUEST);
  const denied = await postForm({ request: EVIL_REQUEST, nonce, action: 'deny' });
  assert.equal(denied.status, 200);
  assert.match(await denied.text(), /Nothing was approved/);
  assert.deepEqual(approvals, [REQUEST]);
});

test('cloud tiles show on the strip, never on a local or Desktop session, and are acked once stored', async () => {
  const now = Date.now();
  waiting = [
    { seq: 1, session: 'session_01Local', patch: { notes: 'Waiting for you:\n- from the cloud' }, at: now },
    { seq: 2, session: 'session_01Desk', patch: { title: 'from the cloud', notes: 'Waiting for you:\n- from the cloud' }, at: now },
    { seq: 3, session: 'session_01Cloud', patch: { title: 'Cloud work', emoji: '☁️', color: '#101828', notes: 'About: x\nWaiting for you:\n- review the PR', photo: 'https://192.168.1.10/me.png' }, at: now },
    { seq: 4, session: CHAT, patch: { title: 'A chat', notes: 'In progress:\n- a draft' }, at: now },
    { seq: 5, session: 'session_01Stale', patch: { title: 'a day old' }, at: now - TILE_MS - 1000 },
  ];
  const snapshot = await snapshotWhen((body) => tile(body, 'session_01Cloud') && tile(body, CHAT));
  const cloudTile = tile(snapshot, 'session_01Cloud');
  assert.deepEqual(
    { via: cloudTile.via, mcp: cloudTile.mcp, title: cloudTile.title, emoji: cloudTile.emoji, color: cloudTile.color, waiting: cloudTile.waiting, status: cloudTile.status, cwd: cloudTile.cwd, pid: cloudTile.pid, photo: cloudTile.photo, share: cloudTile.share },
    { via: 'mcp', mcp: true, title: 'Cloud work', emoji: '☁️', color: '#101828', waiting: 1, status: 'quiet', cwd: null, pid: null, photo: null, share: [] },
  );
  assert.deepEqual([tile(snapshot, CHAT).title, tile(snapshot, CHAT).status, tile(snapshot, CHAT).wip], ['A chat', 'wip', '1 item in progress']);
  // The local session and the Desktop session keep their own notes and get no second tile.
  assert.equal(tile(snapshot, LOCAL).notes, null);
  assert.equal(tile(snapshot, LOCAL).waiting, 0);
  assert.equal(tile(snapshot, '22222222-2222-4222-8222-222222222222').title, 'Desk');
  assert.equal(tile(snapshot, '22222222-2222-4222-8222-222222222222').waiting, 0);
  for (const id of ['session_01Local', 'session_01Desk', 'session_01Stale']) assert.equal(tile(snapshot, id), undefined, id);
  const state = JSON.parse(readFileSync(join(dir, 'home', 'state.json'), 'utf8'));
  for (const id of ['session_01Local', 'session_01Desk', 'session_01Stale']) assert.equal(state.sessions[id], undefined, id);
  assert.deepEqual(Object.keys(state.mcp).sort(), [CHAT, 'session_01Cloud']);
  // The next pick-up acks what was stored.
  for (let tries = 0; !acks.includes(5) && tries < 50; tries += 1) await wait(100);
  assert.ok(acks.includes(5));
  assert.equal(JSON.parse(readFileSync(join(dir, 'home', 'cloud.json'), 'utf8')).mcpCursor, 5);
  // The picture on a LAN address was never fetched: the server says only that it failed.
  assert.match(serverOutput, /a tile's picture could not be fetched: The host is not on the public internet/);
  assert.ok(!serverOutput.includes('192.168.1.10'));
});

test('a cloud tile opens its tab or its page, is never quit, parked or shared, and Remove drops it', async () => {
  writeFileSync(browserFile, JSON.stringify({ tabs: [{ browser: 'Safari', windowId: 1, index: 1, url: 'https://claude.ai/code/session_01Cloud', title: 'Cloud - Claude' }], failed: [] }));
  // With its tab open, the tile is that tab's, with what the session set.
  let snapshot = await snapshotWhen((body) => tile(body, 'session_01Cloud')?.via === 'browser');
  assert.deepEqual([tile(snapshot, 'session_01Cloud').title, tile(snapshot, 'session_01Cloud').waiting, tile(snapshot, 'session_01Cloud').mcp], ['Cloud work', 1, true]);
  assert.equal((await api('/api/sessions/session_01Cloud/open', {})).status, 200);
  assert.deepEqual(opens().at(-1), ['focusTab', { browser: 'Safari', url: 'https://claude.ai/code/session_01Cloud' }]);

  writeFileSync(browserFile, JSON.stringify({ tabs: [], failed: [] }));
  snapshot = await snapshotWhen((body) => tile(body, 'session_01Cloud')?.via === 'mcp');
  assert.equal((await api('/api/sessions/session_01Cloud/open', {})).status, 200);
  assert.deepEqual(opens().at(-1), ['openUrl', 'https://claude.ai/code/session_01Cloud']);
  assert.equal((await api(`/api/sessions/${CHAT}/open`, {})).status, 200);
  assert.deepEqual(opens().at(-1), ['openUrl', 'https://claude.ai/recents']);

  assert.equal((await api('/api/sessions/session_01Cloud/quit', {})).status, 409);
  assert.equal((await api('/api/sessions/session_01Cloud', { snoozeUntil: Date.now() + 3600_000 })).status, 200);
  snapshot = await snapshotWhen((body) => tile(body, 'session_01Cloud')?.status === 'snoozed');
  assert.equal(tile(snapshot, 'session_01Cloud').parked, false);
  assert.deepEqual(puts.filter((url) => /session_01|chat_/.test(url)), []);

  assert.equal((await api(`/api/sessions/${LOCAL}/remove`, {})).status, 404);
  assert.equal((await api(`/api/sessions/${CHAT}/remove`, {})).status, 200);
  snapshot = await snapshotWhen((body) => !tile(body, CHAT));
  assert.ok(tile(snapshot, 'session_01Cloud'));
  assert.equal(JSON.parse(readFileSync(join(dir, 'home', 'state.json'), 'utf8')).sessions[CHAT], undefined);
});

test('a Grok Bot tile shows as Grok Bot with its mark, and never opens through the browser', async () => {
  const before = opens().length;
  waiting = [{ seq: 6, session: 'chat_00000000000000aa', app: 'grokbot', patch: { notes: 'About: a trip', url: THREAD }, at: Date.now() }];
  const snapshot = await snapshotWhen((body) => tile(body, 'chat_00000000000000aa'));
  assert.deepEqual([tile(snapshot, 'chat_00000000000000aa').title, tile(snapshot, 'chat_00000000000000aa').icon], ['Grok Bot', 'grokbot']);
  const icon = await fetch(`http://127.0.0.1:${port}/api/icons/grokbot`);
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('content-type'), 'image/png');
  assert.equal((await api('/api/sessions/chat_00000000000000aa/open', {})).status, 200);
  assert.equal(opens().length, before);
});

test('Disconnect ends the sign-ins, drops the tiles and stops the pick-up', async () => {
  assert.ok(tile((await api('/api/sessions')).body, 'session_01Cloud'));
  const result = await api('/api/cloud/mcp/disconnect', {});
  // A pick-up that started before the Disconnect may still land, one at most: they run one after another.
  const picked = acks.length;
  assert.equal(result.status, 200);
  assert.equal(result.body.mcp, false);
  assert.deepEqual(disconnects, ['/api/cloud/mcp/tokens']);
  await snapshotWhen((body) => !tile(body, 'session_01Cloud'));
  const state = JSON.parse(readFileSync(join(dir, 'home', 'state.json'), 'utf8'));
  assert.deepEqual([state.mcp, state.sessions.session_01Cloud], [{}, undefined]);
  await wait(600);
  const settled = acks.length;
  await wait(600);
  assert.equal(acks.length, settled);
  assert.ok(settled - picked <= 1);
});
