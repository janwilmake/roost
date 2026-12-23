// The plan usage of each Claude login, for `roost accounts`: how much of the five-hour session and of the week is used.
// Claude Code's own `/usage` asks Anthropic, takes no model turn, and keeps the answer in the login's .claude.json as
// `cachedUsageUtilization`. Roost runs that, then reads the answer, so it never holds a token. The field is Claude Code's
// own and may change: whatever Roost cannot read shows as unknown. The numbers never leave the Mac: only the
// command shows them, and the server only uses them to tell whether a login is at its limit (limit-move.js).
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { readClaudeJson } from './accounts.js';

const CLAUDE_ON = fileURLToPath(new URL('../bin/claude-on.sh', import.meta.url));
// No settings, so no hook of the user runs; no MCP server starts, and no session is saved.
const ARGS = ['-p', '/usage', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', ''];
const FRESH_MS = 60_000;
const TIMEOUT_MS = 15_000;
// What would answer for another login than the profile's own, or tie this to the session it was started from.
const OTHER_LOGIN = /^(?:ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE$|CLAUDE_CONFIG_DIR$|CLAUDE_SECURESTORAGE_CONFIG_DIR$)/;

/** { at, session, week } as Claude Code last saved it, each limit { percent, resetsAt } or null; null when there is none. */
export async function savedUsage(profile, home) {
  const saved = (await readClaudeJson(profile, home))?.cachedUsageUtilization;
  if (!Number.isFinite(saved?.fetchedAtMs)) return null;
  const limit = (value) => {
    const percent = value?.utilization;
    if (!Number.isFinite(percent)) return null;
    const resetsAt = Date.parse(value.resets_at ?? '');
    // 99.6% is not at the limit yet, so it does not show as 100%.
    return { percent: percent < 100 ? Math.min(99, Math.round(percent)) : Math.round(percent), resetsAt: Number.isNaN(resetsAt) ? null : resetsAt };
  };
  return { at: saved.fetchedAtMs, session: limit(saved.utilization?.five_hour), week: limit(saved.utilization?.seven_day) };
}

/** Starts Claude Code on the login of the profile, apart from the session Roost's command may run in. */
export function startClaude({ dir }, args, options) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !OTHER_LOGIN.test(name)));
  return spawn(dir ? '/bin/bash' : 'claude', dir ? [CLAUDE_ON, dir, ...args] : args, { env, cwd: homedir(), ...options });
}

/** Lets Claude Code ask for the usage of the profile. Never throws: the answer, or none, is in its .claude.json. */
function askClaude(profile) {
  return new Promise((resolve) => {
    const child = startClaude(profile, ARGS, { stdio: 'ignore', timeout: TIMEOUT_MS });
    child.on('error', resolve);
    child.on('close', resolve);
  });
}

// The last question for each login: callers share a running one, and one that failed is not asked again within FRESH_MS.
const asked = new Map();

/** The usage of a profile, asked again when the saved one is over a minute old. When that fails, the saved one. */
export async function usageOf(profile, home) {
  const saved = await savedUsage(profile, home);
  if (saved && Date.now() - saved.at < FRESH_MS) return saved;
  const last = asked.get(profile.name);
  if (!last || Date.now() - last.at >= FRESH_MS) asked.set(profile.name, { at: Date.now(), answer: askClaude(profile) });
  await asked.get(profile.name).answer;
  return savedUsage(profile, home);
}

/** "88% until Fri 17:00", with its age when it is not from now; "-" when unknown or when the limit has reset since. */
export function usageText(limit, at, now = Date.now()) {
  if (!limit || (limit.resetsAt && limit.resetsAt <= now)) return '-';
  let text = `${limit.percent}%`;
  if (limit.resetsAt) {
    const reset = new Date(limit.resetsAt);
    const day = reset.toDateString() === new Date(now).toDateString() ? '' : `${reset.toLocaleDateString('en-GB', { weekday: 'short' })} `;
    text += ` until ${day}${reset.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
  }
  const minutes = Math.round((now - at) / 60_000);
  if (minutes < 2) return text;
  const age = minutes < 60 ? `${minutes}m` : minutes < 48 * 60 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;
  return `${text} (${age} ago)`;
}
