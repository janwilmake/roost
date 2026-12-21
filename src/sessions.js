import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// The directory also holds <pid>.<hash>.key secrets, which this tool must never open.
const SESSION_FILE = /^\d+\.json$/;
const CLOCK_MARGIN_MS = 5000;

const AVATARS = ['🐱', '🦊', '🐙', '🦉', '🐢', '🦔', '🐝', '🦜', '🐳', '🦦', '🐸', '🦥', '🐼', '🦩', '🐌', '🦀'];

/** The session files in `dir`: Claude's <pid>.json, or the files whose names match `names`, such as Codex's <uuid>.json. */
export async function readSessionFiles(dir, names = SESSION_FILE) {
  const found = (await readdir(dir)).filter((name) => names.test(name));
  const files = await Promise.all(
    found.map(async (name) => {
      try {
        return JSON.parse(await readFile(join(dir, name), 'utf8'));
      } catch {
        return null; // Claude Code rewrites these files while we read them.
      }
    }),
  );
  return files.filter(isShownSession);
}

/** A session that someone works in. A headless `claude -p` run (entrypoint `sdk-cli`) has no window to open, so the strip skips it. */
export function isShownSession(file) {
  return Boolean(file) && Number.isInteger(file.pid) && typeof file.sessionId === 'string' && file.entrypoint !== 'sdk-cli';
}

export function deriveStatus({ rawStatus, statusUpdatedAt = 0, snoozeUntil, snoozedByRule = false, wip = false, lastSeenAt = 0, now }) {
  if ((snoozeUntil && snoozeUntil > now) || snoozedByRule) return 'snoozed';
  if (rawStatus === 'busy') return 'working';
  if (rawStatus === 'shell') return 'shell';
  if (rawStatus === 'idle' && wip) return 'wip';
  if (rawStatus === 'idle') return statusUpdatedAt > lastSeenAt ? 'needs-me' : 'quiet';
  return 'needs-me'; // `waiting`, and any status a future Claude Code adds: never hide those.
}

/** A wip mark older than this stops hiding the session, in case the work it waits on died silently. */
export const WIP_MAX_MS = 6 * 3600_000;
const WIP_CLEARED = { wip: null, wipAt: null, wipBase: null, wipEndAt: null };

/** The wip fields to save when a session gets a wip mark, given its session file at that moment. */
export function wipStart(text, { status, statusUpdatedAt }, now) {
  // Set from inside a turn: the mark holds through the end of that turn. Set while idle: it holds from now.
  return { wip: text, wipAt: now, wipBase: statusUpdatedAt ?? null, wipEndAt: status === 'idle' ? (statusUpdatedAt ?? null) : null };
}

/**
 * What a poll does to a wip mark: null to keep it, or the fields to save.
 * The mark ends when the session starts a new turn after the one that set it: the work it waited on came back,
 * or the user typed. A turn that still waits sets it again.
 */
export function wipChange(saved, { status, statusUpdatedAt }, now) {
  if (saved.wip == null) return null;
  if (!(now - saved.wipAt <= WIP_MAX_MS)) return WIP_CLEARED;
  if (statusUpdatedAt === saved.wipBase) return null;
  if (saved.wipEndAt == null) return status === 'idle' ? { wipEndAt: statusUpdatedAt } : null;
  return statusUpdatedAt === saved.wipEndAt ? null : WIP_CLEARED;
}

export function parseProcesses(psOutput) {
  const line = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3} \w{3}\s+\d+ \d\d:\d\d:\d\d \d{4})\s+(.*)$/;
  const processes = new Map();
  for (const row of psOutput.split('\n')) {
    const match = line.exec(row);
    if (!match) continue;
    const [, pid, ppid, tty, started, command] = match;
    processes.set(Number(pid), { pid: Number(pid), ppid: Number(ppid), tty, startedMs: new Date(squeeze(started)).getTime(), command });
  }
  return processes;
}

export function isSameProcess(file, processes) {
  const process = processes.get(file.pid);
  if (!process) return false;
  // A stale file can name a pid that the system has given to a process started after it.
  return !file.startedAt || process.startedMs <= file.startedAt + CLOCK_MARGIN_MS;
}

export function defaultAvatar(sessionId) {
  let hash = 0;
  for (const char of sessionId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return AVATARS[hash % AVATARS.length];
}

/**
 * Reads Claude's prompt history. `locations` are folders, most sessions first. `recent` are sessions,
 * most recently used first. The `cca` agent slots are left out of both.
 */
export function summarizeHistory(historyText) {
  const sessions = new Map();
  for (const line of historyText.split('\n')) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry?.project !== 'string' || typeof entry.sessionId !== 'string') continue;
    if (entry.project.includes('/.claude/agents/')) continue;
    const at = Number.isFinite(entry.timestamp) ? entry.timestamp : 0;
    const known = sessions.get(entry.sessionId);
    if (known) known.lastAt = Math.max(known.lastAt, at);
    else sessions.set(entry.sessionId, { id: entry.sessionId, cwd: entry.project, firstPrompt: String(entry.display ?? ''), lastAt: at });
  }
  const perFolder = new Map();
  for (const { cwd } of sessions.values()) perFolder.set(cwd, (perFolder.get(cwd) ?? 0) + 1);
  return {
    locations: [...perFolder].sort((a, b) => b[1] - a[1]).map(([cwd]) => cwd),
    recent: [...sessions.values()].sort((a, b) => b.lastAt - a.lastAt),
  };
}

/**
 * The sections of a session's notes, in order. Roost counts the items of three: `you` is the badge, `team` the blue
 * dot and `progress` the gray wip badge. The skill (skills/roost/SKILL.md) and the connector's instructions
 * (site/src/mcp.js) name the same sections; test/note-format.test.js keeps them in step.
 */
export const NOTE_SECTIONS = { about: 'About', you: 'Waiting for you', others: 'Waiting for others', team: 'Waiting for team', progress: 'In progress' };
const YOU_LIST = new RegExp(`^\\s*${NOTE_SECTIONS.you}:`, 'i');
const TEAM_HEADER = new RegExp(`${NOTE_SECTIONS.team}:[ \\t]*(\\d+)`, 'gi');
const TEAM_LIST = new RegExp(`^\\s*${NOTE_SECTIONS.team}:\\s*$`, 'i');
const PROGRESS_HEADER = new RegExp(`(?:^|·[ \\t]*|—[ \\t]*)${NOTE_SECTIONS.progress}:[ \\t]*(\\d+)`, 'gm');
const PROGRESS_LIST = new RegExp(`^\\s*${NOTE_SECTIONS.progress}:\\s*$`, 'i');

/**
 * The number in the badge: the sum of the "Late: N" counts of the customer headers, or else of their
 * "Waiting for us: N" counts, or else the items in the "Waiting for you" list of the notes.
 */
export function waitingForUs(notes) {
  if (!notes) return 0;
  const late = [...notes.matchAll(/(?:^|[\s·—-])Late:\s*(\d+)/gm)];
  if (late.length) return late.reduce((sum, match) => sum + Number(match[1]), 0);
  const headers = [...notes.matchAll(/Waiting for us:\s*(\d+)/gi)];
  if (headers.length) return headers.reduce((sum, match) => sum + Number(match[1]), 0);
  let inList = false;
  let count = 0;
  for (const line of notes.split('\n')) {
    if (YOU_LIST.test(line)) inList = true;
    else if (/^\s*[-*•]\s+\S/.test(line)) count += inList ? 1 : 0;
    else if (line.trim()) inList = false;
  }
  return count;
}

/**
 * The number behind the blue dot: what a teammate was asked to do, so it waits neither on the user nor on the
 * customer. The sum of the "Waiting for team: N" counts of the customer headers, or else the items in the
 * "Waiting for team" list of the notes.
 */
export function waitingForTeam(notes) {
  if (!notes) return 0;
  const headers = [...notes.matchAll(TEAM_HEADER)];
  if (headers.length) return headers.reduce((sum, match) => sum + Number(match[1]), 0);
  let inList = false;
  let count = 0;
  for (const line of notes.split('\n')) {
    if (TEAM_LIST.test(line)) inList = true;
    else if (/^\s*[-*•]\s+\S/.test(line)) count += inList ? 1 : 0;
    else if (line.trim()) inList = false;
  }
  return count;
}

/**
 * What the user handed to the session itself: the sum of the "In progress: N" header fields, or else the items
 * in the "In progress:" list of the notes. With nothing waiting for the user, the tile shows the gray wip badge
 * for as long as the notes say so; no turn boundary clears it.
 */
export function inProgress(notes) {
  if (!notes) return 0;
  const headers = [...notes.matchAll(PROGRESS_HEADER)];
  if (headers.length) return headers.reduce((sum, match) => sum + Number(match[1]), 0);
  let inList = false;
  let count = 0;
  for (const line of notes.split('\n')) {
    if (PROGRESS_LIST.test(line)) inList = true;
    else if (/^\s*[-*•]\s+\S/.test(line)) count += inList ? 1 : 0;
    else if (line.trim()) inList = false;
  }
  return count;
}

/** Finds the last title that Claude Code wrote into a transcript. */
export function lastAiTitle(transcriptText) {
  let title = null;
  for (const match of transcriptText.matchAll(/"type":"ai-title","aiTitle":("(?:[^"\\]|\\.)*")/g)) {
    try {
      title = JSON.parse(match[1]);
    } catch {
      // A cut-off line at the edge of the part that was read.
    }
  }
  return title;
}

/** New sessions go at the end. Ended sessions keep their place, so a resumed one returns to it. */
export function mergeOrder(order, liveIds) {
  const known = new Set(order);
  return [...order, ...liveIds.filter((id) => !known.has(id))];
}

export function applyNewOrder(order, requested, liveIds) {
  const live = new Set(liveIds);
  const front = [...new Set(requested)].filter((id) => live.has(id));
  const placed = new Set(front);
  return [...front, ...order.filter((id) => !placed.has(id))];
}

function squeeze(text) {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Repeating snoozes, in the Mac's local time: `week` is Monday to Friday, `workday` is Monday to Friday
 * from 9:00 to 18:00, and `weekend` is Saturday and Sunday.
 */
export const SNOOZE_RULES = ['week', 'workday', 'weekend'];

export function ruleSnoozes(rules, date) {
  const day = date.getDay();
  const hour = date.getHours();
  const weekday = day >= 1 && day <= 5;
  return (rules ?? []).some((rule) =>
    (rule === 'week' && weekday) || (rule === 'workday' && weekday && hour >= 9 && hour < 18) || (rule === 'weekend' && !weekday));
}

/** When the repeating snooze that holds now ends, or null when the rules never end (every day). */
export function ruleSnoozeEnd(rules, date) {
  if (!ruleSnoozes(rules, date)) return null;
  // Every rule starts and ends on a full hour.
  const next = new Date(date);
  next.setMinutes(0, 0, 0);
  for (let hours = 1; hours <= 8 * 24; hours += 1) {
    next.setHours(next.getHours() + 1);
    if (!ruleSnoozes(rules, next)) return next.getTime();
  }
  return null;
}

/** The topic a new session in this folder joins: the one of the longest folder rule that holds the folder. */
export function topicForFolder(rules, cwd) {
  const rule = (rules ?? [])
    .filter((candidate) => cwd && (cwd === candidate.prefix || cwd.startsWith(`${candidate.prefix.replace(/\/$/, '')}/`)))
    .sort((a, b) => b.prefix.length - a.prefix.length)[0];
  return rule?.topic ?? null;
}

/** Moves a session that joins a topic to just after the topic's last session, so the topic keeps its place. */
export function moveIntoTopic(order, id, memberIds) {
  const members = new Set(memberIds);
  members.delete(id);
  const rest = order.filter((other) => other !== id);
  const last = rest.findLastIndex((other) => members.has(other));
  if (last === -1) return order;
  return [...rest.slice(0, last + 1), id, ...rest.slice(last + 1)];
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DEADLINE = /\b(?:due|back by|promised by|until)\s+(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\s+)?(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*(?:\s+(\d{1,2}):(\d{2}))?/gi;

/**
 * Every deadline the notes name: "(due Wed 18 Nov 11:37)", "back by …", "promised by …", "until …", in local time.
 * A date without a year falls in the year that puts it nearest to now.
 */
export function deadlines(notes, now) {
  if (!notes) return [];
  const out = [];
  for (const raw of notes.split('\n')) {
    const line = raw.replace(/^\s*[-*•]\s+/, '').trim();
    const matches = [...line.matchAll(DEADLINE)];
    for (const match of matches) {
      const [, day, month, hour, minute] = match;
      const allDay = hour === undefined;
      const year = new Date(now).getFullYear();
      const at = [year - 1, year, year + 1]
        .map((y) => new Date(y, MONTHS.indexOf(month.toLowerCase()), Number(day), allDay ? 23 : Number(hour), allDay ? 59 : Number(minute)).getTime())
        .reduce((best, t) => (Math.abs(t - now) < Math.abs(best - now) ? t : best));
      const open = line.lastIndexOf('(', match.index);
      const close = line.indexOf(')', match.index);
      const inParens = open !== -1 && close !== -1 && line.lastIndexOf(')', match.index) < open;
      let text;
      // A summary line such as "Careermate (5, next due …), Velmer (2, next due …)": each part is its own deadline.
      if (matches.length === 1 && line.slice(match.index - 5, match.index).toLowerCase() !== 'next ') {
        text = inParens ? `${line.slice(0, open)} ${line.slice(close + 1)}` : line.slice(0, match.index);
      } else {
        const end = inParens ? open : match.index;
        const start = Math.max(line.lastIndexOf(', ', end), line.lastIndexOf(': ', end));
        text = line.slice(start === -1 ? 0 : start + 2, end);
      }
      out.push({ at, allDay, text: text.replace(/\s+/g, ' ').replace(/ ([;,.])/g, '$1').replace(/^[\s,;:—-]+|[\s,;:—-]+$/g, '') || line });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

// The flags a restart carries over. `ps` joins the arguments with spaces, so a first prompt cannot be told apart
// from other words; every argument outside these lists is left out.
const KEPT_FLAGS = new Set(['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--chrome', '--no-chrome', '--verbose', '--ide', '--strict-mcp-config']);
const KEPT_VALUE_FLAGS = new Set(['--model', '--permission-mode', '--agent', '--fallback-model', '--settings', '--mcp-config', '--add-dir', '--plugin-dir', '--setting-sources']);

/** The flags to start a session with again, read from the `ps` command line of its claude process. */
export function restartArgs(command) {
  const words = command.trim().split(/\s+/);
  const start = words.findIndex((word) => /(?:^|\/)claude$/.test(word));
  const args = [];
  for (let i = start + 1; start >= 0 && i < words.length; i++) {
    const [flag] = words[i].split('=');
    if (KEPT_FLAGS.has(words[i])) args.push(words[i]);
    else if (KEPT_VALUE_FLAGS.has(flag) && words[i].includes('=')) args.push(words[i]);
    else if (KEPT_VALUE_FLAGS.has(flag) && i + 1 < words.length && !words[i + 1].startsWith('-')) args.push(words[i], words[++i]);
  }
  return args;
}

/** The light-mode version of a session's dark color: the same hue, pale enough for black text. A gray stays gray. */
export function lightColor(hex) {
  const [r, g, b] = [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16));
  const max = Math.max(r, g, b);
  const range = max - Math.min(r, g, b);
  if (range === 0) return '#eeeeee';
  const hue = max === r ? ((60 * (g - b)) / range + 360) % 360 : max === g ? (60 * (b - r)) / range + 120 : (60 * (r - g)) / range + 240;
  const [low, high] = [190, 245];
  const rising = low + ((high - low) * (hue % 60)) / 60;
  const falling = high + low - rising;
  const channels = [[high, rising, low], [falling, high, low], [low, high, rising], [low, falling, high], [rising, low, high], [high, low, falling]][Math.floor(hue / 60)];
  return `#${channels.map((value) => Math.round(value).toString(16).padStart(2, '0')).join('')}`;
}

/** How long Roost keeps a browser session it no longer lists, and a Remote Control id whose session it no longer sees. */
export const FORGET_AFTER_MS = 30 * 24 * 3600_000;

/**
 * What to forget: the saved sessions without a session file (they have `listedAt`) that no adapter listed for 30 days,
 * and the Remote Control ids whose local session Roost has not seen for 30 days.
 */
export function forgotten({ sessions = {}, bridges = {} }, liveIds, now) {
  const old = (at) => !(now - at < FORGET_AFTER_MS);
  return {
    sessions: Object.entries(sessions).filter(([id, saved]) => saved.listedAt && old(saved.listedAt) && !liveIds.has(id)).map(([id]) => id),
    bridges: Object.entries(bridges).filter(([, bridge]) => old(bridge.seenAt)).map(([id]) => id),
  };
}
