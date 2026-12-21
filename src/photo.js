// Downloads a picture that a model named by URL (set_tile of the Roost connector), with strict limits: https only, no
// private, loopback, link-local or LAN address, at most 1 MB, an image, 5 seconds, a few redirects with the same checks.
// The host is resolved once and the connection goes to that address, so a DNS rebinding cannot reach this network.
import { execFile } from 'node:child_process';
import { lookup as dnsLookup } from 'node:dns/promises';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

export const PHOTO_MAX_BYTES = 1024 * 1024;
export const PHOTO_TIMEOUT_MS = 5000;
const REDIRECTS = 3;
// What the store keeps as a picture (validatePatch in store.js).
const STORED_MAX = 400_000;
const SIDE = 256;
// A small file can claim a huge picture, which sips would then decode in full.
export const MAX_SIDE = 4096;
export const MAX_PIXELS = 16_000_000;

// Every range that is not the public internet. Two lists: BlockList also checks an IPv4 address against IPv6 rules,
// so the rule for IPv4-mapped addresses would match every IPv4 address.
const blocked4 = new BlockList();
const blocked6 = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked4.addSubnet(net, bits, 'ipv4');
// IPv6, also the forms that carry an IPv4 address (mapped, translated, NAT64, 6to4, Teredo): those are refused whole.
for (const [net, bits] of [
  ['::', 96], ['::ffff:0:0', 96], ['::ffff:0:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) blocked6.addSubnet(net, bits, 'ipv6');

/** Whether an address is on the public internet. */
export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !blocked4.check(address, 'ipv4');
  return family === 6 && !blocked6.check(address, 'ipv6');
}

const refuse = (message) => Object.assign(new Error(message), { photo: true });

/** The URL, if Roost may fetch it: https on port 443, without a user or password. */
function checkUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw refuse('Not a URL.');
  }
  if (url.protocol !== 'https:') throw refuse('Only https.');
  if (url.username || url.password) throw refuse('No user or password in the URL.');
  if (url.port && url.port !== '443') throw refuse('Only port 443.');
  return url;
}

/** The one address to connect to: every address the host has must be public. */
export async function resolvePublic(hostname, lookup = dnsLookup) {
  const host = hostname.replace(/^\[|\]$/g, '');
  const found = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true, verbatim: true });
  if (!found.length) throw refuse('The host has no address.');
  if (!found.every(({ address }) => isPublicAddress(address))) throw refuse('The host is not on the public internet.');
  return found[0];
}

/** GET over https to the address already checked, never to what a second lookup would say. */
function httpsGet(url, { address, family }, signal) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: url.hostname.replace(/^\[|\]$/g, ''),
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: { accept: 'image/jpeg, image/png, image/webp', 'user-agent': 'Roost' },
        agent: false,
        signal,
        lookup: (_host, options, callback) => (options?.all ? callback(null, [{ address, family }]) : callback(null, address, family)),
      },
      (res) => resolve({ status: res.statusCode, headers: res.headers, body: res }),
    );
    req.on('error', reject);
    req.end();
  });
}

/** Rejects once the signal aborts, for a step that takes no signal itself. */
function within(promise, signal) {
  // A step that fails after the time is up must not become an unhandled rejection.
  promise.catch(() => {});
  if (signal.aborted) return Promise.reject(refuse('Too slow.'));
  return Promise.race([promise, new Promise((_, reject) => signal.addEventListener('abort', () => reject(refuse('Too slow.')), { once: true }))]);
}

/** The image type from the first bytes: what the file is, whatever its header says. */
export function sniffImage(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

/** Width and height from the header of a JPEG, PNG or WebP, or null when the header does not say. */
export function imageSize(bytes, type) {
  try {
    if (type === 'png') return bytes.subarray(12, 16).toString('latin1') === 'IHDR' ? { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) } : null;
    if (type === 'webp') {
      const chunk = bytes.subarray(12, 16).toString('latin1');
      if (chunk === 'VP8 ') return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
      if (chunk === 'VP8L') {
        const [b0, b1, b2, b3] = bytes.subarray(21, 25);
        return { width: 1 + (((b1 & 0x3f) << 8) | b0), height: 1 + (((b3 & 0xf) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) };
      }
      if (chunk === 'VP8X') return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
      return null;
    }
    // JPEG: walk the segments to the first start-of-frame.
    let at = 2;
    while (at + 9 < bytes.length) {
      if (bytes[at] !== 0xff) return null;
      const marker = bytes[at + 1];
      if (marker === 0xff) {
        at += 1;
        continue;
      }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) at += 2;
      else at += 2 + bytes.readUInt16BE(at + 2);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Downloads a picture: { type, bytes }, or throws. `lookup` and `get` are for the tests: a fake resolver, and a fake
 * server that answers { status, headers, body }.
 */
export async function fetchPhoto(value, { lookup = dnsLookup, get = httpsGet, timeoutMs = PHOTO_TIMEOUT_MS, maxBytes = PHOTO_MAX_BYTES } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  let url = checkUrl(value);
  for (let hop = 0; hop <= REDIRECTS; hop += 1) {
    const address = await within(resolvePublic(url.hostname, lookup), signal);
    const { status, headers, body } = await within(get(url, address, signal), signal);
    if ([301, 302, 303, 307, 308].includes(status)) {
      body.destroy?.();
      if (!headers.location) throw refuse('A redirect without a location.');
      url = checkUrl(new URL(headers.location, url).href);
      continue;
    }
    try {
      if (status !== 200) throw refuse(`The server answered ${status}.`);
      if (!/^image\/(jpeg|png|webp)\s*(;|$)/i.test(headers['content-type'] ?? '')) throw refuse('Not a JPEG, PNG or WebP image.');
      if (Number(headers['content-length']) > maxBytes) throw refuse('Larger than 1 MB.');
      const bytes = await within(readAtMost(body, maxBytes), signal);
      const type = sniffImage(bytes);
      if (!type) throw refuse('Not a JPEG, PNG or WebP image.');
      const size = imageSize(bytes, type);
      if (!size || !(size.width > 0 && size.height > 0)) throw refuse('The picture does not say its size.');
      if (size.width > MAX_SIDE || size.height > MAX_SIDE || size.width * size.height > MAX_PIXELS) throw refuse('Larger than 4096 pixels a side or 16 megapixels.');
      return { type, bytes };
    } finally {
      body.destroy?.();
    }
  }
  throw refuse('Too many redirects.');
}

/** The body, refused as soon as it passes `maxBytes`. */
async function readAtMost(body, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > maxBytes) throw refuse('Larger than 1 MB.');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

const run = promisify(execFile);

/** A square of 256 pixels from the middle of the picture, as JPEG, with macOS's sips. */
async function squareJpeg(bytes) {
  const dir = await mkdtemp(join(tmpdir(), 'roost-photo-'));
  try {
    const input = join(dir, 'in');
    await writeFile(input, bytes);
    const { stdout } = await run('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', input], { timeout: 10_000 });
    const side = Math.min(...['pixelWidth', 'pixelHeight'].map((key) => Number(new RegExp(`${key}: (\\d+)`).exec(stdout)?.[1])));
    if (!(side > 0)) throw refuse('Not a picture sips can read.');
    // sips scales before it crops when given both at once, so these are two steps.
    await run('/usr/bin/sips', ['-c', String(side), String(side), input, '--out', join(dir, 'square.png')], { timeout: 10_000 });
    await run('/usr/bin/sips', ['-s', 'format', 'jpeg', '-Z', String(SIDE), join(dir, 'square.png'), '--out', join(dir, 'out.jpg')], { timeout: 10_000 });
    return await readFile(join(dir, 'out.jpg'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The picture as the store keeps one a user set: a data URL. On a Mac it becomes a square of 256 pixels, because a tile
 * draws its picture square. Elsewhere it is kept as it came, if it is small enough.
 */
export async function photoDataUrl(url, options = {}) {
  const { type, bytes } = await fetchPhoto(url, options);
  const square = (options.square ?? process.platform === 'darwin') ? await squareJpeg(bytes) : null;
  const dataUrl = square ? `data:image/jpeg;base64,${square.toString('base64')}` : `data:image/${type};base64,${bytes.toString('base64')}`;
  if (dataUrl.length > STORED_MAX) throw refuse('Too large to keep.');
  return dataUrl;
}
