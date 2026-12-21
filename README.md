# Agent HQ

A 3D office for your AI agents. Each agent gets a desk, and the desk lamp shows what the agent is doing: working, waiting for your approval, done, or broken. It runs on Cloudflare (a Worker plus a small D1 database). Claude Code reports in through its built-in HTTP hooks, and any other bot reports in with one Python call.

```
Claude Code hooks ─┐
Grok / cron bots  ─┼─ POST /api/checkin ─▶ Cloudflare Worker + D1 ◀─ GET /api/status every 15 s ─ 3D office page
Python scripts    ─┘     (HQ_TOKEN)                                      (viewer password)
```

![Agent HQ's public demo: a robot's live terminal, the whole office at work, then the Boards tour](docs/agent-hq-demo.gif)

**[Try the live demo](https://agent-hq-demo.a0merr.workers.dev)**: every agent in it is simulated, so click a robot, open its terminal, ask Chief or take the Boards tour. Nothing to sign up for. ([Source](https://github.com/a0merr/agent-hq-public))

**Highlights**

- An office that moves: rooms full of desks, and robots that type at monitors of scrolling code, hop when they finish, raise a hand with a "!" when they need you and puff smoke on an error. Idle robots look around, stretch and take turns on break, walking the aisles between desks. A break-room TV shows live counts, a room named Money gets a P&L board with a scrolling ticker, the server racks blink faster as bots get busy, and the camera drifts slowly when you leave it alone.
- Live status, steps and reports for Claude Code, Codex and Gemini CLI sessions and for scheduled bots, in a three.js office.
- A real PowerShell on your PC inside the page, over an outbound-only WebSocket relay (a Durable Object). It needs two logins: Cloudflare Access, whose token the Worker verifies itself, and the viewer password.
- Run now and Stop for Task Scheduler bots, plus missed-run detection and catch-up.
- Phone alerts and a morning summary over Web Push, encrypted (RFC 8291) and signed (VAPID) with WebCrypto, no library.
- Runs, tokens and cost per agent from Claude Code's OpenTelemetry metrics, and a 14-day review that flags bots nobody uses.
- An Applications desk that reads a job-application tracker and alerts the day before a deadline.
- Desks follow your sessions: each shows the app it runs in (VS Code, a terminal) and leaves the office when the session closes.
- Waiting on you: Mark seen, Snooze and quiet hours, with plain-language phone alerts, including when a scheduled bot misses a run while the PC is on.
- Buttons on bot cards (Restart, Read log, Open file, Mark applied) that go through the same relay and the same two logins.
- Read-only Inbox and Calendar desks for Gmail and Google Calendar, with optional labels by the address mail was sent to.
- A Money tab fed by a local P&L ledger, with Kalshi bets that settle themselves.
- `npm test` runs the real Worker against in-memory SQLite, fake WebSockets and a simulated phone.
- Chief, a right-hand agent on top of the others: it reads every desk, runs and restarts bots, hands tasks to project agents and writes a morning and evening brief (the break-room TV shows it too). Ask it questions from the HQ or your phone: only your logged-in devices can, and it treats everything bots write as data, never as instructions.
- Project boards: a project posts its own numbers (headline, tiles, a progress bar, a ticker) to a screen in its room. The example GoodPicks engine shows its model record and its paper picks' progress toward going live.
- Approvals, a one-column phone page: approve or decline picks at a review gate, mark applications applied, restart a bot that missed its run, ask Chief, and log out other devices.
- A Done page: what every bot finished, by day.
- Security-reviewed: no third-party script runs on the page (three.js and xterm.js are pinned copies whose SHA-384s the tests check), a strict CSP, login limits per address, preview URLs off, and PowerShell warns until it's pinned to your Cloudflare Access email and application.
- A public demo mode (`wrangler.demo.jsonc`): the same page as a second Worker that runs simulated work only, with no login, database or secrets, for a link anyone can open.
- Signing in with your Cloudflare Access login (its signed token checked by the Worker) instead of the viewer password, with the password kept as the backup.
- A board on every room's wall: each project's own numbers (applications, a scanner's track record, a video pipeline, the inbox), taking turns when a room has two.

## Set up (about 15 minutes)

You need Node.js 20 or newer (`node -v`) and a free Cloudflare account. The commands below are PowerShell, run in this folder.

**1. Install and sign in**

```powershell
cd $HOME\Documents\agent-hq
npm install
npx wrangler login
```

**2. Database**

Nothing to do. The first `npm run deploy` creates the D1 database for you, and the tables are created on the first request.

**3. Deploy**

```powershell
npm run deploy
```

The first time, Wrangler asks you to pick a workers.dev subdomain (letters, numbers and hyphens, like `my-hq`). It then prints your URL, like `https://agent-hq.YOUR-SUBDOMAIN.workers.dev`.

**4. Set the two secrets**

Make two long random values (run this twice):

```powershell
python -c "import secrets; print(secrets.token_urlsafe(32))"
```

```powershell
npx wrangler secret put HQ_TOKEN        # agents use this to check in
npx wrangler secret put VIEW_PASSWORD   # you use this to open the page
```

Open your URL, enter the viewer password, and choose **Menu > Simulate work** to see a full office before any agent has checked in.

## The screen

- **Top bar:** **Needs you** counts everything waiting on you (bots waiting, errors, missed runs, bots making nothing)
  and opens the Inbox. Next to it, a count for each status (zeros hidden; click one to show only those bots).
  **Menu** has the lighting (Night, Day, Office), List view, What got done, Simulate work, Approvals and Log out.
- **The office:** on the whole-office view only the bots that need you have name tags; point at any robot to see
  its name, or zoom in to see every busy one. Click a robot for its card.
- **Side panel, four tabs:** **Inbox** (what needs you first, then Chief's latest brief, the morning summary, the
  weekly bot review and the phone alert settings), **Team** (every bot by room), **Chief**, and **Stats** (Usage,
  Activity and Money behind one switch). It opens on the tab you last used.
- **A bot's card** slides over the panel: what it's doing, what it's waiting on, and its main buttons; the rest is
  under **Details**. Esc or the &times; closes it.
- **A bot's terminal** opens along the bottom of the office. **Fold** shrinks it to its title bar; **Taller** gives it
  the whole height.
- **On a phone:** Inbox, Team, Office, Chief and Stats sit along the bottom. A card fills the screen, or sits as a
  sheet under its robot when you're in the office.

## Public demo

`wrangler.demo.jsonc` deploys the same page as a second Worker, **agent-hq-demo**, that runs **Simulate work** and
nothing else: no login, no database, no secrets, no PowerShell, no cron. `/api/mode` tells the page it's the demo, so
it starts the simulation (with Chief's tab and a project board filled in), hides PowerShell, Approvals and Log out,
and shows a banner with a link to the source. Every other `/api/` route answers "this is the public demo". Deploy it
from the public copy, so the page carries no personal names:

```powershell
cd $HOME\agent-hq-public
npx wrangler deploy -c wrangler.demo.jsonc --var DEMO_REPO:https://github.com/YOU/agent-hq-public
```

It goes to `https://agent-hq-demo.YOUR-SUBDOMAIN.workers.dev`. If Cloudflare Access covers every workers.dev address
on your account, leave this one out of it.

## Connect Claude Code

1. Save the agent token where Claude Code can read it, then restart your terminal and Claude Code:

   ```powershell
   setx HQ_TOKEN "your-HQ_TOKEN-value"
   ```

2. Open `hooks\claude-code-hooks.json`, replace `YOUR-SUBDOMAIN` with yours (or set `HQ_URL` with `setx`), then add the hooks to `%USERPROFILE%\.claude\settings.json`. The installer backs that file up first and keeps your other settings and hooks; run it again whenever the hooks file changes:

   ```powershell
   python scripts\install_claude_hooks.py
   ```

   Restart open Claude Code sessions afterwards. `--remove` takes the hooks out again.

Every Claude Code session now gets a desk named after its folder (for example `Claude Code: agent-hq`) in the **Dev sessions** room.

To give one project its own name and room, put the hooks in that project's `.claude\settings.json` instead and add a query string to each URL:

```
https://agent-hq.YOUR-SUBDOMAIN.workers.dev/api/checkin?name=School%20Director&group=School
```

The hooks wait at most 5 seconds and never block Claude Code. If the Worker is down, Claude Code keeps working.

**Privacy:** Claude Code sends each event's JSON to your Worker. The Worker keeps the status, the tool and what it's working on (a file path, command, URL or search), the folder, the session ID and the last 15 steps. Anything that looks like a token, password or key is replaced with `[hidden]` first. Your prompt text is thrown away unless you set `"STORE_PROMPTS": "true"` in `wrangler.jsonc` and deploy, which shows the start of each prompt on the robot's card.

**Click a robot** (or a name in the Team list) to open its card: what it's doing right now, how long it's been in that state, its folder and session, its recent steps and its status changes. The camera flies to the robot; **Home** (top left of the office, or Esc) flies back out to the whole office.

**Live session:** with Remote Control on, a Claude Code desk's card and terminal get **Open live session**, which opens that same session on claude.ai/code (or the Claude app on your phone). There you can type to it, approve its requests and stop it; it keeps running on your PC. Turn Remote Control on for every new session with `python scripts\install_claude_hooks.py --remote-control` (the same as `/config` > **Enable Remote Control for all sessions**), or for one session by typing `/rc` in it. The link comes from the `X-HQ-Remote` header in `hooks\claude-code-hooks.json` and disappears when the session ends. Scheduled bots (`claude -p`) and Python bots have no live session; their terminal stays watch-only.

**Terminal:** **Open terminal** on a card opens a live feed of that agent's work under the office, updated every 2 seconds: what Claude says as it writes it, each tool it runs (command, file or search) with a green check and its time or a red error, approvals it is waiting on, its to-do list, and where each turn ends. A subagent line links to that subagent's own terminal. Scroll up to read back; **Jump to latest** follows again. On a phone it fills the screen. Claude's messages need the `MessageDisplay` hook and red errors need `PostToolUseFailure`, both in `hooks\claude-code-hooks.json`. Scheduled bots (`scripts\bot.py`) send the same kind of lines, and any script can add its own with `log_lines()` from `scripts\agent_hq.py`.

The terminal never stores tool output (file contents, command output), only error messages, and hides anything that looks like a secret. Lines are kept for 2 days, at most 600 per agent. Set `"TERMINAL": "false"` in `wrangler.jsonc` to turn it off.

**Subagents:** when a session hands work to a subagent (the Agent tool), a small robot walks out of its desk with a glowing purple **Handoff** line back to it. Dots run along the line while the subagent works. Its card shows the task, what it is doing now and its final report, with a link back to the session that started it. Finished subagents leave the office after 10 minutes. This needs the `SubagentStart` and `SubagentStop` hooks from `hooks\claude-code-hooks.json`.

## PowerShell in the HQ

**PowerShell** in the top bar (or **PowerShell here** in a bot's terminal) opens a real PowerShell
on your PC inside the HQ page: colours, tab completion, arrow keys, Ctrl+C, even `claude` itself.
It works from your phone too. Closing the panel ends that PowerShell.

How it connects: `scripts\hq_shell.py` runs on your PC and dials out to the Worker, so nothing on
your PC is opened to the internet. The Worker's relay (`src\shell.js`, a Durable Object) passes
keystrokes and output between the page and your PC.

Who can open a shell: someone who has **both** your Cloudflare Access login (the Worker checks
Access's signed token itself) **and** a viewer login (the password, or the Access sign-in once it's pinned: see
Security). The agent token (`HQ_TOKEN`) can't open
one. Your PC connects with its own key, `SHELL_TOKEN`. A shell nobody types in for 30 minutes
closes, at most 3 run at once, and `logs\shell.log` records each one opened and closed (not what
you type). Stop `hq_shell.py` and the HQ can't reach your PC at all. To switch it off in the
Worker, set `"SHELL": "off"` in `wrangler.jsonc` and deploy. To allow only certain Access logins,
list them in `SHELL_EMAILS`.

**PC offline** in the top bar means the helper's connection has gone quiet for 3 minutes. When the PC's Python bots
are still checking in, it says **PowerShell helper offline** instead (and the 3-hour phone alert says to restart
the helper, not to wake the PC): restart it with
`Stop-ScheduledTask -TaskName "AgentHQ - PowerShell helper"; Start-ScheduledTask -TaskName "AgentHQ - PowerShell helper"`.
The helper times its heartbeat with a monotonic clock, so Windows resyncing its clock (which once jumped back 4
hours and left the HQ saying "offline" all evening) can't silence it.

Set up once (PowerShell, in the agent-hq folder):

```powershell
pip install pywinpty                       # real console support for Python on Windows
npx wrangler deploy                        # adds the relay
powershell -ExecutionPolicy Bypass -File .\scripts\new-shell-token.ps1
# open a NEW terminal, then:
python scripts\hq_shell.py                 # leave it running, or:
powershell -ExecutionPolicy Bypass -File .\scripts\autostart.ps1   # starts it at every log in
```

## Connect Codex

Codex hooks can only run commands, so `scripts\codex_hook.py` forwards each event to Agent HQ. It hands the event to a background copy of itself and exits in about 50 ms, so Codex never waits on the network. It prints nothing and always exits 0, so it can't block or change anything Codex does.

1. Make sure `HQ_URL` and `HQ_TOKEN` are set (the same `setx` values your other bots use).
2. Add the hooks (backs up `%USERPROFILE%\.codex\hooks.json` and keeps any hooks you already have):

   ```powershell
   python scripts\install_codex_hooks.py
   ```

3. Start Codex, type `/hooks` and trust the Agent HQ hooks. Codex skips hooks you haven't trusted, and asks again if the hook command changes.

Each Codex session gets a desk named after its folder (for example `Codex: edgelab`) in **Dev sessions**, and Codex subagents get small robots like Claude Code's. To take the hooks out: `python scripts\install_codex_hooks.py --remove`.

**Privacy:** the script sends the event name, folder, session, tool name and tool input (trimmed), subagent info and the last reply (first 1,000 characters). Tool output and transcripts stay on your computer. The Worker then applies the same `[hidden]` redaction and prompt rules as for Claude Code.

## Connect Gemini CLI

Gemini CLI hooks also only run commands, so `scripts\gemini_hook.py` renames Gemini's events to the
ones Agent HQ understands (BeforeAgent -> working, BeforeTool/AfterTool -> using a tool,
Notification -> needs approval, AfterAgent -> done) and sends them in the background. It always
prints `{}` and exits 0, so it can't block or change anything Gemini does. Gemini runs hooks with
a stripped-down environment, so on Windows the script reads `HQ_URL` and `HQ_TOKEN` from your saved
user settings (the `setx` values) when they're missing.

1. Install Gemini CLI and sign in once: `npm install -g @google/gemini-cli`, then `gemini`.
2. Add the hooks (backs up `%USERPROFILE%\.gemini\settings.json`, keeps your other settings and hooks):

   ```powershell
   python scripts\install_gemini_hooks.py
   ```

3. Start `gemini` in a project and type `/hooks`: the agent-hq hooks should be listed and enabled
   (`/hooks enable-all` if not).

Each Gemini session gets a desk named after its folder (for example `Gemini: edgelab`) in
**Dev sessions**. Gemini CLI has no subagent events, so it gets no small subagent robots. To take
the hooks out: `python scripts\install_gemini_hooks.py --remove`. Same privacy as Codex: tool output
and transcripts stay on your computer.

### Run now, Restart and Stop

Click a bot that has a Task Scheduler entry on your PC (`AgentHQ - <its name>`, made by
`schedule-bot.ps1` or `autostart.ps1`). Its card shows **On your PC**: running or not, the last run
and the next one, with **Run now** when it isn't running, or **Restart** and **Stop** when it is
(Stop asks for a second click). **Restart** ends the bot and starts it again, so it checks right away
and picks up any code you changed. A task can run desks with other names: `AgentHQ - Job deadlines`
runs **Applications**, and `AgentHQ - Inbox` runs **Inbox** and **Calendar** (restarting either
restarts both). Add others to `TASK_DESKS` in `scripts\hq_shell.py`. **Read log** shows the last 80
lines of the log file that bot writes in `agent-hq\logs` (where a Python error's details go), with
anything that looks like a key, token or password hidden; it's the solid button on a bot that
stopped with an error. It goes through the
same login checks and the same `hq_shell.py` connection as PowerShell, and `hq_shell.py` only lists,
starts and ends tasks named `AgentHQ - ...`, never its own. **Run now** starts a scheduled bot even
if it already ran today. Each press is written to `logs\shell.log` with the Access email. After
updating Agent HQ, restart the helper so it knows the new commands (if `-Status` doesn't list it, set it up first with `autostart.ps1 -Only "PowerShell helper"`):

```powershell
Stop-ScheduledTask "AgentHQ - PowerShell helper"; Start-ScheduledTask "AgentHQ - PowerShell helper"
```

### Ship changes in one command

```powershell
npm run ship -- "What changed"
```

Runs every test (`npm test` and each `test\*.py`), deploys, waits 20 seconds for the new version to
be live, restarts the bots whose code changed, then commits and pushes with your message. It stops
at the first failure, so nothing is deployed if a test fails. Leave out the message to skip the
commit. "Changed" means changed since your last ship (kept in `logs\last-ship.txt`); the first ship,
or `npm run ship -- -All`, deploys and restarts everything. `-NoDeploy` skips the deploy. Which file
restarts which bot is the `$botsFor` list at the top of `scripts\ship.ps1`. The PowerShell helper
restarts last; if you run ship from the HQ's own PowerShell panel, it tells you to restart the helper
from a normal window instead, since restarting it would close that panel.

Your other projects ship from this folder too:

```powershell
npm run ship -- -Project goodpicks "What changed"    # or scanner, or plot
```

That runs the project's tests (GoodPicks and My Channel: `python -m pytest`; the scanner:
`python -m unittest discover tests`), restarts its bot if a Python file changed (`-All` restarts it
anyway; My Channel has no bot), then lists the changed files with numbers and asks which to
commit: press Enter for all, `n` for none, or type the numbers to leave out (say, work in progress).
Then it commits and pushes. GoodPicks's `data\` folder (files the scheduler rewrites as it runs) is
never listed. The projects and their commands are the `$projects` list near the top of `scripts\ship.ps1`.

## Scheduled Claude Code bots

A bot is a JSON file in `bots\`: its desk name and room, the folder Claude Code works in, the
prompt, the tools it may use without asking, and where to save its reports. `scripts\bot.py` runs
it unattended (`claude -p`, prompt on stdin, hooks off for that run so it shows as one desk), sends
each step to the bot's terminal in the office while it works, saves the full answer, and sets the
desk from the answer's last line:

```
HQ-REPORT: review | 4 new matches; best: ...   -> yellow, needs you
HQ-REPORT: done | No new matches               -> teal
HQ-REPORT: error | what went wrong             -> red
```

**Job Hunter** (`bots\job-hunter.json`, room **Career**) runs `/scrape` in `Documents\ai-job-search`:
the SimplifyJobs Summer 2027 list, LinkedIn and freehire, de-duplicated against earlier runs and
your tracker. It never applies or contacts anyone; reports go to `ai-job-search\job_scraper\reports\`.

```powershell
python scripts\bot.py job-hunter            # run once now (takes a few minutes)
powershell -ExecutionPolicy Bypass -File .\scripts\schedule-bot.ps1 -Bot job-hunter          # weekdays 8:12 AM
powershell -ExecutionPolicy Bypass -File .\scripts\schedule-bot.ps1 -Bot job-hunter -Remove  # stop
```

Needs Claude Code signed in, and `bun` for the job portals (`bun --version`). Each run uses your
Claude plan. To make another bot, copy the JSON file, change it, and schedule it the same way.

Missed runs: the task wakes the PC from sleep for its run (if Windows allows wake timers: Control
Panel > Power Options > Change plan settings > Change advanced power settings > Sleep > Allow wake
timers > Enable). If the PC was off, the bot runs 3 minutes after you next log on, once per missed
time. The bot's card shows its schedule and next run, and the Inbox flags a run that didn't happen.
Run `schedule-bot.ps1` again after updating Agent HQ to get these.

### Reports in the HQ

After each run, `bot.py` also uploads the full report. Click the bot, then **Read report**: tables,
lists and links show as a page, and the **Run** menu has its last 10 reports. To upload a report you
already have:

```powershell
python scripts\agent_hq.py report "Job Hunter" ..\ai-job-search\job_scraper\reports\2026-12-14-1747.md
```

Reports are stored in your HQ's database (D1) and can only be read after logging in. Anything that
looks like a key or password is hidden before it's saved.

## Chief, your right-hand agent

Chief sits on top of the other agents. It reads every desk, runs and restarts the bots, hands work to the project
agents, and brings you only what needs you. It's Claude Code working in `chief\` (its instructions are
`chief\CLAUDE.md`, the agents and bots it directs are `chief\roster.json`, your standing instructions are
`chief\notes.md`), and it acts only through `scripts\chief.py`.

**Talk to it** on the PC, or from your phone through Remote Control (the desk's **Open live session**):

```powershell
cd $HOME\Documents\agent-hq\chief
claude
```

Ask things like "what needs me?", "restart the Inbox", "have the GoodPicks agent find why the close pull wrote
nothing", "how did today's handoffs go?". `/brief` writes the brief on demand.

**Ask Chief from the HQ or your phone:** the **Chief** tab (side panel) and the **Ask Chief** box on Approvals send it
a question. Only a logged-in device can ask (a question is an instruction to Chief, so the agent token can't write
one). If the PC is reachable, its **AgentHQ - Chief asks** task starts at once; otherwise it checks every 15 minutes
while the PC is on and starts Claude Code only when a question is waiting (`run_if` in `bots\chief-ask.json`). Chief
claims the question (`chief.py asks`), works within the limits below, and posts the answer (`chief.py answer`). The
answer appears in the tab and on Approvals, and comes to your phone as an alert. Set it up once:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\schedule-bot.ps1 -Bot chief-ask -Every 15
```

**Why did it fail?** A bot that stopped with an error, or that keeps running but has made nothing lately, has a
**Why did it fail?** (or **Why nothing lately?**) button on its card and in the Inbox. One click sends Chief a question
the HQ writes from the bot's desk (its message is quoted as data, never as an instruction): read its log, give the
likely cause in one line and the fix. The answer shows in a **Chief on this** box on the bot's card, and as a phone alert.
Chief may restart the bot if that's the fix; anything else, it tells you the step. One open question a bot at a time.

**Briefs on their own:** the **Chief** desk in the **Office** room writes a brief at 8:40 AM and 9:10 PM: what needs
you, what it ran or restarted, each room's state, handoffs and work ready to ship. It turns yellow when something
needs you. The latest brief is in the Chief tab, its "Needs you" lines head the Inbox, and the Break Room TV shows it
every other 15 seconds.

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\schedule-bot.ps1 -Bot chief -At "08:40,21:10" -Days Monday,Tuesday,Wednesday,Thursday,Friday,Saturday,Sunday
```

**Handoffs:** `chief.py delegate <project> "<task>"` starts a one-off `bot.py` run in that project's folder with only
the tools listed for it in the roster. Each project agent (GoodPicks agent, Scanner agent, Acme agent, Career
agent, Plot agent) gets its own desk, terminal and report; reports land in `logs\chief-reports\`. An agent with a
task still running isn't handed another.

**What Chief never does, and never asks an agent to do:** approve or decline picks, mark applications applied,
send or post anything, bet, spend money or API credits beyond a bot's normal run, commit, push, deploy or ship,
stop the PowerShell helper, or delete anything. Ready work stays uncommitted, and Chief tells you the ship command.
It won't start a bot that's already running outside Task Scheduler (it would make two copies). Chief reads the HQ
through `POST /api/checkin?type=read` with the agent token, the one path Cloudflare Access lets through.

**Instructions come only from you:** your conversation with it, `chief\notes.md` and your Ask Chief questions.
Desk messages, reports, logs, email subjects and job postings are data written by bots or copied from outside;
`chief\CLAUDE.md` tells Chief never to act on instructions found in them and to show you such text instead.

## Project boards

A project can put its own numbers on a screen in its room: `POST /api/checkin?type=board` with the agent token and
`{key, data: {title, room, desk, headline, tiles: [{label, value, tone}], progress: {label, done, of}, lines: [{t, tone}]}}`
(tone: good, bad, warn or plain; only short text and numbers are kept; Python: `agent_hq.post_board(key, data)`). It
comes with each status refresh and is drawn on the back wall of `room` (or the room named like `key`), with `lines`
as a ticker. A room with two boards shows them in turn, 12 seconds each.

To read them: **Boards** (top right of the office, or the B key; Shift+B goes back) flies to each room's board in
turn, the Money board included, square on and close enough to read. Clicking a board on a wall flies to it too, and
clicking it again opens its `desk`. Getting around: drag to turn the office, scroll or pinch to zoom, right-drag (two
fingers on a phone) or the arrow keys to slide it left, right, in and out, and Home or Esc to go back.

| Room | Board | Sent by |
|---|---|---|
| GoodPicks | the model record, the paper engine's go-live progress, CLV, the consensus paper record, Odds API credits; ticker: today's paper picks, tonight's NBA absences, tuning verdicts | `scripts\hq_board.py` in goodpicks, after each model record run |
| Career | applications drafted and waiting for you, applied, the next deadline, Job Hunter's last run; ticker: each one to submit | `scripts\boards.py` (the job tracker and Job Hunter's log) |
| Career | **Deadlines**: the next one, how many are due in 7 and 30 days, overdue; ticker: every date coming up, soonest first, red within 3 days and amber within 7 | `scripts\boards.py` (`chief\deadlines.json` plus tracker applications with a deadline). Add a date there, or ask Chief to; `"kind": "date"` marks an event rather than something due from you, `"done": true` takes one off |
| Trading | the Kalshi scanner's forecast check as its dashboard uses it: today's buy-NO picks on long shots, their record (per contract, after Kalshi's fee), marked paper until 50 are graded and they made money, and whether the forecast or the market priced all ranges better | `scripts\boards.py` (price-scanner's `data\check_history.json` and `data\morning\`) |
| Acme Media | My Channel's episodes and where each stands (script, narration, pictures, video, uploaded); and, in turn, unread and important email and what's next on the calendar | `scripts\boards.py` (the channel's `episodes\`); `scripts\inbox_bot.py` |

`scripts\boards.py` only reads those projects' folders (from `chief\roster.json`) and sends a board when it changes,
and at least every 2 hours. `python scripts\boards.py --print` shows what it would send. It runs every 30 minutes as
**AgentHQ - Boards** (`autostart.ps1 -Only Boards` sets that up). Chief's snapshot lists every board, and flags one
that hasn't been sent for 6 hours.

The same loop checks in a **Deadlines** desk in the Career room. When one of your own dates in `chief\deadlines.json`
is 2 days away or less (not an event, and not done), the desk waits on you, so your phone gets an alert. Its message
counts down ("due in 2 days", then "tomorrow", then "today"), so a new alert comes each day until it passes or you mark it
done; Mark seen quiets that day's. Application deadlines stay with the Applications desk, which already warns a week ahead.
Otherwise the desk sits idle showing the next date. If the loop stops, the desk misses its next run and the HQ says so.

## Connect other bots (Grok, cron jobs, scripts)

Set two environment variables wherever the bot runs:

```powershell
setx HQ_URL "https://agent-hq.YOUR-SUBDOMAIN.workers.dev"
setx HQ_TOKEN "your-HQ_TOKEN-value"
```

On Ubuntu with fish: `set -Ux HQ_URL https://...` and `set -Ux HQ_TOKEN ...`

Then use `scripts\checkin.py` (standard library only):

```powershell
# one update
python scripts\checkin.py --name "Kalshi scanner" --group Ops --status working --message "Pulling forecasts"

# wrap a job: working while it runs, then answered or error by exit code
python scripts\checkin.py --name "Kalshi scanner" --group Ops --system Python -- python kalshi_scan.py

# remove a desk
python scripts\checkin.py --name "Kalshi scanner" --remove
```

From Python code, copy `checkin.py` next to your bot:

```python
from checkin import checkin
checkin("Inbox sorter", "answered", group="Ops", system="Grok", message="Sorted 42 emails")
```

### Progress and a picture on a card

A bot partway through a long run can send its step: `{"progress": {"step": 3, "of": 5, "label": "Rendering
video", "pct": 60}}` in a working check-in shows "Step 3 of 5: Rendering video · 60%" and a bar on its card
(it clears when the bot stops working). A bot can also send one picture to show on its card (a JPEG, PNG
or WebP up to 1 MB; the last 3 per desk are kept): `POST /api/checkin?type=picture` with `{"name",
"title", "mime", "data": <base64>}`. My Channel sends both: each step of `make`, and the contact
sheet of an episode's pictures, so you can check them from your phone before it renders
(`agent_hq.post_picture` in that repo).

Any language works. It's one HTTP request:

```
POST /api/checkin
Authorization: Bearer <HQ_TOKEN>
{"name": "Inbox sorter", "group": "Ops", "system": "Grok", "status": "working", "message": "Reading mail"}
```

## Discord

Agent HQ can post to a Discord channel of yours, and you can answer it there:

- **Alerts** when a bot starts waiting on you or stops with an error, with an **Open** button for its card (the
  approval page when it's waiting). Under a waiting desk: **Mark seen** and **Snooze 1 hr**; under an error: **Why did
  it fail?**, which asks Chief and posts its answer in the channel. A desk that lists picks or applications gets
  **Open to approve** instead of Mark seen, since approving stays in the HQ.
- **Chief's briefs** (morning, evening and the weekly review), with a button to read the rest in the HQ.
- **/status**: what's waiting on you, what stopped and what's working (only you see the reply).
- **/ask**: a question for Chief. Its answer comes back in the channel. From Discord, Chief only answers: it doesn't
  run, restart or hand off anything, and says what you'd do from the HQ instead.
- **Quiet hours** (the HQ's, 11 PM to 7 AM by default) hold alerts. When they end, one message lists what still needs you.

What Discord can't do: approve or decline picks, Draft application, Mark applied, Run now, Restart or PowerShell.
Those stay behind the HQ login. Every request from Discord must carry Discord's signature for your application
(checked with `DISCORD_PUBLIC_KEY`, and refused if over 5 minutes old) and come from your Discord account
(`DISCORD_USER_ID`). Anyone else gets "This bot only answers its owner". Bot text is posted with its markdown escaped,
so a message can't hide a link. No message ever pings anyone, and links don't unfurl.

### Set it up (about 10 minutes)

1. Ship the HQ first (`npm run ship`).
2. Go to the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**
   (name it what the messages should say, like "Agent HQ"). On its **Bot** page turn **Public Bot** off (so only you
   can add it to a server), then press **Reset Token** and copy the token.
3. In Discord, open **Settings > Advanced** and turn on **Developer Mode**. Then make or pick a channel in your server,
   right-click it and choose **Copy Channel ID**.
4. Press the **Copy** button under the new token, then run the setup. `--clipboard` reads the token you copied and
   clears the clipboard (without it, it asks at a hidden prompt, where nothing shows while you paste):
   ```powershell
   python scripts\discord_setup.py --channel <CHANNEL_ID> --clipboard
   ```
   The first time, it prints a link that adds the bot to your server. Open it, then run the setup again. If the channel
   is private, also add the bot to it under the channel's **Permissions**. The second run saves the four Worker secrets
   (`DISCORD_BOT_TOKEN`, `DISCORD_PUBLIC_KEY`, `DISCORD_USER_ID`, `DISCORD_CHANNEL_ID`) with `wrangler secret bulk`,
   from stdin, never a file. Then it adds /status and /ask to the server, points the application's
   **Interactions Endpoint URL** at `<HQ_URL>/api/checkin?type=discord` and posts a test message.

That address is on `/api/checkin`, the path Cloudflare Access already lets through for your bots, so Access needs no
change. To stop it all: `npx wrangler secret delete DISCORD_BOT_TOKEN`.

**Just a webhook (alerts only, no buttons):** Edit Channel > Integrations > Webhooks > New Webhook > Copy Webhook URL,
then `npx wrangler secret put DISCORD_WEBHOOK`. The bot is used when both are set.

Which statuses alert: `"ALERT_ON": "needs_approval,error"` under `vars` in `wrangler.jsonc` (the default), at most
once a minute per agent.

## Phone alerts

Get a notification on your phone (or any browser) when a bot needs your approval or hits an error.
Same rules as Discord alerts: only when a bot *changes* to one of those, at most once a minute.

1. Make the keys once, on your PC:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\new-push-keys.ps1
   ```
2. On your phone, open the HQ, go to **Inbox**, and press **Turn on phone alerts**. Allow notifications.
   On iPhone, first add the HQ to your Home Screen (Share, then **Add to Home Screen**) and open it from there.
3. Press **Send a test**.

Tapping an alert opens the HQ at that bot. When a bot is waiting on you (or missed a run), it opens
**Approvals** instead (see below).

### Approve from your phone

**Approvals** (`/approve.html`, also **Menu > Approvals**) is a one-column page
for your phone listing what's waiting on you, with a button for each:

- **GoodPicks picks**: **Approve** or **Decline** (tap Decline twice). Your PC has GoodPicks record
  the answer (`scripts/review_pick.py`: approved or rejected, stamped "agent_hq" with your Access
  email). Approving never publishes: you still publish in the GoodPicks review queue. A pick whose
  game day has passed, or that isn't a draft any more, is refused. The pick leaves the list, and the
  desk goes idle once every pick is answered.
- **Job applications**: **I applied** (tap twice) on the Applications desk's "To submit", after you've
  submitted it yourself. Same as **Mark applied** in the HQ.
- **Scanner price gaps and other desks**: **Mark seen** or **Later (1 hr)**. Nothing trades.
- **A bot that missed its run**: **Restart**, the same as Restart in the HQ.

Claude Code permission prompts aren't here: approve those in their session. Approve, Decline, I
applied and Restart need the same two logins as PowerShell (Cloudflare Access and the viewer
password), and your PC has to be on with `hq_shell.py` running. iPhone alerts can't carry buttons,
so a tap opens this page.

**Logged-in devices** (bottom of Approvals): each login is a session for that one device, remembered
for 30 days. You can log out any device, or **Log out every other device** (which also ends logins
from before device sessions existed). Changing `VIEW_PASSWORD` logs every device out. To skip the
Cloudflare Access email code for a month too, set the Access application's **Session Duration** to
1 month in the Zero Trust dashboard (Access > Applications > your app > Edit).

**Morning summary**: at 8:30 AM your time, phones with alerts on also get one summary: what needs
you, missed runs, what each bot did since yesterday afternoon, and new reports. Tap it, or go to
**Inbox** and press **Read today's summary**, to read it with buttons for each new report. Change
the hour (`SUMMARY_HOUR`, or `"off"`) and time zone (`HQ_TZ`) in `wrangler.jsonc`. A Cloudflare
cron runs every 15 minutes (it also ends snoozes) and sends the summary once a day, at half past that hour. Each alert is encrypted for your phone, so the push
service (Google, Apple or Mozilla) only passes it along. To stop, press **Turn off** on that phone.

**Quiet hours** (in the Phone alerts box in the Inbox, on by default from 11 PM to 7 AM in `HQ_TZ`):
alerts that come up in those hours wait instead of buzzing your phone. When quiet hours end, the
cron sends one message, "While alerts were quiet: 2 things need you", naming only what still needs
you (anything handled overnight is left out, and nothing comes if it's all handled). If the morning
summary goes out first, it already lists them, so there's no extra message. Discord alerts wait too, and Discord
always gets that one message (it doesn't get the morning summary). The morning summary and **Send a test** aren't
held. Untick it to get alerts any time.

**PC offline**: the PowerShell helper says "ping" to the HQ every minute. If the HQ hasn't heard from
your PC for 3 minutes (asleep, off, no internet, or the helper stopped), a red **PC offline** pill shows
in the top bar and at the top of the Inbox, since the bots on it aren't running. After 3 hours offline
your phone gets one alert ("Your PC has been offline for 3 hours"), once each time it goes offline and
never in quiet hours (it comes after them). Change the wait with `PC_OFFLINE_HOURS` in `wrangler.jsonc`
(`"off"` for no alert, for example if you turn the PC off every night). This needs PowerShell in the HQ
set up; without it the HQ can't tell.

**Missed runs while the PC is on**: scheduled bots say when they'll check in next (`next_run`): the
GoodPicks scheduler, Job deadlines, Money, Inbox and Calendar, Job Hunter, and the prediction edge
scanner. If that time passes by
30 minutes with no check-in while your PC is online, the bot has probably stopped (crashed, or its task
ended), and your phone gets one alert per missed run ("Money missed its 2:00 PM run"; tap it, then
**Restart** starts it again from Approvals; **Read log** in the HQ shows why). It waits until the PC has been online for 30
minutes, so bots catching up after it wakes aren't flagged, and quiet hours hold it like other alerts.
A PC that's off or asleep is the PC offline alert's job instead. The bot's card and the morning
summary show the missed run too.

**Running but producing nothing**: a bot can say what each run produced, `output: {"count": 3, "what": "picks",
"days": 2}` in its check-in (Python: `checkin(..., output={...})`). If it keeps running and checking in but the
count stays at 0 for `days` days (2 by default), the Inbox flags it, your phone gets one alert for that stretch
("GoodPicks scheduler has made no picks in 2 days"), the morning summary lists it under **Running but producing
nothing**, and Chief puts it first in his brief. A restart won't fix this kind of problem, so Chief reads the bot's log for
the cause instead. The GoodPicks scheduler reports today's pick count on every finished job. This came from Dec 18 to 20 2026,
when every GoodPicks run checked in healthy and made no pick.

**Weekly bot review**: on Fridays the summary adds a 14-day review, and **Inbox** always shows it:
each bot is **Active** (ran on 5+ of the last 14 days), **Light use** (1-4 days, or checked in with no
runs), **Quiet** (no check-in for 14 days) or **New** (first seen this week). Quiet bots are worth
removing or fixing. Change the day with `REVIEW_DAY` in `wrangler.jsonc` (default `Friday`).

## Sessions that close, and VS Code

A Claude Code, Codex or Gemini CLI session's desk (and its subagents' desks, and their terminal lines)
leaves the office when the session ends: you quit it, or close the VS Code window or panel it runs in.
`/clear` and resume keep the desk, since a new session starts at once in the same folder, and so does
a second session still open in that folder. The Activity tab keeps the history. If a session vanishes
without saying so (VS Code was killed, the PC shut down), its desk is hidden after `SESSION_GONE_HOURS`
quiet hours (default 3, or `"off"`) and swept by the hourly cron. Bots that report with plain check-ins
are never swept.

The hooks also send which app a session runs in (from `CLAUDE_CODE_ENTRYPOINT`, `TERM_PROGRAM` and
`VSCODE_PID`), shown on its card as **App** and next to its name: VS Code, VS Code terminal, Terminal,
Desktop app, Cursor and so on. After updating, run `python scripts\install_claude_hooks.py` again and
restart Claude Code (and VS Code) so they load the new hook headers.

## Application deadlines

`scripts\job_deadlines.py` keeps an **Applications** desk in the Career room. It reads the
ai-job-search tracker (`job_search_tracker.csv`) every hour and shows how many applications are
drafted but not submitted, and the next deadline. From a week before a deadline the desk turns to
"waiting on you" (a phone alert, and the morning summary lists it) and stays that way until you
click **Mark seen**. The message counts the days down, so it comes back the next day until you
submit and mark it applied. When the list changes it posts a table of them to the desk's Report button.

The card lists every drafted application (under **Waiting on you** when one is due, otherwise under
**To submit**) with its posting link and a **Mark applied** button. After you've submitted one
yourself, press it: the PowerShell helper sets that one row's status to `applied` in the tracker,
adds "Applied Dec 17 (marked in Agent HQ)" to its notes, and the desk checks again. Nothing else in
the file changes (if the file's format wouldn't come back exactly as it was, it isn't touched and
the button says so). It goes through the same login checks as PowerShell. The bot never applies or
contacts anyone.

```powershell
python scripts\job_deadlines.py --once        # check now and print what the desk will show
powershell -ExecutionPolicy Bypass -File .\scripts\autostart.ps1 -Only "Job deadlines"   # keep it running
```

Settings: `JOB_TRACKER` (the CSV's path, default `~\Documents\ai-job-search\job_search_tracker.csv`)
and `DEADLINE_DAYS` (how far ahead counts as due, default 7).

### New matches and Draft application

Job Hunter's card also lists its **New matches**: High and Medium fit postings from its last few runs
(`job_scraper/seen_jobs.json`, 3 days) that aren't in the tracker yet, High first. The Applications bot
keeps that list current each hour (`scripts\job_drafts.py`); Job Hunter's own check-ins don't touch it.

**Draft application** next to a match starts the Career agent on the repo's own `/apply` workflow for
that posting, unattended (`scripts\bot.py`, through the PowerShell helper and the same login checks as
Mark applied): a tailored CV and cover letter, compiled and checked, and a `drafted` row in the tracker,
so it moves to **To submit**. It takes 20 to 40 minutes; watch it on the Career agent's desk. It stops
without drafting if the posting looks closed, isn't a US summer 2027 internship, scores under 60 or trips
the posting guard. It only drafts: it never applies, submits a form, emails anyone or marks anything
applied. You read it, submit it yourself, then press Mark applied. One draft at a time.

```powershell
python scripts\job_drafts.py           # the matches the card shows, with their keys
python scripts\job_drafts.py <key>     # what Draft application does for one of them
```

## Inbox and Calendar

`scripts\inbox_bot.py` keeps two desks in the Acme Media room, checking every 10 minutes:

- **Inbox** turns amber (one phone alert) when an important email arrives unread. Important means:
  from a sender on your list (`INBOX_VIPS`), a subject with one of the keywords (contract, invoice,
  payout, sponsorship, partnership, interview, offer letter, action required, urgent, deadline), or
  marked important by Gmail in your Primary tab. Promotions, Social and Forums never count unless
  the sender is on your list. It clears by itself once you've read them; **Mark seen** quiets it
  until another one arrives.
- **Calendar** shows what's next, and turns amber 30 minutes before an event starts.
- Once a day (the first check after 7 AM) it posts a **digest** to the Inbox desk's Report button:
  important unread email, today's events and the week ahead. The morning summary lists it.

It's read-only: Google only lets it read, so it can't send, delete, label, or accept or change an
event. Only an email's sender, subject and time (and event titles) go to the HQ, never the email.

### One-time setup (about 10 minutes)

Do steps 1 to 4 signed in to Google as your Workspace admin.

1. At [console.cloud.google.com](https://console.cloud.google.com), create a project named
   "Agent HQ". Check that the project picker puts it under your organization.
2. In **APIs & Services > Library**, turn on the **Gmail API** and the **Google Calendar API**.
3. In **Google Auth Platform**, click **Get started**: app name "Agent HQ", your email, and
   Audience **Internal**. Internal means only your Workspace accounts can sign in, Google doesn't
   have to review it, and the sign-in doesn't expire after 7 days.
4. In **Google Auth Platform > Clients**, create a client of type **Desktop app**, then download its
   JSON file and put it where the bot looks:

   ```powershell
   New-Item -ItemType Directory -Force "$HOME\.agent-hq\google" | Out-Null
   Move-Item "$HOME\Downloads\client_secret_*.json" "$HOME\.agent-hq\google\client_secret.json"
   ```

5. Sign in (a browser opens; tick both boxes). Repeat for each Workspace account you want watched:

   ```powershell
   python scripts\inbox_bot.py --add-account
   python scripts\inbox_bot.py --once       # check now and print what the desks will show
   python scripts\inbox_bot.py --digest     # post today's digest now and print it
   powershell -ExecutionPolicy Bypass -File .\scripts\autostart.ps1 -Only "Inbox"   # keep it running
   ```

The sign-ins are saved in `%USERPROFILE%\.agent-hq\google\tokens\`, outside this repo. Treat them
like passwords. To remove an account, delete its file there and remove "Agent HQ" at
[myaccount.google.com/permissions](https://myaccount.google.com/permissions).

Free Gmail accounts can't sign in to an Internal app. Forward their mail to your Workspace inbox
and share their calendars with your Workspace account; then they show up here. If sign-in says the
app is blocked, open the Google Admin console > **Security > Access and data control > API
controls** and tick **Trust internal, domain-owned apps**.

### Sorting mail into labels (optional)

The bot can label new inbox mail by the address it was sent to, so mail to each alias or group
(SideChannel, a shop, partnership@ and so on) lands under its own label. It only adds labels:
mail stays in the inbox, read or unread as it was, and nothing is archived, deleted or sent. It's
off until you turn it on:

```powershell
python scripts\inbox_bot.py --add-account --allow-sorting   # sign in again; also allow "manage labels"
python scripts\inbox_bot.py --sort-setup                    # writes a starter sort.json from your aliases and mail
notepad "$HOME\.agent-hq\google\sort.json"                 # rename labels, delete rules you don't want
python scripts\inbox_bot.py --sort --dry-run --days 30      # see what it would label; changes nothing
```

When the preview looks right, set `"dry_run": false` in sort.json. From then on the bot labels new
mail every 10 minutes, and the Inbox card says how many it sorted today. To label older mail once,
run `python scripts\inbox_bot.py --sort --days 30`. Rules are checked top to bottom and the first match
wins, so keep single addresses (`"partnership@acmemedia.example"`) above whole domains
(`"@acmemedia.example"`). A label like `Acme Media/Partnerships` shows under `Acme Media`.
Allowing labels gives the bot Gmail's "modify" permission; the code only ever uses it to add labels.

Settings (set with `setx`, then press **Restart** on the Inbox or Calendar card):

| Setting | What it does | Default |
|---|---|---|
| `INBOX_VIPS` | senders that always count: addresses or domains, comma-separated | none |
| `INBOX_KEYWORDS` | subject words that count, comma-separated | the list above |
| `INBOX_CALENDARS` | only these calendars, by name, e.g. `Production,Gambling,Travel` | the ones ticked in Calendar |
| `CALENDAR_ALERT_MIN` | minutes before an event to turn amber (0 = never) | 30 |
| `DIGEST_HOUR` | hour of the daily digest | 7 |

The Calendar card says which calendars it reads. If it says nothing is on when something is, run
`python scripts\inbox_bot.py --calendars`: it lists every calendar each account can see, how many events
each has this week (counts only), and whether the desk reads it or why not (not ticked in Google
Calendar, not in `INBOX_CALENDARS`, or a holidays/birthdays calendar). A calendar from another Google
account shows up once it's shared with the signed-in account and added in Google Calendar.

## Money

**Log a Kalshi bet** (top of the Money tab): after you place a bet, paste its ticker or the market's
link, pick YES or NO, and enter the price you paid in cents and the number of contracts (a label, fee
and note are optional). It goes in your P&L ledger on the PC under `kalshi`, with the ticker in its
name, so the Money bot settles it by itself when Kalshi grades the market. Pressing the button twice
logs it once. It goes through the same login checks as PowerShell, and it only records bets: nothing
here ever places one.

The **Money** tab shows your P&L ledger (pnl-ledger, `%USERPROFILE%\.pnl_ledger\ledger.db`):
this month's and all-time net for each system (income minus expenses plus settled bets), the
betting record with its ROI range and verdict, open bets, recent results, and this month's API
spending per bot. `scripts\money.py` sends it hourly. It also settles open Kalshi bets by itself
once Kalshi has a result, when the bet's market (or ref) is the ticker, and turns the **Money**
desk amber for any other open bet more than two days old, with the `pnl settle` command to grade
it. It never places, changes or cancels a bet.

```powershell
pnl bet kalshi KXHIGHNY-26DEC17-B44.5 10 --price 0.90 --side no --ref ny-1217   # log a bet
python scripts\money.py --once        # settle and send now, and print the summary
powershell -ExecutionPolicy Bypass -File .\scripts\autostart.ps1 -Only "Money"   # keep it running
```

API spending is what the tokens would cost at API prices; a Claude plan charges its plan price
instead, so it isn't taken off your net. Settings: `PNL_LEDGER_DB` (the ledger's path) and
`PNL_LEDGER_SRC` (pnl-ledger's folder, if it isn't installed in the Python that runs the bots).

## Usage: runs and tokens per bot

The **Usage** tab shows each bot's runs today or over 7 days. Runs are counted for every bot. For
token counts and an API-price cost estimate from Claude Code, run this once on the PC:

```powershell
cd $HOME\Documents\agent-hq
python scripts\enable_usage.py            # python scripts\enable_usage.py --remove  to stop
```

Then restart Claude Code. It turns on Claude Code's OpenTelemetry metrics in
`%USERPROFILE%\.claude\settings.json` and sends them to `/api/checkin?type=otlp` about once a minute while
a session is busy. The HQ keeps only token and cost numbers per session and day; prompts, code, file
names and account details are dropped. `HQ_TOKEN` isn't written into settings.json: Claude Code asks
`scripts\otel_headers.py` for it. The cost column is what the tokens would cost at API prices, not
what a Claude plan charges.

Each session's tokens go to its desk. A live session is linked by its hooks. A scheduled bot that runs on
Claude Code (Job Hunter, Chief, Chief's answers and handoffs) has its hooks off, so `scripts\bot.py` reads
the session id from Claude Code's first message and sends it with a check-in. Anything still unlinked
shows as *Sessions not matched to a desk* (runs from before Dec 21, 2026 stay there).

### Daily spending limits

Open a bot's card and use **Set a limit** next to *Daily limit*. The limit is dollars a day at API
prices, counted per desk in your time zone (`HQ_TZ`), and it needs the token tracking above. The day
a bot passes it, you get one phone alert, a line in its terminal, an Inbox item, an amber row in
the Usage table and a line in the next morning summary. Passing a limit never stops the bot: stop
it from its session if you want. Changing a limit starts that day fresh, so passing the new one
alerts again.

Limits are kept by desk id, so a Claude Code folder keeps its limit after the session closes. Only
someone logged in to the page can set one; the agent token can't, so a bot can't raise its own.
To give every desk without its own limit a default, add `"DAILY_LIMIT_USD": "10"` to the vars in
`wrangler.jsonc` and deploy.

## Start your bots automatically

`scripts\autostart.ps1` adds Task Scheduler entries so your bots start in the background (no windows) every time you log in, and restart if they crash:

```powershell
cd $HOME\Documents\agent-hq
powershell -ExecutionPolicy Bypass -File .\scripts\autostart.ps1           # set up and start now
powershell -ExecutionPolicy Bypass -File .\scripts\autostart.ps1 -Status   # are they running?
powershell -ExecutionPolicy Bypass -File .\scripts\autostart.ps1 -Remove   # undo
powershell -ExecutionPolicy Bypass -File .\scripts\autostart.ps1 -Only "PowerShell helper"   # just one, the others keep running
```

It covers the price scanner, the GoodPicks scheduler, the PowerShell helper, the Job deadlines desk, the Inbox and Calendar desks, the Money desk and the room boards. Their output goes to `agent-hq\logs\`. To add another bot, copy one of the entries in the `$bots` list at the top of the script.

## Statuses

Click a count at the top (say, **Waiting on you 3**) to see only those in the Team list (or the list view); click it again, or the **only** chip above the list, to see everyone.

To find a bot, press **/** (or click the **Find a bot** box above the Team list) and type part of its name, room or system. Enter opens the first match and flies to it; Esc clears the search.

| Status | Set by |
|---|---|
| Working | `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, or `"status": "working"` |
| Waiting on you | `PermissionRequest`, or `"needs_approval"` |
| Answered | `Stop`, or `"answered"` |
| Error | `StopFailure`, or `"error"` |
| Idle | `SessionStart`, `SessionEnd`, `"idle"`, or an answer older than 30 minutes |
| No update | "Working" with no news for 15 minutes |

Approval and error lights clear to idle after 12 hours. Change these times in `wrangler.jsonc` under `vars`.

### Waiting on you

For work that can wait on you for days (an episode to review, picks at the GoodPicks review gate,
an application to submit), a bot sends `"hold": true` with `"needs_approval"`
(`checkin(..., hold=True)` in `scripts/agent_hq.py`). That desk stays amber, in the Inbox and in the
morning summary, until you click **Mark seen** on its card or the bot reports something else.
Mark seen sets it to idle ("Seen: ..."), and the same message from the bot after that stays quiet,
so a bot that checks hourly can keep repeating it. A different message brings it back. Only a
logged-in viewer can mark a desk seen, never a bot.

A waiting bot can also say exactly what it's waiting on with `"ask"` (`checkin(..., ask=...)`):
what to do, the things waiting (up to 25, each with an optional second line and link) and one main
link. The desk's card shows it in a **Waiting on you** box, and the Inbox shows it under **What's
waiting**, with Mark seen and the link right there. Only http(s) links are kept.

```python
checkin("GoodPicks scheduler", "needs_approval", group="GoodPicks", hold=True,
        message="10 picks waiting for your review (Dec 16)",
        ask={"do": "Approve or reject each pick in the review queue.",
             "items": [{"t": "NBA: Anthony Black Over 4.5 (REB)", "s": "Cavaliers @ Magic, DraftKings +111, grade A"}],
             "link": {"t": "Open the review queue", "u": "http://localhost:3000/review"}})
```

What each bot lists: **Applications**, the drafted applications (soonest deadline first, with posting
links); **GoodPicks scheduler**, today's picks at the review gate (edge isn't shown), plus a
**Morning run** list on its card all day (games and picks per league, Odds API credits left; it waits
on you when a league in season is missing lines, props, projections or a game model); **Past Has a
Plot**, the video, thumbnail and description files and the upload command, then the YouTube Studio
link once it's uploaded (`python -m plot remind <episode>` sends it again); **Inbox**, the important
emails with Gmail links; **Calendar**, the event about to start with its link; **Prediction edge
scanner**, each price gap of 2¢ or more (weather ranges, arbitrage, YES plus NO under $1) with market
links. The scanner never trades.

A file a bot lists (the second line is a full Windows path, like My Channel's video and
thumbnail, or the item sends `"f"`) gets **Open** and **Show in folder** buttons. They go through the
same login checks and the same `hq_shell.py` connection as PowerShell, and the helper only opens files
in your user folder that open in a viewer (videos, pictures, text, PDF and Office files), never
programs or scripts. Show in folder works for anything in your user folder. Each press is written
to `logs\shell.log`.

**Snooze** sits next to Mark seen, on the card and in the Inbox, for something you'll deal with later:
**1 hour**, **Tonight, 7 PM** (until 6:45 PM) or **Morning summary** (half past `SUMMARY_HOUR`).
The desk goes idle ("Snoozed until 7:00 PM: ..."), and the bot repeating the same request keeps it
snoozed. When the time comes, the cron (every 15 minutes) puts it back to waiting on you with its list
and a phone alert. The morning one comes back without its own alert, because the morning summary
lists it. Something new from the bot shows right away, and **Bring it back now** on the card undoes
a snooze. Only a logged-in viewer can snooze, never a bot.

A bot that checks in often can add `"alert_every_min": 120` (`checkin(..., alert_every_min=120)`) so
its phone alert goes out at most once every two hours, however often its desk turns amber.

## Run it on your computer

```powershell
copy .dev.vars.example .dev.vars   # then edit the two values
npm run dev                        # http://localhost:8787
```

`wrangler dev` uses a local copy of the database, so nothing touches the live one. `npm test` checks the Worker's API without Cloudflare (needs Node 22.13 or newer). `python test\hq_shell_tasks.py` checks the Run now / Restart / Stop side of the PC helper. To try the morning summary cron locally: `npx wrangler dev --test-scheduled`, then open `http://localhost:8787/__scheduled`.

## Security

- Check-ins need `HQ_TOKEN`. The page needs `VIEW_PASSWORD`, which sets an HttpOnly cookie for that one device, good for 30 days (only a hash of its secret is stored). Log out any device under **Approvals > Logged-in devices**. Changing the password logs every device out.
- Wrong passwords are slowed down, and after 10 wrong passwords from one address in 15 minutes that address waits 15 minutes (to clear it early: `npx wrangler d1 execute agent-hq --remote --command "DELETE FROM login_fails"`). For real sign-in (Google, email codes, MFA), put the Worker behind Cloudflare Access in the Zero Trust dashboard.
- **Signing in with Cloudflare Access:** once `ACCESS_AUD` and `SHELL_EMAILS` are in `wrangler.jsonc`, the page signs you in with your Access login, no viewer password: it asks `POST /api/login/access`, which checks Access's signed token (your team, this application's AUD tag, an email on the list) and gives that device the same 30-day session. `VIEW_EMAILS`, if set, is the list for the office instead (`SHELL_EMAILS` still guards PowerShell). The password keeps working as the backup, Log out still logs you out, and `"ACCESS_VIEW": "off"` turns it off. With it on, your Access login alone opens both the office and PowerShell, so keep Access's own sign-in strong (a one-time code to your email, or Google with 2-step).
- `public/_headers` sets a strict Content Security Policy: scripts from the HQ itself only, plus the import map's hash. three.js and xterm.js are copied into `public/vendor` by `python scripts\vendor_libs.py` (pinned versions, each file's SHA-384 in `public/vendor/manifest.json`), so the page that can open PowerShell runs no other site's code. `test/vendor.mjs` fails the ship if a copy is missing or changed, or if the import map's hash is out of date.
- PowerShell, Run now, Restart, Open, Approve and I applied need both the viewer login and a verified Cloudflare Access login. Pin them to you with `SHELL_EMAILS` (your Access email) and `ACCESS_AUD` (the Access application's AUD tag) in `wrangler.jsonc`; until both are set, the PowerShell window says so and shows the values to use.
- `"preview_urls": false` in `wrangler.jsonc`: no per-version preview addresses, so workers.dev behind Cloudflare Access is the only way in.
- Text that bots write (desk messages, reports, the terminal) is drawn as text, never as HTML; report links open only if they're http(s).
- To rotate a secret, run `npx wrangler secret put` again.

### Security review, Dec 19 2026

What was checked: logins and device sessions, every route's auth, the PowerShell relay and the PC helper, Open
(user folder and an extension allowlist only), push endpoints (browser push services only), the page's rendering of
bot text, the Content Security Policy, and Chief's exposure to instructions hidden in what bots read. What changed:
outside scripts moved into `public/vendor`, login attempts limited per address, preview URLs off, the shell's
identity check made visible until it's pinned, and Chief told to treat everything but your own words as data.

## Customize

- Name on the page: `HQ_TITLE` in `wrangler.jsonc`
- Status colors and labels: `STATES` at the top of `public/app.js`, plus the matching CSS variables in `public/style.css`
- Room size: `COLS` (desks per row) in `public/app.js`

## Files

```
src/index.js                 Worker: API, auth, database
public/index.html            page shell
public/app.js                3D office, side panel, demo data
public/style.css             styles (night and day)
public/_headers              security headers
public/sw.js                 shows phone alerts
public/approve.html, .js, .css  Approvals: answer what's waiting from your phone
hooks/claude-code-hooks.json Claude Code hook config (scripts/install_claude_hooks.py adds it)
scripts/install_claude_hooks.py adds the Claude Code hooks to your settings
scripts/bot.py               runs a scheduled Claude Code bot (bots/*.json)
scripts/hq_shell.py          lets the HQ's PowerShell panel reach your PC
scripts/new-shell-token.ps1  makes the PC's SHELL_TOKEN
scripts/new-push-keys.ps1    makes the phone-alert keys (VAPID_PUBLIC, VAPID_PRIVATE)
scripts/agent_hq.py          check-ins, terminal lines and reports from Python bots
scripts/job_deadlines.py     the Applications desk: drafted job applications and deadlines
scripts/job_drafts.py        Job Hunter's New matches and Draft application (starts the Career agent)
scripts/inbox_bot.py         the Inbox and Calendar desks: read-only Gmail and Google Calendar
scripts/money.py             the Money tab and desk: your P&L ledger, Kalshi bets settled from Kalshi
scripts/enable_usage.py      sends Claude Code's token counts to the Usage tab (otel_headers.py adds the token)
src/shell.js                 PowerShell relay (Durable Object) and Access login check
src/discord.js               Discord: alert and brief messages, signature checks, /status and /ask
scripts/discord_setup.py     connects the HQ to your Discord (secrets, commands, the endpoint)
test/discord.mjs             Discord: signatures, only you, buttons, quiet hours, the webhook
test/discord_setup.py        the setup script with a fake Discord
test/shell.mjs               PowerShell relay and login tests
scripts/checkin.py           check-in helper for any bot
test/smoke.mjs               API test with an in-memory database
test/push.mjs                reports and phone alert tests
test/usage.mjs               usage, token metrics and bot review tests
test/limits.mjs              daily spending limits tests
test/sessions.mjs            closed sessions, the sweep and the App label
test/job_deadlines.py        application deadlines desk test
test/job_drafts.py           New matches and Draft application (fake roster and spawn)
test/picture.mjs             a picture on a card, and step progress
test/inbox_bot.py            Inbox and Calendar desks test (fake Google answers)
test/seen.mjs                waiting on you: hold and Mark seen
test/money.mjs               the Money tab's API
test/money.py                the Money bot (a throwaway ledger, a fake Kalshi)
wrangler.jsonc               Cloudflare config
```
