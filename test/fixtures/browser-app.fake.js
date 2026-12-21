// The browser as a test sets it: the tab list is the JSON file named by ROOST_TEST_BROWSER ({ tabs, failed }, or
// { throws: true }), and every call is a line in <that file>.calls.
import { appendFileSync, readFileSync } from 'node:fs';

const file = process.env.ROOST_TEST_BROWSER;
const record = (...call) => appendFileSync(`${file}.calls`, `${JSON.stringify(call)}\n`);

export async function listTabs() {
  const fake = JSON.parse(readFileSync(file, 'utf8'));
  if (fake.throws) throw new Error('osascript failed');
  return JSON.stringify(fake);
}

export async function focusTab(handle) {
  record('focusTab', handle);
  return [1, 2, 3, 4];
}

export async function openUrl(url) {
  record('openUrl', url);
}
