// A Codex process as a test runs it: node started under the name `codex` with --import of this file. Each line on stdin
// is a hook event, which it hands to Roost's hook the way Codex does (JSON on stdin, the hook a child of this process),
// and then it answers "done".
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';

const hook = new URL('../../bin/codex-hook.js', import.meta.url).pathname;
for await (const line of createInterface({ input: process.stdin })) {
  spawnSync(process.execPath, [hook], { input: line, stdio: ['pipe', 'ignore', 'inherit'] });
  process.stdout.write('done\n');
}
