# Agent HQ

A 3D office for your AI agents. Each agent gets a desk, and the desk lamp shows what the agent is doing: working, waiting for your approval, done, or broken. It runs on Cloudflare (a Worker plus a small D1 database). Claude Code reports in through its built-in HTTP hooks, and any other bot reports in with one Python call.

```
Claude Code hooks ─┐
Grok / cron bots  ─┼─ POST /api/checkin ─▶ Cloudflare Worker + D1 ◀─ GET /api/status every 15 s ─ 3D office page
Python scripts    ─┘     (HQ_TOKEN)                                      (viewer password)
```

![Agent HQ: the 3D office, a live terminal for one Claude Code session, and its card](docs/agent-hq.png)

*Simulated work, from the page's "Simulate work" button.*

**Highlights**

- Live status, steps and reports for Claude Code, Codex and Gemini CLI sessions and for scheduled bots, in a three.js office.
- A real PowerShell on your PC inside the page, over an outbound-only WebSocket relay (a Durable Object). It needs two logins: Cloudflare Access, whose token the Worker verifies itself, and the viewer password.
- Run now and Stop for Task Scheduler bots, plus missed-run detection and catch-up.
- Phone alerts and a morning summary over Web Push, encrypted (RFC 8291) and signed (VAPID) with WebCrypto, no library.
- Runs, tokens and cost per agent from Claude Code's OpenTelemetry metrics, and a 14-day review that flags bots nobody uses.
- An Applications desk that reads a job-application tracker and alerts the day before a deadline.
- Desks follow your sessions: each shows the app it runs in (VS Code, a terminal) and leaves the office when the session closes.
- `npm test` runs the real Worker against in-memory SQLite, fake WebSockets and a simulated phone.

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

Open your URL, enter the viewer password, and press **Simulate work** to see a full office before any agent has checked in.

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
Access's signed token itself) **and** the viewer password. The agent token (`HQ_TOKEN`) can't open
one. Your PC connects with its own key, `SHELL_TOKEN`. A shell nobody types in for 30 minutes
closes, at most 3 run at once, and `logs\shell.log` records each one opened and closed (not what
you type). Stop `hq_shell.py` and the HQ can't reach your PC at all. To switch it off in the
Worker, set `"SHELL": "off"` in `wrangler.jsonc` and deploy. To allow only certain Access logins,
list them in `SHELL_EMAILS`.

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

### Run now and Stop

Click a bot that has a Task Scheduler entry on your PC (`AgentHQ - <its name>`, made by
`schedule-bot.ps1` or `autostart.ps1`). Its card shows **On your PC**: running or not, the last run
and the next one, with **Run now** or **Stop** (Stop asks for a second click). It goes through the
same login checks and the same `hq_shell.py` connection as PowerShell, and `hq_shell.py` only lists,
starts and ends tasks named `AgentHQ - ...`, never its own. **Run now** starts a scheduled bot even
if it already ran today. Each press is written to `logs\shell.log` with the Access email. After
updating Agent HQ, restart the helper so it knows the new commands (if `-Status` doesn't list it, set it up first with `autostart.ps1 -Only "PowerShell helper"`):

```powershell
Stop-ScheduledTask "AgentHQ - PowerShell helper"; Start-ScheduledTask "AgentHQ - PowerShell helper"
```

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
time. The bot's card shows its schedule and next run, and Check-up flags a run that didn't happen.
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

Any language works. It's one HTTP request:

```
POST /api/checkin
Authorization: Bearer <HQ_TOKEN>
{"name": "Inbox sorter", "group": "Ops", "system": "Grok", "status": "working", "message": "Reading mail"}
```

## Discord alerts

Get a Discord message when an agent needs your approval or hits an error.

1. In Discord, open the server and channel you want, then **Edit Channel → Integrations → Webhooks → New Webhook → Copy Webhook URL**.
2. Save it as a secret (paste the URL at the prompt):
   ```powershell
   npx wrangler secret put DISCORD_WEBHOOK
   ```
3. Test it:
   ```powershell
   python scripts\checkin.py --name "Alert test" --status error --message "Testing alerts"
   python scripts\checkin.py --name "Alert test" --remove
   ```

Alerts go out when an agent *changes* to Needs approval or Error, at most once a minute per agent, and they never @mention anyone. To change which statuses alert, add `"ALERT_ON": "needs_approval,error,answered"` under `vars` in `wrangler.jsonc` and deploy.

## Phone alerts

Get a notification on your phone (or any browser) when a bot needs your approval or hits an error.
Same rules as Discord alerts: only when a bot *changes* to one of those, at most once a minute.

1. Make the keys once, on your PC:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\new-push-keys.ps1
   ```
2. On your phone, open the HQ, go to **Check-up**, and press **Turn on phone alerts**. Allow notifications.
   On iPhone, first add the HQ to your Home Screen (Share, then **Add to Home Screen**) and open it from there.
3. Press **Send a test**.

Tapping an alert opens the HQ at that bot.

**Morning summary**: at 8:30 AM your time, phones with alerts on also get one summary: what needs
you, missed runs, what each bot did since yesterday afternoon, and new reports. Tap it, or go to
**Check-up** and press **Read today's summary**, to read it with buttons for each new report. Change
the hour (`SUMMARY_HOUR`, or `"off"`) and time zone (`HQ_TZ`) in `wrangler.jsonc`. A Cloudflare
cron runs every hour at :30 and only sends in that hour, once a day. Each alert is encrypted for your phone, so the push
service (Google, Apple or Mozilla) only passes it along. To stop, press **Turn off** on that phone.

**Weekly bot review**: on Fridays the summary adds a 14-day review, and **Check-up** always shows it:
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
drafted but not submitted, and the next deadline. The day before a deadline (or the same day) the
desk turns to "needs approval", so your phone gets one alert and the morning summary lists it.
When the list changes it posts a table of them to the desk's Report button. It only reads the
tracker: it never applies or contacts anyone.

```powershell
python scripts\job_deadlines.py --once        # check now and print what the desk will show
powershell -ExecutionPolicy Bypass -File .\scripts\autostart.ps1 -Only "Job deadlines"   # keep it running
```

Settings: `JOB_TRACKER` (the CSV's path, default `~\Documents\ai-job-search\job_search_tracker.csv`)
and `DEADLINE_DAYS` (how far ahead counts as due, default 1).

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

## Start your bots automatically

`scripts\autostart.ps1` adds Task Scheduler entries so your bots start in the background (no windows) every time you log in, and restart if they crash:

```powershell
cd $HOME\Documents\agent-hq
powershell -ExecutionPolicy Bypass -File .\scripts\autostart.ps1           # set up and start now
powershell -ExecutionPolicy Bypass -File .\scripts\autostart.ps1 -Status   # are they running?
powershell -ExecutionPolicy Bypass -File .\scripts\autostart.ps1 -Remove   # undo
powershell -ExecutionPolicy Bypass -File .\scripts\autostart.ps1 -Only "PowerShell helper"   # just one, the others keep running
```

It covers an example bot (`$HOME\my-bot\main.py`: point it at your own script), the PowerShell helper and the Job deadlines desk. Their output goes to `agent-hq\logs\`. To add another bot, copy one of the entries in the `$bots` list at the top of the script. Give a bot that serves a web page its `Port`, so a copy already running in another window isn't started twice.

## Statuses

| Status | Set by |
|---|---|
| Working | `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, or `"status": "working"` |
| Needs approval | `PermissionRequest`, or `"needs_approval"` |
| Answered | `Stop`, or `"answered"` |
| Error | `StopFailure`, or `"error"` |
| Idle | `SessionStart`, `SessionEnd`, `"idle"`, or an answer older than 30 minutes |
| No update | "Working" with no news for 15 minutes |

Approval and error lights clear to idle after 12 hours. Change these times in `wrangler.jsonc` under `vars`.

## Run it on your computer

```powershell
copy .dev.vars.example .dev.vars   # then edit the two values
npm run dev                        # http://localhost:8787
```

`wrangler dev` uses a local copy of the database, so nothing touches the live one. `npm test` checks the Worker's API without Cloudflare (needs Node 22.13 or newer). `python test\hq_shell_tasks.py` checks the Run now / Stop side of the PC helper. To try the morning summary cron locally: `npx wrangler dev --test-scheduled`, then open `http://localhost:8787/__scheduled`.

## Security

- Check-ins need `HQ_TOKEN`. The page needs `VIEW_PASSWORD`, which sets an HttpOnly cookie for 30 days. Changing the password logs every browser out.
- Wrong passwords are slowed down. For real sign-in (Google, email codes, MFA), put the Worker behind Cloudflare Access in the Zero Trust dashboard.
- `public/_headers` sets a strict Content Security Policy. The only outside code is a pinned three.js version from jsDelivr. If you edit the import map in `index.html`, update its hash in `_headers`.
- To rotate a secret, run `npx wrangler secret put` again.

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
hooks/claude-code-hooks.json Claude Code hook config (scripts/install_claude_hooks.py adds it)
scripts/install_claude_hooks.py adds the Claude Code hooks to your settings
scripts/bot.py               runs a scheduled Claude Code bot (bots/*.json)
scripts/hq_shell.py          lets the HQ's PowerShell panel reach your PC
scripts/new-shell-token.ps1  makes the PC's SHELL_TOKEN
scripts/new-push-keys.ps1    makes the phone-alert keys (VAPID_PUBLIC, VAPID_PRIVATE)
scripts/agent_hq.py          check-ins, terminal lines and reports from Python bots
scripts/job_deadlines.py     the Applications desk: drafted job applications and deadlines
scripts/enable_usage.py      sends Claude Code's token counts to the Usage tab (otel_headers.py adds the token)
src/shell.js                 PowerShell relay (Durable Object) and Access login check
test/shell.mjs               PowerShell relay and login tests
scripts/checkin.py           check-in helper for any bot
test/smoke.mjs               API test with an in-memory database
test/push.mjs                reports and phone alert tests
test/usage.mjs               usage, token metrics and bot review tests
test/sessions.mjs            closed sessions, the sweep and the App label
test/job_deadlines.py        application deadlines desk test
wrangler.jsonc               Cloudflare config
```
