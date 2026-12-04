// End-to-end encryption for what a circle shares: AES-256-GCM with the circle's key, which the server never sees.
// The same file runs in Node (src/seal.js) and in the browser (site/public/seal.js); a test keeps the two equal.

const subtle = globalThis.crypto.subtle;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBase64Url(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (let start = 0; start < view.length; start += 0x8000) binary += String.fromCharCode(...view.subarray(start, start + 0x8000));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(text) {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** A new circle key: 32 random bytes, base64url. */
export function newKey() {
  return toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
}

const keys = new Map();
function importKey(key) {
  if (!keys.has(key)) keys.set(key, subtle.importKey('raw', fromBase64Url(key), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']));
  return keys.get(key);
}

/** Encrypts bytes; the result is the 12-byte IV followed by the ciphertext. */
export async function sealBytes(key, bytes) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, await importKey(key), bytes));
  const out = new Uint8Array(12 + sealed.length);
  out.set(iv);
  out.set(sealed, 12);
  return out;
}

export async function openBytes(key, sealed) {
  const view = sealed instanceof Uint8Array ? sealed : new Uint8Array(sealed);
  return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: view.subarray(0, 12) }, await importKey(key), view.subarray(12)));
}

/** Encrypts a value as JSON into a string the server can store. */
export async function seal(key, value) {
  return toBase64Url(await sealBytes(key, encoder.encode(JSON.stringify(value))));
}

/** Decrypts a string from seal(). Throws when the key is wrong or the text was changed. */
export async function unseal(key, text) {
  return JSON.parse(decoder.decode(await openBytes(key, fromBase64Url(text))));
}
