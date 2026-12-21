// The clipboard as a test sets it: what Roost copies goes to the file named by ROOST_TEST_CLIPBOARD; without one, the
// copy fails, as on a server.
import { writeFileSync } from 'node:fs';

export async function copy(text) {
  if (!process.env.ROOST_TEST_CLIPBOARD) throw new Error('no clipboard');
  writeFileSync(process.env.ROOST_TEST_CLIPBOARD, text);
}
