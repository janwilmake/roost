// The Mac's clipboard, for a brief that an app cannot take as its first prompt. A test swaps this module for a fake.
import { execFile } from 'node:child_process';

/** Puts the text on the clipboard. Rejects where there is no pbcopy, such as on a server. */
export function copy(text) {
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/pbcopy', [], { timeout: 5000 }, (error) => (error ? reject(error) : resolve()));
    // A pbcopy that is not there fails in the callback; its input must not throw too.
    child.stdin.on('error', () => {});
    child.stdin.end(text);
  });
}
