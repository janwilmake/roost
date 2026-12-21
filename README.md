# Roost

**The Dock for your agents.** Roost puts every agent you run, in any app, on any model, on any machine, and your team's too, in one strip at the edge of your Mac's screen. A red dot means one waits for you. One click brings it forward. Never leave an agent waiting.

![Roost demo: hover, a click that brings a window forward, a topic, and a new session](docs/demo.gif)

- **Every app:** Claude Code and Codex in Terminal and `screen`, Claude Desktop, T3 Code, Grok Bot, and claude.ai tabs in the browser. The + tile starts a session in any of them.
- **Every agent:** Claude Code, Codex, Grok Bot and every agent T3 Code runs, side by side.
- **Cloud sessions:** add the Roost connector once in claude.ai, and cloud sessions and chats get their own tile.
- **Every machine:** your Linux servers run `roost-host`; a session on another machine opens through its Remote Control link.
- **Every account:** each Claude login is labelled Team (with a DPA) or Personal. Continue On moves a session to another account or model, from its handoff brief.
- **Your team:** watch a teammate's session, suggest a prompt, take it over, or hand yours on.

Who Roost is for: [docs/positioning.md](docs/positioning.md). How it is built: [docs/vision.md](docs/vision.md).

## Mac

Download the app from [roostmac.com](https://roostmac.com): open the DMG and drag Roost to Applications. You need a Mac with Apple Silicon and macOS 13 or later. On first launch, Roost offers to connect to Claude Code: it adds the `roost` skill and the picture hook, so sessions set their own pictures, notes and badges.

How to use the strip: [docs/using-roost.md](docs/using-roost.md). To build the app yourself: [docs/install-from-source.md](docs/install-from-source.md).

## Linux server

A server runs Roost without a strip, as `roost-host`. It shares the server's Claude sessions with your circles, and it takes over the sessions that a teammate hands to it, for example to keep a session running overnight. Each session runs in a detached `screen`.

You need Node 20 or later, `git`, `screen`, `jq`, `curl`, systemd, and Claude Code signed in as the user that runs Roost. Log in as that user over SSH, not with `su`: `systemctl --user` needs a login session.

1. **Install the latest release.**

   ```sh
   tag=$(curl -s https://api.github.com/repos/janwilmake/roost/releases/latest | jq -r .tag_name)
   git -c advice.detachedHead=false clone --depth 1 --branch "$tag" https://github.com/janwilmake/roost ~/roost
   cd ~/roost
   ```

2. **Join a circle.** On your Mac, right-click the rooster, Circles, and copy the circle's invite link. The server joins as a bot account with its own name:

   ```sh
   node bin/roost-host.js join '<invite link>' --name Cody
   node bin/roost-host.js trust Maya              # also start sessions that Maya hands over; the inviter is trusted already
   node bin/roost-host.js repo ~/code/acme        # the clone that handed sessions restore into
   node bin/roost-host.js share ~/code Acme       # new sessions under ~/code share with the circle Acme
   ```

   When a person in the circle already has the name you give, for example your own, the server joins as "<name>'s server". `node bin/roost-host.js name '<name>'` renames it later.

   When the server is yours and Claude there runs under your claude.ai login, add `--mine` to `join`. For a server that already joined, run `node bin/roost-host.js mine '<your name>'` once. Then mark the server on your Mac: right-click one of its tiles, This Is Me on Another Machine. A click on its tile then opens the session in your browser while Remote Control is on there.

   Open `claude` once in each clone, so Claude trusts the repo before a handed session starts there.

3. **Add the skill and the hook**, so sessions set their own title, notes and picture:

   ```sh
   ROOST=~/roost
   mkdir -p ~/.claude/skills && ln -sfn "$ROOST/skills/roost" ~/.claude/skills/roost
   f=~/.claude/settings.json; [ -f "$f" ] || echo '{}' > "$f"
   jq --arg cmd "$ROOST/bin/picture-hook.sh" \
     'reduce ("UserPromptSubmit", "Stop") as $e (.; if any(.hooks[$e][]?.hooks[]?; .command == $cmd) then . else .hooks[$e] += [{hooks: [{type: "command", command: $cmd, timeout: 5}]}] end)' \
     "$f" > "$f.tmp" && mv "$f.tmp" "$f"
   ```

4. **Run it as a service.**

   ```sh
   mkdir -p ~/.config/systemd/user
   node bin/roost-host.js unit > ~/.config/systemd/user/roost-host.service
   systemctl --user daemon-reload && systemctl --user enable --now roost-host
   sudo loginctl enable-linger "$USER"            # keep it running after you log out
   ```

5. **Check it.** `node bin/roost-host.js status` shows the account, the circles and the rules. `curl -s 127.0.0.1:4777/api/health` answers while the service runs. The server's sessions show on your Mac's strip with the bot's initials. `screen -ls` lists them, and `screen -r roost-<id>` opens one.

To update to a new release:

```sh
cd ~/roost
tag=$(curl -s https://api.github.com/repos/janwilmake/roost/releases/latest | jq -r .tag_name)
git fetch --depth 1 origin tag "$tag" && git checkout -q "$tag" && systemctl --user restart roost-host
```

More commands: `node bin/roost-host.js` without arguments. How circles, Hand To and Take Over work: [docs/multiplayer.md](docs/multiplayer.md).

## Price

The Mac app is free for your own sessions, with no limit. Share My Strip (right-click the rooster, Circles) copies a read-only link to your strip: titles, status, goals and notes, no conversations and no code. That is free too. When two or more people share sessions in one circle, it is Roost Team: $20 per member a month, or $16 when paid yearly, free for the first 7 days. An admin subscribes from the circle's menu.

## Privacy

Roost's server listens on `127.0.0.1:4777` only. Nothing leaves your computer until you sign in to circles. Then what a circle shares is end-to-end encrypted with the circle's key, and it passes a secret filter first (`src/redact.js`): API keys, tokens, private keys, passwords in URLs and `*_KEY=` lines are hidden.

## For developers

- `src/server.js`: the server, on Mac and Linux. It reads `~/.claude/sessions/<pid>.json` (and `~/.claude-<name>/sessions/` of each other account) and `ps`, and keeps titles, pictures, order and snoozes in `~/.roost/state.json`. The session files are an undocumented part of Claude Code: if the list goes empty after an update, look there first.
- `src/adapters/`: one adapter per interface that shows sessions: Terminal.app (`terminal.js`), a detached `screen` (`screen.js`), claude.ai tabs in Chrome and Safari (`browser.js`), Claude Desktop (`desktop.js`), T3 Code (`t3.js`), Codex (`codex.js`) and the Roost connector's cloud tiles (`mcp.js`). Each lists its sessions and opens one; `index.js` describes the shape.
- `app/main.swift`: the Mac strip. `bin/roost-host.js`: the Linux server. `site/`: roostmac.com and the circles API.
- The local API that sessions use: [docs/agent-api.md](docs/agent-api.md). Releases: [docs/release.md](docs/release.md).
- `npm test` runs the tests. Settings for tests: `ROOST_PORT`, `ROOST_HOME`, `ROOST_SESSIONS_DIR`, `ROOST_HISTORY_FILE`, `ROOST_CLOUD` and `ROOST_HEADLESS=1`.

## Add an adapter

Roost shows an app's sessions through an adapter: a file in `src/adapters/` that lists the app's sessions, opens one, and can start a new one for the + menu. `src/adapters/index.js` describes the shape, and `desktop.js` is a short example to copy. We welcome a pull request for an app you use. These are the ones we'd like most:

- **Grok Build** (was Cursor): its hooks (`sessionStart`, `stop`, `afterAgentResponse`, and `beforeShellExecution` asking for permission) can say when an agent works or waits. Its cloud agents come from its API.
- **GitHub Copilot** (CLI and the Copilot app): sessions live in `~/.copilot/session-state/`, and it has hooks.
- **OpenCode**: `opencode serve` lists sessions over HTTP, and its event stream says when one asks for permission.

An adapter reads the app's own files or API and never writes to them. Add tests with made-up data in `test/`, like `test/desktop.test.js`.

MIT license.
