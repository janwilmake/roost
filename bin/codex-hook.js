#!/usr/bin/env node
// Codex hook (roost codex install-hooks puts it on each event in ~/.codex/hooks.json): keeps the thread's Roost session
// file current. It prints nothing, since Codex reads a hook's stdout as context or a decision, exits 0 whatever happens,
// and gives up after 2 seconds, so it never stops or slows Codex.
setTimeout(() => process.exit(0), 2000).unref();
try {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  const { runHook } = await import('../src/codex.js');
  await runHook(text);
} catch {
  // Never fail the event.
}
process.exit(0);
