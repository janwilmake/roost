# Using Roost on a Mac

Roost is a strip of app-style tiles that stays on top in the top-left corner of each screen. It has no other window. To pin the Dock icon, right-click it and choose Options, Keep in Dock.

| Action                    | Result                                                                        |
| ------------------------- | ----------------------------------------------------------------------------- |
| Hover a tile              | It grows like the Dock. A label shows the title, status, folder and times.    |
| Click a session           | Its Terminal window comes forward and flashes an orange border.               |
| Click a background session | A Terminal window opens that runs `claude attach <job>`. Later clicks bring it forward. |
| Drag a tile               | It moves to a new place in the priority order. New sessions start at the end. |
| Right-click a session     | Quit, Snooze, Snooze For, then Open, Rename, Mark as Seen, Work in Progress, Wake, Deadline, Move to Topic. Quit ends the session and removes its tile. For a session in another tool's `screen`, such as a `cca` agent, Quit ends that screen too. Snooze lasts until you open the session again. |
| Click a topic             | It expands or collapses.                                                      |
| Right-click a topic       | Expand or Collapse, Rename, Delete Topic. Deleting keeps the sessions.        |
| Click the rooster         | Fold every tile into the rooster, or bring them back.                         |
| Right-click the rooster   | Wide Mode, Restart All Sessions…, Connect to Claude Code…, Circles, Quit Roost. Quit Roost stops its server too; the sessions keep running. |
| Drag the rooster          | The strip moves on every screen.                                              |
| Click the + tile          | Start a session in a frequent folder or a new one, resume a recent one, or wake a snoozed one. |
| Right-click the rooster, Circles | Sign in, make a circle, copy its invite link, join one, set who can take over, share the new sessions of a folder. |
| Click a teammate's tile   | Watch: its conversation, live, in the browser.                                |
| Right-click a teammate's tile | Watch, Take Over, Suggest a Prompt…, Hide.                                |

**Circles** share sessions with your team. Right-click a session, Shared With, to pick its circles; a topic has the same menu. A teammate's tile carries their initials in the bottom-right corner. It turns red only when something waits on you: a line under `Waiting for <your name>` in its notes, or a session handed to you. What waits on its owner shows as a grey count. Take Over moves a session to your Mac: Roost stops it on the owner's computer, restores its commits and uncommitted changes in a worktree of your own clone, and resumes it. Hand To does the reverse, for example to a server that runs `roost-host`. A teammate's suggestion shows on your tile; right-click it to send it into the session or dismiss it. Everything is end-to-end encrypted with the circle's key. See [docs/multiplayer.md](docs/multiplayer.md).

Each strip fills the height of its screen: its tiles share that height, counted as at least eight tiles, so a bigger screen gets bigger tiles. When the tiles would get smaller than 22 points, the strip shows what fits, the way the Dock does. The tile under the cursor still grows.

A terracotta border marks the session in Terminal's front tab; it turns faint while another app is in front. A red dot means the session needs you, and a small orange spinner means it is working. A blue dot means nothing waits on you, but a teammate owes the next step: the `Waiting for team` count of the notes. Red always wins over blue. A gray `wip` badge means work is in progress while Claude is not thinking: it waits on a background shell, a monitor, a loop or another session. A wip session shows no red dot or count, so you don't open it for nothing. A red badge with a number counts what waits for you: the `Late` count of a customer header, or else its `Waiting for us` count, or else the items under `Waiting for you`. A topic adds up the badges of its sessions. A snoozed session stays in its place, greyed out; under the cursor it shows its colors and badges. Once it is idle, Roost closes its Claude process and its Terminal window to free memory, and resumes it when the snooze ends or when you click it. A session that you end yourself, by closing its window or quitting Claude, keeps its tile too, snoozed until you open it again. So does a session that ends while Roost is not running, for example in a restart of the computer. The Snoozed menu under + also lists it, with Wake and Open. A topic's right-click menu snoozes or wakes all of its sessions at once. Snooze lasts until you open the session again. Snooze For offers one-time snoozes (1 hour, 3 hours, tomorrow, 2 to 4 days, 1 or 2 weeks, 1 month, until the weekend) and repeating ones that you switch on or off: during the week (Mon–Fri), during work hours (Mon–Fri 9–18) and during the weekend. Wake ends a one-time snooze and skips the repeating snooze that holds now. A topic shows the dot or spinner of its most urgent session. A stripe marks the end of an expanded topic.

Roost reads every deadline in the notes: `(due Wed 18 Nov 17:00)`, `(due 20 Nov)`, `back by …` and `promised by …`. A **This week** folder on top of the strip holds a copy of every session with something due before next Monday, soonest first; its tooltip lists those deadlines. It starts shut; a click opens it. To give a session a deadline yourself, right-click its tile and pick Deadline: today, tomorrow, Friday, Monday or next Friday at 18:00, or Pick a Date…; Clear Deadline removes it. A tool can also send a session's deadlines as data, next to its notes: `{"deadlines": [{"at": "2026-11-20T17:00:00+01:00", "text": "…"}]}` to `POST /api/sessions/<id>`. Those then replace what Roost reads from that session's notes; `null` goes back to the notes. customer-watch sends every open item of its ledgers this way, so This week holds them all while the note stays under 300 words. The prompt hook lists each note item that names a date but no deadline, so the session can add `(due …)`.

Roost sets each session's Terminal tab title to its Roost title, after its emoji when the tile shows one. Each session also has a color, which its tile and its Terminal tab share, so you match a window to its tile at a glance. The color is a dark one; in light mode Roost shows the same hue pale, with black text. A session sets its own color through the roost skill, the way it sets its title.

The + tile opens a new Terminal window that runs `claude` in the folder. To start those sessions with flags, set them: `defaults write app.roost.sidebar claudeArgs -string " --dangerously-skip-permissions"`, and restart Roost. The most used folders come from `~/.claude/history.jsonl`, counted in sessions, without the `cca` agent slots. A folder that Claude has not seen before first asks if you trust it.

**Wide Mode** shows the strip as a grid of three tiles per row, without the zoom. Each topic is its name in a row of its own, above its sessions, so every topic can stay open; click the name to fold it shut or open it. The plus tile sits beside the rooster, and the tiles grow until the grid fills the height of the screen.

**Restart All Sessions…** quits Terminal and opens every Claude session in it again, each in its own window with `claude --resume`. Use it for a Terminal setting that works only after a fresh start. The sessions keep their place, title, picture and notes, because Roost keeps those by session id. A session in a detached `screen`, such as a `cca` agent, keeps running and is not touched. When a session is working, Roost asks: restart when the working sessions are done, or now, which stops their turn. A restart carries `--dangerously-skip-permissions`, `--chrome`, `--model` and similar flags over; the first prompt of a session is not sent again. Background shells, monitors, session crons and `/loop` wakeups end with their session. So a session that had a background shell, a wip mark, or a count in its notes (`In progress`, `Waiting for you`, `Waiting for team`) opens with one prompt: start again what ran before, or end the turn. The other sessions open idle. The sessions open one every 3 seconds, and a session with the prompt waits until fewer than 4 sessions work, so the restart does not fill the memory. Before anything stops, Roost asks once and lists what closes: the sessions, and every other tab that still runs something, such as `npm run dev`. After your yes, Roost stops what runs in those tabs itself and closes every idle window, so Terminal quits without a dialog of its own. A Terminal that still does not quit after 30 seconds is ended. At the end Roost checks that every session came back, and opens a missing one once more. The same from a shell: `roost restart-all` shows the list and asks; `--yes` skips the question, `--wait` restarts once the working sessions are done, and `--now` restarts them anyway. The log is `~/.roost/restart.log`.

A session joins a topic when you drop it directly under the topic tile, or between two of its sessions. Use Rename with an empty title to return to the automatic title. For a `cca` agent with no viewer window, Roost opens one with `screen -r`.

## Statuses

| Status   | Meaning                                                                  |
| -------- | ------------------------------------------------------------------------ |
| Needs me | Claude waits on a prompt, or finished a turn that you did not look at.   |
| Working  | Claude itself is busy.                                                   |
| Shell    | Claude waits on a shell command that is still running. It shows a gray `wip` badge, unless it has a count. |
| Work in progress | Claude is idle but waits on work it started: a monitor, a loop wakeup, another session. The session sets it with the roost skill, or you do with right-click, Work in Progress. Gray `wip` badge. It ends by itself when the session starts its next turn, and after 6 hours at most. Notes with an `In progress` list or count show it too, while nothing waits for you, until the notes change. |
| Quiet    | Claude is idle and you saw the result.                                   |
| Snoozed  | Greyed out and closed until the time you chose, until you open it, or during the hours of a repeating snooze. A click resumes it. |

## How it works

- `src/server.js` listens on `127.0.0.1:4777` only. It refuses other hosts and origins.
- It reads `~/.claude/sessions/<pid>.json`, `ps`, and the Terminal tab list through AppleScript. It never opens the `.key` files in that folder.
- Pictures, titles, order, snooze times and repeating snoozes are in `~/.roost/state.json`, keyed by session id. A resumed session keeps them.
- `app/main.swift` is the native app. It starts the server if needed, draws the strip and the logo, and reads the sessions from the server.
- Circles: `src/cloud.js` syncs with roostmac.com every 3 seconds once you sign in. The account and the circle keys are in `~/.roost/cloud.json`, readable only by you.
