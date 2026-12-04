import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import { form } from '../src/billing.js';

const env = {
  DOWNLOAD_URL: 'https://github.com/janwilmake/roost/releases/latest/download/Roost.dmg',
  ASSETS: { fetch: async () => new Response('static') },
};

test('form encodes nested params the way Stripe reads them', () => {
  assert.equal(form({ a: 1, b: { c: 'x' }, d: [{ e: 2 }], f: undefined }).toString(), 'a=1&b%5Bc%5D=x&d%5B0%5D%5Be%5D=2');
});

test('/download points at the latest DMG, /buy at the pricing, and other paths are static', async () => {
  const download = await worker.fetch(new Request('https://roost.test/download'), env);
  assert.equal(download.headers.get('location'), env.DOWNLOAD_URL);
  assert.equal((await worker.fetch(new Request('https://roost.test/buy'), env)).headers.get('location'), 'https://roost.test/#pricing');
  assert.equal(await (await worker.fetch(new Request('https://roost.test/'), env)).text(), 'static');
});
