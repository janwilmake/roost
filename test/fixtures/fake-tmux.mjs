#!/usr/bin/env node
// tmux as a test runs it: each call is a JSON line in $ROOST_TEST_TMUX/calls, and a list prints $ROOST_TEST_TMUX/list.
// A call on a socket named `gone` fails, as tmux does when no server answers there; one on `hung` never answers; one on
// `old` is a tmux before 3.2, without copy-mode -q.
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.env.ROOST_TEST_TMUX;
const args = process.argv.slice(2);
appendFileSync(join(dir, 'calls'), `${JSON.stringify(args)}\n`);
if (args[0] === '-S' && args[1].endsWith('/gone')) {
  process.stderr.write(`no server running on ${args[1]}\n`);
  process.exit(1);
}
if (args[1]?.endsWith('/old') && args[2] === 'copy-mode' && args.includes('-q')) {
  process.stderr.write('unknown flag -q\n');
  process.exit(1);
}
if (args[0] === '-S' && args[1].endsWith('/hung')) setInterval(() => {}, 1000);
else if (args.includes('list-panes')) process.stdout.write(readFileSync(join(dir, 'list'), 'utf8'));
