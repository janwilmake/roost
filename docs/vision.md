# Where Roost is going

Roost becomes one overview of all your AI work, whatever the model, the app, the account or the machine it runs on.

## What a person wants from an AI interface

- **Any model.** Opus, Astra, Neon: each for what it is good at, and no lock-in, because the top three change all the time.
- **Multiplayer.** Take over work from a teammate who has no time or is on holiday.
- **Many subscriptions.** When one runs out, the session goes on under another.
- **A browser for every agent**, with sign-ins that just work.
- **Many machines.** The work does not fit on one Mac.
- **One overview** of the most important work, surfaced.
- **The best of every app**, such as Claude Projects.
- **Not only code.** Sales, support, ops and writing too.
- **Orchestration.** One orchestrator that sees every session, from every provider, in one context.

## The building blocks

**Adapters.** Each app that holds sessions is an adapter: Terminal, `screen`, the browser, Claude Desktop, Codex, T3 Code. An adapter lists its sessions, opens one (to the front, or opens it when it is not open yet), refreshes all of them, and can start a new one from the + menu. It can also paint, close, snooze or type into a session, when the app allows it.

**The Roost MCP.** A connector at `roostmac.com/mcp`, added once in claude.ai or Grok Bot, lets sessions that cannot reach the Mac set their own tile: cloud sessions, chats and Grok Bot conversations. Sign-in is approved in the Roost on your Mac; there is no key to copy.

**Accounts.** Roost knows every Claude login on the Mac, each in its own config folder, and labels it: Team (commercial terms with a DPA) or Personal. A folder rule can require a DPA account, for example for a customer's work.

**Send.** Roost can type a prompt into any session whose app allows it. An orchestrator uses it, and so do Continue On and Hand To.

**The handoff brief.** A session writes a short state of its work on request: goal, what is done, decisions, open items, branch and files, next step. Any session can start from it: another model, another account, a teammate. A Claude transcript only moves between Claude sessions; a brief moves anywhere.

## The order

1. The Terminal and `screen` adapters.
2. The browser adapter: Claude tabs become tiles, a click selects the tab or opens it.
3. Remote Control links: a Claude session on another machine opens in the browser, where you can drive it.
4. The Claude Desktop adapter.
5. The Roost MCP: the worker on roostmac.com, then the Mac side.
6. The T3 Code adapter, which brings every model T3 runs.
7. Accounts: several Claude logins, the Team/DPA label, the folder rule. Built.
8. Continue On, in a tile's right-click menu: the same session under another account. A tile shows when a subscription hit its limit. Built.
9. Send and the handoff brief: Continue On to another provider, Hand To beyond Claude, and an orchestrator that reads every session's notes and brief. Built: Send, the brief, Continue On ▸ Codex, Claude Desktop or T3 Code from the brief, and `GET /api/overview`. Hand To beyond Claude is not built yet.

## Rules

- A session stays in its own app. Roost opens it there and does not copy what the app does.
- The orchestrator reads notes and briefs, not transcripts. That works with every provider and fits in one context.
- Notes that come from the cloud never land on a session on the Mac.
