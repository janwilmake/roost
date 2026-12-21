// tmux, for the Terminal adapter: a Claude session in a tmux pane. The pane comes from the process tree and one question
// to the tmux server; a click selects the pane's window and the pane, moves a tmux client there, and brings that client's
// window forward, or opens a Terminal window that attaches to the tmux session.
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { quote, run } from './shell.js';

// Anchored to the executable: a shell can mention `tmux` in its own arguments.
const TMUX = /^(?:\S*\/)?tmux(?:\s|$)/;
// The outermost app: a terminal in an editor runs under a helper app inside it, such as VS Code's `Code Helper.app`.
const APP = /^(\/.+?\.app)\/Contents\//;
// iTerm2 runs its shells under iTermServer, which lives outside the app, in ~/Library/Application Support/iTerm2.
const ITERM_SERVER = /\/iTerm2\/iTermServer-/;

/** The Mac app that runs a process: its bundle path, or iTerm2's bundle id; null for none, as over ssh. */
export function appOf(pid, processes) {
  for (const { command } of ancestors(pid, processes)) {
    if (ITERM_SERVER.test(command)) return 'com.googlecode.iterm2';
    const app = APP.exec(command)?.[1];
    if (app) return app;
  }
  return null;
}
// Ids only: a session name can hold any character, an id is `$1`, `@2` or `%3`.
// A poll waits this long for a tmux server, so one that hangs never stalls the strip; a click waits longer.
const LIST_TIMEOUT_MS = 1000;
const LIST = ['list-panes', '-a', '-F', 'pane #{pid} #{pane_pid} #{pane_id} #{window_id} #{session_id} #{window_active} #{pane_active}', ';', 'list-clients', '-F', 'client #{client_pid} #{client_tty} #{session_id}'];

/** The tmux command: on PATH, or in Homebrew's or MacPorts' folder, which a Mac app's PATH lacks. Null without tmux or with ROOST_TMUX=0. */
export function findTmux(env = process.env) {
  if (env.ROOST_TMUX === '0') return null;
  for (const dir of [...(env.PATH ?? '').split(delimiter), '/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin']) {
    if (!dir) continue;
    try {
      accessSync(join(dir, 'tmux'), constants.X_OK);
      return join(dir, 'tmux');
    } catch {
      // Not in this folder.
    }
  }
  return null;
}

/** The process and its ancestors, nearest first. */
function ancestors(pid, processes) {
  const chain = [];
  for (let current = processes.get(pid); current && !chain.includes(current); current = processes.get(current.ppid)) chain.push(current);
  return chain;
}

/** The tmux server that a process runs under, or null. */
export function tmuxServer(pid, processes) {
  return ancestors(pid, processes).find((process) => TMUX.test(process.command)) ?? null;
}

/** The socket of a tmux server, from its command line: `-S path`, else `-L name` (or `default`) in tmux's own folder. */
export function socketOf(command, { uid = process.getuid?.() ?? 0, tmpdir = process.env.TMUX_TMPDIR || '/tmp' } = {}) {
  const words = command.trim().split(/\s+/).slice(1);
  let name = 'default';
  for (let i = 0; i < words.length && words[i].startsWith('-'); i += 1) {
    // Flags with a value: -c, -f, -L, -S and -T, also glued to their value or after other flags (-2uL name).
    const flag = /^-[2CDdhlNqUuVv]*([cfLST])(.*)$/.exec(words[i]);
    if (!flag) continue;
    const value = flag[2] || words[++i];
    if (flag[1] === 'S') return value;
    if (flag[1] === 'L') name = value;
  }
  return join(tmpdir, `tmux-${uid}`, name);
}

/** What LIST prints: the panes of one server, and its clients. */
export function parseList(stdout) {
  const panes = [];
  const clients = [];
  for (const line of stdout.split('\n')) {
    const [kind, ...fields] = line.trim().split(' ');
    if (kind === 'pane' && fields.length === 7) {
      const [serverPid, panePid, paneId, windowId, sessionId, windowActive, paneActive] = fields;
      panes.push({ serverPid: Number(serverPid), panePid: Number(panePid), paneId, windowId, sessionId, shown: windowActive === '1' && paneActive === '1' });
    } else if (kind === 'client' && fields.length === 3) {
      clients.push({ pid: Number(fields[0]), tty: fields[1].replace('/dev/', ''), sessionId: fields[2] });
    }
  }
  return { panes, clients };
}

/**
 * The pane with the client that shows it best: one in a Terminal tab, on the pane's session first, else one in another
 * Mac app such as iTerm2 or Ghostty. The client is null when none can be brought forward, as one over ssh.
 */
export function placePane({ clients, ...pane }, tabs) {
  const ranked = [...clients].sort((a, b) => (b.sessionId === pane.sessionId) - (a.sessionId === pane.sessionId));
  for (const client of ranked) {
    const tab = tabs.find((candidate) => candidate.tty === client.tty);
    if (tab) return { ...pane, client, tab };
  }
  return { ...pane, client: ranked.find((client) => client.app) ?? null, tab: null };
}

// tmux reads an argument that ends in `;` as the end of a command, and `\;` as a plain `;`.
const literal = (text) => (text.endsWith(';') ? `${text.slice(0, -1)}\\;` : text);

/** tmux for the Terminal adapter, or null without tmux. `bin` is the tmux command; a test passes a fake and its own `exec`. */
export function createTmux(bin = findTmux(), exec = run) {
  if (!bin) return null;
  const tmux = (socket, args, timeout = 5000) => exec(bin, ['-S', socket, ...args], { timeout });

  return {
    /**
     * Where each of `pids` runs in tmux, by pid: its server's socket, its pane, window and session, whether the pane is the
     * one its session shows, and every client of that server, with the app it runs in. One question per server; a pid not
     * in a pane, or a server that does not answer, is left out. A pane counts only when the server that answers on the
     * socket is the very process above the pid.
     */
    async panes(pids, processes) {
      const servers = new Map();
      for (const pid of pids) {
        const server = tmuxServer(pid, processes);
        if (server) servers.set(server.pid, [...(servers.get(server.pid) ?? []), pid]);
      }
      const found = new Map();
      await Promise.all(
        [...servers].map(async ([serverPid, inside]) => {
          const socket = socketOf(processes.get(serverPid).command);
          const { stdout } = await tmux(socket, LIST, LIST_TIMEOUT_MS).catch(() => ({ stdout: '' }));
          const { panes, clients } = parseList(stdout);
          const withApp = clients.map((client) => ({ ...client, app: appOf(client.pid, processes) }));
          for (const pid of inside) {
            const chain = new Set(ancestors(pid, processes).map((process) => process.pid));
            const pane = panes.find((candidate) => candidate.serverPid === serverPid && chain.has(candidate.panePid));
            if (pane) found.set(pid, { socket, paneId: pane.paneId, windowId: pane.windowId, sessionId: pane.sessionId, shown: pane.shown, clients: withApp });
          }
        }),
      );
      return found;
    },

    /**
     * Shows a pane that `placePane` placed: selects its window and the pane, moves the client to its session when it shows
     * another one, and brings the client's Terminal tab forward, or the app that runs the client. Without a client, a new
     * Terminal window attaches to the session. Returns the window's bounds where Terminal gives them.
     */
    async open({ socket, paneId, windowId, sessionId, client, tab }, app) {
      await tmux(socket, ['select-window', '-t', windowId, ';', 'select-pane', '-t', paneId]);
      if (!client) return app.runCommand(['exec', ...[bin, '-S', socket, 'attach-session', '-t', sessionId].map(quote)].join(' '));
      if (client.sessionId !== sessionId) await tmux(socket, ['switch-client', '-c', `/dev/${client.tty}`, '-t', paneId]);
      if (tab) return app.focusTab(tab);
      await app.activate(client.app);
      return null;
    },

    /**
     * Types a line into the pane, and sends it. A pane in copy mode would take the keys as copy-mode commands, so its
     * modes end first: `copy-mode -q` is tmux 3.2 and later, and an older tmux types the line as before.
     */
    async sendText({ socket, paneId }, text) {
      await tmux(socket, ['copy-mode', '-q', '-t', paneId]).catch(() => {});
      await tmux(socket, ['send-keys', '-t', paneId, '-l', '--', literal(text.replace(/\s*\n\s*/g, ' ')), ';', 'send-keys', '-t', paneId, 'Enter']);
    },
  };
}
