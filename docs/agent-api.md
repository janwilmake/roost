# The local API, for AI agents

Roost's server listens on `http://127.0.0.1:4777`. A Claude session uses it to set its own title, picture, color, notes, topic, snooze and `wip` mark. The `roost` skill (`skills/roost/SKILL.md`) tells each session when to do it; this page has the commands.

## Make a topic

Pass the ids of the sessions that belong in it. A new topic starts expanded:

```bash
jq -n --arg name 'Customers' '{name: $name, sessionIds: ["<id>", "<id>"]}' |
  curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' -d @- http://127.0.0.1:4777/api/topics
```

To add one session later, send `{"topic":"<topic id>"}` to `/api/sessions/<id>`. The response of `GET /api/sessions` lists `topics` with their ids.

## Write notes

Notes show in full when the user hovers the session. Use this format, and leave out a section that is empty:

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

A session about a customer starts its notes with this header. `Waiting for us` and `Waiting for them` count the items in the two lists. `Late` counts what is late for the customer, and Roost shows it as the badge. `Waiting for team` counts what the user handed to a teammate, and `In progress` what the user handed to this session; leave either out when it is 0. "Who" names both sides: the person on our team and the person at the customer. "When" is a date and time, for example `Tue 10 Nov 14:05`. An item with a deadline ends with it, for example `(due Wed 18 Nov 17:00)`, or `(due 20 Nov)` without a time; the agenda and the This week folder read it. Write `none found` when a value is not known. A session about several customers gives the header once per customer, with the customer's name in front.

```text
Late: 1 · Waiting for us: 2 · Waiting for them: 1 · Waiting for team: 1
Last meeting: Sam with Lisa (Acme), Tue 10 Nov 14:00
Last message: Lisa (Acme) → Robin, Tue 10 Nov 16:12 (email)
Next meeting: Sam with Lisa (Acme), Thu 12 Nov 10:00
```

Each of these adds one to `Late`. A thing that matches two rules counts once.

- A conversation with the customer has waited more than 24 working hours for our reply, in any channel: email, Intercom, Slack, WhatsApp or another one. Count one per conversation, not per message.
- We promised the customer something by a date, and that date passed without delivery. Count one per promise.
- Nobody had contact with the customer for more than a week, and no meeting with them is planned. This counts one at most.
- The customer reported a must-have feature or bug more than two weeks ago, and it is not fixed. Count one per item. It does not count while we promised it by a date that has not passed, or while its conversation waits for the customer's answer.

Put each late thing in `Waiting for you`, with the reason, for example `- (late: no reply for 2 days) answer Lisa's email about the import`.

When the user hands the next step of a late thing to a teammate, it stops counting as `Late` and moves to `Waiting for team`, with who and since when, for example `- Robin: add the Teams admin steps to the help article (asked Thu 12 Nov 14:40)`. Roost then shows a blue dot instead of the red badge, as long as nothing else is late. When the teammate replies, decide again: the next step is often ours, and then it counts as `Late` or `Waiting for us` again. When the teammate has not replied within 2 working days, it counts as `Late` again, with the reason, for example `- (late: Robin has not replied for 2 working days) …`.

When the user hands a thing to this session ("send the mail for me"), it stops counting as `Late` and moves to `In progress`, with when it should be done, for example `- send Lisa the import guide (until Fri 13 Nov 18:00)`. While nothing waits for the user, Roost shows the gray `wip` badge for as long as the notes list it; no turn boundary clears it. Take it out when the work is done. When the time passes and it is not done, it counts as `Late` again.

Keep them under 300 words. Update them at the end of each turn in which one of the lists changed. Roost shows how old the notes are.

```bash
jq -n --arg notes "$NOTES" '{notes: $notes}' |
  curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' -d @- http://127.0.0.1:4777/api/sessions/<id>
```

The value is plain text of at most 3,000 characters. Send `null` to remove the notes.

## Snooze a session

A snoozed session shows greyed out until it wakes. Roost stops it and closes its window at once, and resumes it when it wakes, with a prompt to start its work again. A repeating snooze waits until the session is idle. Snooze only when the user asks for it.

- `{"snoozeUntil": <ms since 1970>}` snoozes once, until that moment. `null` ends it. `8640000000000000` snoozes until the user opens the session.
- `{"snoozeRules": [...]}` sets the repeating snoozes, in the Mac's local time: `week` (Monday to Friday), `workday` (Monday to Friday, 9:00 to 18:00) and `weekend` (Saturday and Sunday). `[]` removes them. The list replaces the one before.
- `POST /api/sessions/<id>/wake` ends a one-time snooze and skips the repeating snooze that holds now.
- `POST /api/topics/<id>/snooze` with the same fields snoozes every session of a topic, and `POST /api/topics/<id>/wake` wakes them.

```bash
id=$(jq -r .sessionId "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/sessions/$PPID.json")
# Until Saturday 9:00, three days from now (macOS date):
until=$(( $(date -v+3d -v9H -v0M -v0S +%s) * 1000 ))
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' \
  -d "{\"snoozeUntil\": $until}" "http://127.0.0.1:4777/api/sessions/$id"
# Snoozed during work hours, every week:
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' \
  -d '{"snoozeRules": ["workday"]}' "http://127.0.0.1:4777/api/sessions/$id"
```

## Mark work in progress

A session with notes shows work in progress through its notes: an `In progress:` list, or an `In progress: N` field in a customer header (see "Write notes"). That lasts until the notes change, and it shows only while nothing waits for the user.

The `wip` mark is the fallback for a session without such notes. When a turn ends while work you started still runs and will wake you (a background shell, a Monitor, a loop wakeup, a message you wait for from another session), send `wip` as the last step of the turn, with a few words on what you wait for. The tile then shows a gray `wip` badge in place of its red dot or count.

- You don't need to remove it. Roost clears it as soon as the session starts its next turn, when the work comes back or the user types. If that turn still waits, send `wip` again.
- `{"wip": null}` removes it at once. A mark ends after 6 hours at most.
- Don't send it when the turn ends with nothing running, or when the user must act: then the red dot is right.
- Don't send it from a standing watcher whose badge counts what is late: that count must stay visible.

```bash
id=$(jq -r .sessionId "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/sessions/$PPID.json")
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' \
  -d '{"wip": "watching CI"}' "http://127.0.0.1:4777/api/sessions/$id"
```

## Message another session

Claude Code's `SendMessage` tool reaches another local session by the name that `ListAgents` shows. Roost gives that name as `agentName`, next to the title, topic and notes. So one request finds the sessions to message, for example every session in a topic:

```bash
curl -s http://127.0.0.1:4777/api/sessions |
  jq -r --arg topic 'Customers' '(.topics[] | select(.name == $topic) | .id) as $id | .sessions[] | select(.topic == $id) | [.agentName, .title] | @tsv'
```

## Write the handoff brief

A session writes its handoff brief when the user or Roost asks for it ("write your handoff brief"): a short state of its work that any session can start from, whatever its model, app or account. Markdown of at most 8,192 characters, with exactly these headings: `Goal`, `Done`, `Decisions`, `Open items`, `Branch and files`, `Next step`. Each brief replaces the one before; `null` removes it.

In a quoted heredoc, the shell runs nothing in the brief, such as a command in backticks:

```bash
id=$(jq -r .sessionId "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/sessions/$PPID.json")
jq -Rs '{brief: .}' <<'BRIEF' | curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' -d @- "http://127.0.0.1:4777/api/sessions/$id/brief"
## Goal
...
BRIEF
```

`GET /api/sessions/<id>/brief` answers `{brief, at}`, or 404. Roost keeps it in `~/.roost/state.json`, next to the notes, and never sends it to a circle. A tile's tooltip shows its age. A brief is current while the session's last turn ended at most 2 minutes after it was written.

`POST /api/sessions/<id>/ask-brief` types Roost's request for the brief into the session, as the menu's Write Handoff Brief does.

## Send a prompt to a session

`POST /api/sessions/<id>/send` with `{"text": "..."}` types the text into the session and sends it, as if the user typed it. A line break becomes a space, and other control characters are left out; at most 4,000 characters. A prompt that starts with `!`, which Claude Code runs as a shell command without asking, is refused. It works for a running session in a Terminal tab, a screen or a tmux pane (`canSend` in `GET /api/sessions`), and answers 409 for any other session and whenever Claude is not idle: while it works, asks a question or runs a shell command. Only the local API sends: never the circles or the Roost connector.

```bash
jq -n --arg text 'Run the tests and post your notes.' '{text: $text}' |
  curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' -d @- http://127.0.0.1:4777/api/sessions/<id>/send
```

## Orchestrate

`GET /api/overview` gives an orchestrator every running session on this Mac in one call, with its notes and brief and never a transcript: `{sessions: [{id, title, app, account, status, cwd, canSend, notes, notesAt, brief, briefAt, briefCurrent}]}`. A teammate's session of the circles is not in it, and neither is a cloud chat's tile of the Roost connector: notes from the cloud never reach a session on the Mac. The orchestrator reads it, and uses Send to hand work to a session or to ask one for its brief.

```bash
curl -s http://127.0.0.1:4777/api/overview | jq -r '.sessions[] | [.id, .app, .status, .title] | @tsv'
```

## Continue in another app

`POST /api/sessions/<id>/continue-on` with `{"via": "<adapter>", "start": "<id>"}`, one of the `starts` of `GET /api/sessions` that has an `app`, starts a new session of that app in the session's folder, from its handoff brief. Without a current brief, Roost first asks the session for one and waits up to 90 seconds; when none comes by then, it answers 202 with `asked: true`, and the same request again, once the session has posted its brief, starts the app. Codex gets the brief as its first prompt, Claude Desktop in its prompt box, unsent; T3 Code takes none, so Roost puts it on the clipboard, in place of what was on it, and says so in `message`. A folder that requires a DPA refuses every other app, and a session on an account with a DPA needs `"confirmDpaDowngrade": true`. The session itself keeps running.

## Set a session's picture

The app has no picture controls. An agent sets each picture through the local API while Roost runs. A Claude Code hook, `bin/picture-hook.sh`, gives each session that has no picture the one command that sets it. On `Stop` it blocks the end of the turn, once per turn, until the picture, color and notes are set.

Pick the picture in this order:

1. The thread is with one person: use a photo of that person.
2. The thread is with an organization, not one person: use its logo.
3. Neither: be creative. Use one emoji that fits the subject, or a fitting picture from elsewhere.

Use any tool you have to find it: your own CRM or database (read-only), a LinkedIn or Slack profile, or the `apple-touch-icon.png` of the organization's website. Put a pointer to your own sources in `~/.roost/rules.md`. The picture stays on this Mac, in `~/.roost/state.json`.

A session finds its own id with `jq -r .sessionId "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/sessions/$PPID.json"`. To find another session, list them all:

```bash
curl -s http://127.0.0.1:4777/api/sessions | jq -r '.sessions[] | [.id, .title] | @tsv'
```

Set an emoji. A photo takes priority over an emoji, so clear the photo if the session has one:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' \
  -d '{"emoji":"🧪","photo":null}' http://127.0.0.1:4777/api/sessions/<id>
```

Set the session's color, as `#rrggbb`. Pick a dark color (no channel above `50`) in the main hue of the picture, so white text stays clear on it. Roost fills an emoji tile with it and paints the session's Terminal tab; in light mode both show the same hue pale, with black text:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' \
  -d '{"color":"#3c1612"}' http://127.0.0.1:4777/api/sessions/<id>
```

Set a photo. Crop it to a square first if it is not square. The strip shows it at up to 80 points, so 256 pixels stays sharp on a Retina screen:

```bash
sips -s format jpeg -z 256 256 face.png --out face.jpg
jq -n --arg photo "data:image/jpeg;base64,$(base64 -i face.jpg)" '{photo: $photo}' |
  curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' -d @- \
  http://127.0.0.1:4777/api/sessions/<id>
```

The value must be a base64 `data:image/jpeg`, `png` or `webp` URL of at most 400,000 characters. The API answers 200 on success and 400 on a bad value. The same request also accepts `title`. A session without a picture shows a default animal.
