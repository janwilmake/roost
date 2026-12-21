// The browser as a test sets it: the tab list is the JSON file named by ROOST_TEST_BROWSER ({ tabs, failed }, or
// { throws: true }), and every call is a line in <that file>.calls.
import { appendFileSync, readFileSync } from 'node:fs';

const file = process.env.ROOST_TEST_BROWSER;
const record = (...call) => appendFileSync(`${file}.calls`, `${JSON.stringify(call)}\n`);

export const browserRuns = () => true;

export async function listTabs() {
  record('listTabs');
  const fake = JSON.parse(readFileSync(file, 'utf8'));
  if (fake.throws) throw new Error('osascript failed');
  return JSON.stringify(fake);
}

/** Bounds when a listed tab has the URL, else null: the tab is gone. */
export async function focusTab(handle) {
  record('focusTab', handle);
  const { tabs = [] } = JSON.parse(readFileSync(file, 'utf8'));
  return tabs.some(({ url }) => url.startsWith(handle.url)) ? [1, 2, 3, 4] : null;
}

export async function openUrl(url) {
  record('openUrl', url);
}
