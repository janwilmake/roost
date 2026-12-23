// Which browsers the Claude in Chrome extension has connected for a login, for `roost accounts`. The extension works for
// one login at a time, so each login needs a browser profile of its own. Claude Code's own Chrome server answers it,
// without a model turn; Roost never reads the extension's storage, which holds its login. The flag is Claude Code's own
// and may change: without an answer it is unknown. Only the command uses this, never the server.
import { startClaude } from './usage.js';

const TIMEOUT_MS = 10_000;

/** The browsers connected on the login, each { os, local }, or null when Claude Code did not say. */
export function browsersOf(profile) {
  return new Promise((resolve) => {
    const child = startClaude(profile, ['--claude-in-chrome-mcp'], { stdio: ['pipe', 'pipe', 'ignore'], timeout: TIMEOUT_MS });
    const done = (browsers) => {
      resolve(browsers);
      child.kill();
    };
    const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    let text = '';
    child.on('error', () => done(null));
    child.on('close', () => done(null));
    // It can end before it reads.
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      const lines = (text + chunk).split('\n');
      text = lines.pop();
      for (const line of lines) {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 1) {
          send({ method: 'notifications/initialized' });
          send({ id: 2, method: 'tools/call', params: { name: 'list_connected_browsers', arguments: {} } });
        } else if (message.id === 2) done(readBrowsers(message.result));
      }
    });
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'roost', version: '1' } } });
  });
}

/** The first text of the answer is the list as JSON; when none is connected it is a sentence that says so. */
export function readBrowsers(result) {
  const text = result?.content?.[0]?.text;
  if (typeof text !== 'string') return null;
  try {
    const list = JSON.parse(text);
    if (Array.isArray(list)) return list.map(({ osPlatform, isLocal }) => ({ os: typeof osPlatform === 'string' && /^[\w .-]{1,20}$/.test(osPlatform) ? osPlatform : 'other', local: isLocal === true }));
  } catch {}
  return /no browsers? (?:(?:is|are) )?connected|not connected/i.test(text) ? [] : null;
}

/** "yes" with a browser on this Mac, and the others by their system: "yes, and Linux", "only Linux"; "no" without one. */
export function browsersText(browsers) {
  if (!browsers) return '?';
  const others = [...new Set(browsers.filter(({ local }) => !local).map(({ os }) => os))].join(', ');
  if (browsers.some(({ local }) => local)) return others ? `yes, and ${others}` : 'yes';
  return others ? `only ${others}` : 'no';
}
