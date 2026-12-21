// Claude Desktop through its claude:// links. A test swaps this module for a fake.
import { execFile } from 'node:child_process';

/** Opens a claude:// link, which brings Claude Desktop forward. */
export function openUrl(url) {
  return new Promise((resolve, reject) => execFile('/usr/bin/open', [url], (error) => (error ? reject(error) : resolve())));
}
