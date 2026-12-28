# Agent HQ

[![Tests](https://github.com/a0merr/agent-hq-public/actions/workflows/test.yml/badge.svg)](https://github.com/a0merr/agent-hq-public/actions/workflows/test.yml)

A live 3D office that shows what your AI agents are doing. Every agent gets a desk, and its lamp says whether it's
working, done, broken or waiting for you.

**[Try the live demo](https://agent-hq-demo.a0merr.workers.dev)**: every agent in it is simulated, so click a robot,
open its terminal or ask Chief. There's nothing to sign up for.

![Agent HQ's public demo: a robot's live terminal, the whole office at work, then the Boards tour](docs/agent-hq-demo.gif)

## Why

A bot that fails at 3 AM doesn't tell anyone. Neither does one that runs every hour and produces nothing. Agent HQ gives
every agent one place to report to, and only interrupts you when something needs you.

## What it does

- **Shows every agent live:** Claude Code, Codex and Gemini CLI sessions, scheduled bots, and any script that can make
  one HTTP call.
- **Notices silence:** a missed run, a bot that runs but makes nothing, a log filling with the same error, or one bot
  running on two PCs.
- **Reaches your phone:** alerts for failures and approvals, with snooze and quiet hours, and buttons in Discord.
- **Lets you act from the page:** run, restart or stop a bot, read its log, or open PowerShell on your PC.
- **Has a director, Chief:** an agent that reads every desk, restarts what broke, hands out tasks and writes a morning
  and evening brief. Its tools can't ship code, spend money or send messages.
- **Tracks cost:** tokens and dollars per agent, with daily limits that can end a run.

## How it works

```mermaid
flowchart LR
  A["Claude Code, Codex<br/>and Gemini hooks"] --> W["Cloudflare Worker"]
  B["Python bots"] --> W
  W <--> D[("D1 database")]
  W --> O["3D office<br/>(three.js)"]
  W --> P["Phone alerts<br/>and Discord"]
  H["Helper on your PC"] <-->|"outbound WebSocket"| W
```

| Part | Where |
|---|---|
| API, logins, alerts and missed-run checks | [`src/index.js`](src/index.js) |
| PowerShell relay, a Durable Object | [`src/shell.js`](src/shell.js) |
| The office and side panel, no framework | [`public/app.js`](public/app.js) |
| The helper that runs on your PC | [`scripts/hq_shell.py`](scripts/hq_shell.py) |
| Chief's rules and tools | [`chief/CLAUDE.md`](chief/CLAUDE.md), [`scripts/chief.py`](scripts/chief.py) |

Any language can check in with one request:

```
POST /api/checkin
Authorization: Bearer <HQ_TOKEN>
{"name": "Inbox sorter", "group": "Ops", "status": "working", "message": "Reading mail"}
```

## Security

This page can open a terminal on your PC, so it's built as something worth attacking.

- **Two logins for PowerShell:** Cloudflare Access, whose signed token the Worker checks itself, and the viewer
  password. An agent's token can't open it.
- **Nothing listens on your PC:** the helper connects out, so no port is opened.
- **Agents aren't trusted:** what they write is drawn as text, never HTML, and Chief treats it as data, not instructions.
- **No third-party scripts:** three.js and xterm.js are pinned copies whose SHA-384 hashes the tests check, under a
  strict Content Security Policy.
- **The usual attacks:** tokens are compared in constant time, wrong passwords are slowed and then blocked, and Discord
  requests need a valid Ed25519 signature.

The [security review](docs/MANUAL.md#security-review-dec-19-2026) lists what was checked and what changed.

## Tests

48 test files run on every push. `npm test` starts the real Worker against an in-memory SQLite database, fake
WebSockets and a simulated phone, with nothing to install. The GitHub workflow can only read the repository, and a test
fails if that ever changes.

## Run your own

You need Node.js 20 or newer and a free Cloudflare account. It takes about 15 minutes.

```powershell
npm install
npx wrangler login
npm run deploy
npx wrangler secret put HQ_TOKEN        # agents check in with this
npx wrangler secret put VIEW_PASSWORD   # you open the page with this
```

Then [connect Claude Code](docs/MANUAL.md#connect-claude-code) or [any other bot](docs/MANUAL.md#connect-other-bots-grok-cron-jobs-scripts).
The [manual](docs/MANUAL.md) covers everything else.

MIT license.
