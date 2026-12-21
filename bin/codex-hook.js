#!/usr/bin/env node
// Codex hook (roost codex install-hooks puts it on each event in ~/.codex/hooks.json): keeps the thread's Roost session
// file current. It prints nothing, since Codex reads a hook's stdout as context or a decision, exits 0 whatever happens,
// and gives up after 2 seconds, so it never stops or slows Codex. ROOST_CODEX_HOOK_MS gives the tests, whose servers all
// run `ps` at once, more time.
const budget = Number(process.env.ROOST_CODEX_HOOK_MS) || 2000;
setTimeout(() => process.exit(0), budget).unref();
try {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  const { runHook } = await import('../src/codex.js');
  await runHook(text, { psTimeout: budget });
} catch {
  // Never fail the event.
}
process.exit(0);
