---
name: roost
description: Keeps this session's tile in Roost (the strip of session tiles at the left edge of the screen) current — its notes, the badge that Roost counts from those notes, its work-in-progress mark, its picture, its color and its title. Use it in every Claude Code session, as a side step at the end of any turn in which something started or stopped waiting on the user or on someone else, or that ends while a background shell, Monitor, loop or awaited message still runs, or the subject or the person of the session changed; when a Roost note says the session has no picture or notes; when someone asks how Roost works or asks to change this session's title, picture, color, notes, topic or place in the strip; and when the user or Roost asks for this session's handoff brief.
---

# Roost

Roost shows every running Claude Code session as a tile with a picture, a title, a status and a badge. The user reads the badge to decide which session needs them next. A wrong badge sends them to the wrong session, so keep it true.

Roost runs on `http://127.0.0.1:4777`. When it does not answer, check whether you have the Roost connector's `set_tile` tool (a Claude Code session on the web, or a claude.ai chat). If you do, follow the steps below with `set_tile` instead of the local API: pass this session's `session_…` id, from its claude.ai/code link, as `session`, and send `photo` as an https URL; there is no `wip`. Without that tool, skip every step below and say nothing.

## Which rules apply

1. The user's own rules: `~/.roost/rules.md`, if it exists.
2. The project's rules: a section headed `Roost` in the `CLAUDE.md` or `AGENTS.md` of the repository you work in, if it has one.
3. A project rule replaces the user's rule on the same point. A user rule on a point the project does not cover still applies.

The rules say, for example, where to find the photo of a contact, or which header a customer session uses.

This session's id: `jq -r .sessionId "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/sessions/$PPID.json"`.

## The last step of every turn

Before a turn ends, check this session's notes against what the turn did. The hook shows the
"Waiting for you" items at the start of each turn, so you do not have to remember them.

- **Done, or decided by the user:** remove it. An item the user approved in chat ("yes, do it")
  no longer waits for them, even before the work finishes.
- **New:** add what the user must now do or decide, or what now waits on someone else.
- **The subject moved:** rewrite the About line.

If anything changed, post the notes in full as the last tool call of the turn. If nothing changed,
send nothing. Do it as a side step. Do not mention it to the user unless it fails.

The usual failure: notes written once, early in a session, and never again. The badge then counts
work that was finished hours ago, and the user opens the session for nothing. Long turns with many
tool calls are where the last step gets dropped, so check the notes then above all.

### The notes

```text
About: one line on what this session is for.
Waiting for you:
- each thing the user must do or decide
Waiting for others:
- each thing an outside party must do, with who
Waiting for team:
- each thing the user handed to a teammate, with who and since when
In progress:
- each thing the user handed to this session, with when it should be done
```

Leave out a section that is empty. Keep the notes under 300 words.

An item with a deadline ends with it: `(due Wed 18 Nov 17:00)`, or `(due 20 Nov)` without a time. Give one whenever a date is known: a promise, a meeting, a reply the user owes. Roost puts the session in the This week folder when it falls before next Monday. Write "due" only for a real deadline, never for a date in passing.

The badge is the number of items under `Waiting for you`. A customer session starts with a header line instead, and Roost counts its badge from that header (`Late`, else `Waiting for us`). The header format and the rules for `Late` are in `../../docs/agent-api.md` from the folder of this skill, section "Write notes".

Put an item under `Waiting for you` only when the user must act. When the user hands an item to a teammate, move it to `Waiting for team`: Roost shows a blue dot for it instead of counting it. When the teammate replies, or has not replied in 2 working days, decide again where it goes. A customer header has a `Waiting for team: N` count for this (see `docs/agent-api.md`). When the user hands an item to this session ("send the mail for me"), move it to `In progress`, with when it should be done; take it out when the work is done. While nothing waits for the user, Roost shows the gray `wip` badge for it until the notes change. A customer header has an `In progress: N` count for this. An item that waits for a release, a date or another person goes under `Waiting for others`. When the work is done, `Waiting for you` is empty and the badge is 0.

### Send the notes

```bash
id=$(jq -r .sessionId "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/sessions/$PPID.json")
jq -n --arg notes "$NOTES" '{notes: $notes}' |
  curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' -d @- \
  "http://127.0.0.1:4777/api/sessions/$id"
```

The API answers 200. `null` removes the notes.

### Work in progress

Work the user handed to this session belongs in the notes under `In progress` (above); that needs no mark. For other work: when the turn ends while work you started still runs and will wake you (a background shell, a Monitor, a loop wakeup, a reply you wait for from another session), send `{"wip": "<a few words on what you wait for>"}` to the same endpoint, as the last step of the turn. The tile then shows a gray `wip` badge, not a red dot, so the user doesn't open the session for nothing.

Roost clears the mark itself when the next turn starts; send it again at the end of every turn that still waits. Don't send it when nothing runs, when the user must act, or from a standing watcher whose badge counts late items. Details are in `docs/agent-api.md`, section "Mark work in progress".

## The picture, the color and the title

Set or change the picture when it makes sense:

- the session has no picture yet, and its subject is clear; or
- the subject moved to another person or organization, and the picture now shows the wrong one.

Do not change a picture the user chose, unless they ask.

Pick the picture in this order:

1. The session is about one person: a photo of that person.
2. It is about an organization: its logo.
3. Neither: one emoji that fits the subject.

Find it with the tools you have, and with the sources the rules above name. The commands to send a photo, an emoji or a title are in `../../docs/agent-api.md` from the folder of this skill, section "Set a session's picture". Crop a photo to a square of 256 pixels first.

Set a color when the session has none, or when the picture changes. Pick one dark color in the main hue of the picture: the skin or background of a photo, the brand color of a logo, the main color of an emoji. Keep every channel at `50` (hex `32`) or below, so white text stays clear on it, for example `{"color": "#32140f"}` for 🐓. Roost fills the tile with it and paints the session's Terminal tab; in light mode it shows the same hue pale. Do not change a color the user chose, unless they ask.

Set a title of a few words when the automatic one does not say what the session is for. Send `{"title": "..."}` to the same endpoint.

## Snooze

When the user asks to snooze this session, or another one, send `snoozeUntil` (milliseconds since 1970) for a one-time snooze, or `snoozeRules` (`week`, `workday`, `weekend`) for a repeating one, to the same endpoint. `POST .../wake` wakes it. The commands are in `docs/agent-api.md`, section "Snooze a session". Do not snooze a session on your own.

## The handoff brief

When the user or Roost asks for it ("write your handoff brief"), write a short state of this session's work, so that any session on this Mac can pick it up: another model, another app, another account. It has exactly these headings, each with a few plain lines, at most 8,192 characters in all:

```markdown
## Goal
## Done
## Decisions
## Open items
## Branch and files
## Next step
```

Write what someone without this conversation needs, and no secrets. Post it in a quoted heredoc, so the shell runs nothing in it, then end the turn:

```bash
id=$(jq -r .sessionId "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/sessions/$PPID.json")
jq -Rs '{brief: .}' <<'BRIEF' | curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' -d @- "http://127.0.0.1:4777/api/sessions/$id/brief"
## Goal
...
BRIEF
```

## Orchestrate

A session that orchestrates others reads them all with `GET /api/overview`: each one's notes and brief, never a transcript. It hands work to a session, or asks one for its brief, with Send. The commands are in `docs/agent-api.md`, sections "Orchestrate" and "Send a prompt to a session".
