#!/usr/bin/env node
// Codex hook (roost codex install-hooks puts it on each event in ~/.codex/hooks.json): keeps the thread's Roost session
// file current. It prints nothing, and never fails the event.
import { runHook } from '../src/codex.js';

let text = '';
for await (const chunk of process.stdin) text += chunk;
await runHook(text).catch(() => {});
