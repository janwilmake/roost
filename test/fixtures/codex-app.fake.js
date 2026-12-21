// Codex as a test sets it: every start and link is a line in the file named by ROOST_TEST_CODEX.
import { appendFileSync } from 'node:fs';
import { startCommand } from '../../src/adapters/codex-app.js';

export async function startCodex(cwd, headless, promptFile = null) {
  appendFileSync(process.env.ROOST_TEST_CODEX, `${startCommand(cwd, promptFile)}\n`);
  return null;
}

export async function openUrl(url) {
  appendFileSync(process.env.ROOST_TEST_CODEX, `${url}\n`);
}
