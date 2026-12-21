// Claude Desktop as a test sets it: every link Roost opens is a line in the file named by ROOST_TEST_DESKTOP.
import { appendFileSync } from 'node:fs';

export async function openUrl(url) {
  appendFileSync(process.env.ROOST_TEST_DESKTOP, `${url}\n`);
}
