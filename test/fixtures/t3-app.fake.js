// T3 Code as a test sets it: every command Roost would run is a line in the file named by ROOST_TEST_T3.
import { appendFileSync } from 'node:fs';
import { newThreadCommand, openUrlCommand } from '../../src/adapters/t3-app.js';

const record = ([file, args]) => appendFileSync(process.env.ROOST_TEST_T3, `${JSON.stringify([file, ...args])}\n`);

export async function openUrl(url) {
  record(openUrlCommand(url));
}

// A folder named `t3-fails` fails, as T3 does when it still does not answer after its retries.
export async function newThread(t3, folder) {
  record(newThreadCommand(t3, folder));
  if (folder.endsWith('/t3-fails')) throw new Error('t3 app failed');
}
