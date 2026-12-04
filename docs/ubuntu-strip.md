# The Roost strip on Ubuntu: a brief

Roost on a Mac is two parts: a Node server (`src/server.js`) that knows every Claude Code session, and a Swift app (`app/main.swift`) that draws the strip. The server already runs on Linux: `ROOST_HEADLESS=1 node src/server.js`, or `node bin/roost-host.js run`. What Ubuntu lacks is the strip. This brief is for building it as a GNOME Shell extension, in a pull request to this repo.

## What to build

A GNOME Shell extension in `linux/gnome-extension/` that draws the strip at the left edge of each monitor and talks to the server on `http://127.0.0.1:4777`. Nothing in `src/` should need to change; if something does, say so in the PR.

## The API it uses

- `GET /api/sessions?appearance=dark|light` once a second: `{ sessions, topics, cloud, headless }`. Each session has `id`, `title`, `status` (`needs-me`, `working`, `shell`, `wip`, `quiet`, `snoozed`), `emoji` or `photo` (a data URL), `color` and `lightColor`, `waiting` (the red count), `team`, `topic`, `notes`, `screenName`. A teammate's session also has `remote: true`, `owner: { name, initials }`, `waitingOthers` (the grey count), `canTakeOver`, `handoff` and `takeover`.
- The order of `sessions` is the order of the strip. A topic sits at the place of its first session; `collapsed` says whether it is shut.
- `POST` with a JSON body, as in `app/main.swift` (search for `post("api/`): `/api/sessions/<id>/open`, `/api/order {ids}`, `/api/sessions/<id> {title|topic|snoozeUntil|share|…}`, `/api/topics/<id> {collapsed|name|share}`, `/api/sessions/<id>/takeover`, `/suggest {text}`, `/watch`, `/api/cloud/*`.

## What the Mac strip does, in order of value

1. Tiles in the server's order: the emoji or picture, a red dot or count, a spinner while working, a grey `wip` badge, greyed out when snoozed, the owner's initials on a teammate's tile.
2. A click opens the session. On Linux the server runs sessions in `screen`; open a terminal with `screen -r <screenName>`. A teammate's tile opens Watch in the browser (`POST /api/sessions/<id>/watch` returns the link).
3. Hover shows the title and the status line.
4. Right-click menus: start with Quit, Snooze, Open, Rename, and for a teammate's tile Watch, Take Over, Suggest.
5. Drag to reorder (`/api/order`), topics, the + menu, Circles: later PRs.

## Test it

- `npm test` for the server.
- Run the server with `ROOST_HEADLESS=1 ROOST_PORT=4777 node src/server.js`, start a session (`POST /api/start {"cwd": "/path"}`), and check that its tile appears and that a click opens it.
- Screenshots of the strip in light and dark mode in the PR.

## Out of scope

The Mac app, the server's session logic, and roostmac.com.
