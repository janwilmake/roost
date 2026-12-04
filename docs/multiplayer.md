# Roost multiplayer

Your team sees the sessions you share with it, in your topics and your order, and can take over a session you have no time for.

## Principles

- A session runs where it started: your Mac, a teammate's Mac, or a server. roostmac.com passes data along and keeps encrypted snapshots; Claude never runs there.
- Circles decide who sees what; topics decide the layout. A session and a topic are each shared on their own. Private is the default.
- Everything a circle shares is end-to-end encrypted with the circle's key: titles, notes, topic names, transcripts and snapshots. The key travels in the invite link's `#fragment`, which never reaches the server.
- Roost never touches Claude credentials. Whoever runs a session runs it under their own login.
- A guest can watch, suggest, and take over. Talk and Drive (typing into someone else's session) are not built.

## Concepts

- **Account**: a name and a token, made in Roost (Circles > Sign In). A server joins as its own account, a bot, with `roost-host join <invite link> --name Cody`.
- **Circle**: people with access. Each member can *watch* or *take over*. The one who makes a circle is its admin and sends the invite links.
- **Share**: a session or topic lists the circles it is shared with. Folder rules give a new session its circles: everything under `~/work/hyre` goes to Hyre.
- **Layout**: an admin's order of what the circle sees. A member follows it until they drag a tile; then their order is their own. *Reset to <name>'s Order* follows again.

## What a member sees

- Shared sessions and topics on their strip, in the admin's order, with the owner's initials in the corner.
- Red only for what waits on them: a line under *Waiting for <their name>* in the notes, a suggestion, or a session offered to them. What waits on the owner shows as a grey count.
- A filter on the rooster: Everything, Mine + Waiting on Me, Mine Only.
- A click opens Watch: the conversation, live and read-only, at roostmac.com/watch. A suggestion typed there lands on the owner's tile, who sends it with one click.

## Take over

1. A snapshot of a session in a git repo holds the transcript, the commits that are not on the remote yet (a git bundle), and the uncommitted changes (ignored files, such as `.env`, stay out). The owner's Roost makes one when a teammate asks, when the owner hands the session over, and every 10 minutes at most for an idle shared session that changed, so a take-over works while the owner's Mac sleeps.
2. *Take Over* asks the owner's Roost. Once the session is idle, it stops it, uploads a fresh snapshot, and says ready. When the owner's Mac is offline (no sign of it for 45 seconds), the last snapshot is used at once, and the resumed session is told that later work may be missing. With no snapshot yet, Take Over says so. When an online owner does not answer in 2 minutes, the last snapshot is used too.
3. The taker's Roost finds its own clone of the repo (through the folders Claude used, or by asking once: *Choose Your Clone…*), adds a git worktree in `~/.roost/worktrees` at the snapshot's commit, applies the changes, puts the transcript in place, and runs `claude --resume` under the taker's own login. Claude asks once to trust a repo it has not opened before.
4. The session now belongs to the taker, and the server deletes the snapshot. When the owner's Roost sees that, it stops its own copy, if that still runs. *Take Over* brings it back the same way.

*Hand To* goes the other way: the owner offers a session to one member. A server takes an offered session at once, so *Hand To Cody* continues a session overnight. A session without a conversation yet cannot be handed over.

## A server: roost-host

```sh
git clone https://github.com/janwilmake/roost && cd roost   # Node 20 or later, and screen
node bin/roost-host.js join '<invite link>' --name Cody     # a bot account; takes sessions handed to it
node bin/roost-host.js trust Maya                           # also take sessions Maya hands over (the inviter is trusted)
node bin/roost-host.js repo ~/code/hyre                     # a clone that handed sessions restore into
node bin/roost-host.js share ~/code Hyre                    # new sessions under ~/code share with Hyre
node bin/roost-host.js unit > ~/.config/systemd/user/roost-host.service
systemctl --user daemon-reload && systemctl --user enable --now roost-host && loginctl enable-linger $USER
```

A session handed to the host starts there at once only when a trusted member handed it: the one who sent the invite, and whoever `roost-host trust` adds. A handed session runs that member's code and prompt on the server. Even from a trusted member, the host refuses a session whose unpushed commits or uncommitted changes touch `.claude/`, `.mcp.json` or `CLAUDE.local.md`: someone takes that one over by hand.

Add the roost skill and the picture hook, as in steps 5 and 6 of the README's install, so the sessions on the server set their own title, notes and picture. Open `claude` once in each clone, so Claude trusts the repo before a handed session starts there. Each session runs in a detached `screen` named `roost-<id>`; `screen -r roost-<id>` shows it.

## Parts

| Part | What |
|---|---|
| `site/src/cloud.js` | the API on roostmac.com: accounts, circles, invites, items, handoffs, snapshots, transcripts, suggestions. D1 for the rows, KV for snapshots |
| `src/seal.js` | AES-256-GCM with the circle key; the same file runs in Node and the browser (`site/public/seal.js`) |
| `src/cloud.js` | sync in the Roost server: publish shared tiles, topics and layout; pull the circles; serve handoffs and suggestions |
| `src/handoff.js` | build and restore a snapshot |
| `src/platform.js` | Terminal.app on a Mac; detached `screen` on a server (`ROOST_HEADLESS=1`) |
| `bin/roost-host.js` | Roost without a strip, for Linux: `join`, `repo`, `share`, `status`, `run`, `unit` |
| `site/public/watch.html`, `app.html` | Watch, and the strip in a browser |
| `app/main.swift` | owner initials, grey count, Circles and Show menus, Shared With, Hand To, Take Over, Suggest |

## Price

Free: watchers, bots, and one circle of up to 3 people. Team: $12 per member per month billed yearly, or $15 monthly, for members who share or take over. Solo: $49 once, the Mac app without multiplayer. Billing waits for the Stripe account of Wilmake B.V.; until then nothing is charged or enforced.

## Later

- Talk and Drive: a guest types into the session through tmux; a switch per circle, off by default.
- The Ubuntu strip, as a GNOME Shell extension (see `docs/ubuntu-strip.md`).
- A new circle key when a member leaves. Until then, a member who leaves loses access on the server, but could still read what they downloaded before.
