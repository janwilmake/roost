// T3 Code through its t3code:// links and its `t3` command. A test swaps this module for a fake.
import { execFile } from 'node:child_process';

const BUNDLE_ID = 'com.t3tools.t3code';
// A `t3 app` that hangs is stopped after this long, so a start never waits forever.
const T3_TIMEOUT_MS = 15_000;
const exec = (file, args) => new Promise((resolve, reject) => execFile(file, args, { timeout: T3_TIMEOUT_MS }, (error) => (error ? reject(error) : resolve())));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The command that opens a t3code:// link: it brings T3 Code forward, and starts it when it does not run. */
export const openUrlCommand = (url) => ['/usr/bin/open', [url]];

/** The command that opens a new thread in the folder's project. T3 adds the project when it has none for the folder. */
export const newThreadCommand = (t3, folder) => [t3, ['app', folder]];

export function openUrl(url) {
  return exec(...openUrlCommand(url));
}

/**
 * A new thread in the folder. `t3 app` reaches only a running T3 Code, so one that does not run starts first, and
 * `t3 app` is tried again every 2 seconds, 10 times. `run` and `pause` are for a test.
 */
export async function newThread(t3, folder, { run = exec, pause = wait } = {}) {
  try {
    return await run(...newThreadCommand(t3, folder));
  } catch {
    await run('/usr/bin/open', ['-b', BUNDLE_ID]);
  }
  for (let tries = 1; ; tries += 1) {
    await pause(2000);
    try {
      return await run(...newThreadCommand(t3, folder));
    } catch (error) {
      if (tries === 10) throw error;
    }
  }
}
