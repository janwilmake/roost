import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hideSecrets } from '../src/redact.js';

// Built at run time, so no scanner takes these fakes for real keys.
const fake = (prefix, length = 32) => prefix + 'a1B2c3D4e5'.repeat(6).slice(0, length);

test('hideSecrets hides key shapes and keeps the rest of the text', () => {
  for (const key of [fake('sk-ant-'), fake('sk-proj-'), fake('sk' + '_live_'), fake('whsec_'), 'AKIA' + 'ABCDEFGHIJKLMNOP', fake('xoxb-'), fake('ghp_', 36), fake('github_pat_', 40), fake('AIza', 35)]) {
    assert.equal(hideSecrets(`use ${key} now`), 'use [secret hidden] now', key.slice(0, 8));
  }
  const pem = ['-----BEGIN RSA PRIVATE KEY-----', 'MIIEow', '-----END RSA PRIVATE KEY-----'].join('\n');
  assert.equal(hideSecrets(`key:\n${pem}\nok`), 'key:\n[secret hidden]\nok');
  assert.equal(hideSecrets('postgres://app:' + 'hunter22' + '@db.example.com/x'), 'postgres://app:[secret hidden]@db.example.com/x');
  assert.equal(hideSecrets('STRIPE_SECRET_KEY=' + fake('x', 20) + '\nPORT=3000'), 'STRIPE_SECRET_KEY=[secret hidden]\nPORT=3000');
  assert.equal(hideSecrets('Fix the skip-link and the task list'), 'Fix the skip-link and the task list');
  assert.equal(hideSecrets(undefined), undefined);
});
