// Agent HQ — Cloudflare Worker
// Agents POST check-ins here; the 3D office page reads them back.
//
//   POST   /api/checkin      agent check-in (Bearer HQ_TOKEN). Accepts a Claude Code
//                            hook payload or a plain {name, group, status, message}.
//   GET    /api/status       all agents + recent activity (viewer cookie or Bearer HQ_TOKEN)
//   DELETE /api/agents/:id   remove a desk (Bearer HQ_TOKEN or viewer cookie)
//   POST   /api/checkin      ... a bot that's waiting on you can add "ask": {do, items: [{t, s, u}], link: {t, u}, more}:
//                            what to do, the things waiting (picks, applications, emails) and a link; the desk's card
//                            and the Inbox show it until the bot reports something else
//   POST   /api/checkin      ... "publish": {video, at, title}: a YouTube video set to go public at `at` (ms). The cron
//                            pings you in Discord when it's live (publishWatch), as the bot, in its room
//   POST   /api/agents/:id/seen  you've seen what it's waiting on: the desk goes idle, and the same
//                            "needs approval" message from that bot doesn't bring it back (viewer login only)
//   POST   /api/agents/:id/snooze  {for: "hour" | "tonight" | "morning" | "now"}: hides what it's waiting on until
//                            then (viewer login only); the cron brings it back with a phone alert ("now" brings it back)
//   POST   /api/log          terminal lines from a bot (Bearer HQ_TOKEN): {name or id, lines: [{k, t}]}
//   GET    /api/log/:id      one agent's terminal lines (viewer cookie); ?after=<line id> for new ones only
//   POST   /api/checkin?type=log|report  the same terminal lines, or a run's full report (Bearer HQ_TOKEN).
//                            Bots on your PC use these: /api/checkin is the one path Cloudflare Access lets through.
//   GET    /api/reports/:id  an agent's last 10 reports (titles); GET /api/report/:n one report (viewer cookie)
//   POST   /api/checkin?type=picture  {name, title, mime, data (base64)} a picture for a desk's card, like an episode's
//                            contact sheet (Bearer HQ_TOKEN); GET /api/picture/:n shows it (viewer cookie)
//   GET    /api/push/key | POST /api/push/subscribe | /unsubscribe | /test   phone alerts (viewer cookie)
//   GET    /api/push/latest  what the newest phone alert says (the service worker shows it)
//   GET    /api/pc           is your PC connected, and when was it last heard from (viewer cookie)
//   POST   /api/pc/health    {seen: [keys]}: Got it, on the Inbox's PC health line (viewer login only)
//   GET    /api/quiet | POST {on, from, to}  quiet hours for phone alerts (hours 0-23 in HQ_TZ; set: viewer login only).
//                            Alerts in quiet hours wait and come as one message when they end.
//   POST   /api/login        {password} -> sets the viewer cookie: a session for this device, good for 30 days
//   POST   /api/logout       clears the viewer cookie and ends this device's session
//   GET    /api/devices      the devices logged in to the HQ (viewer login); POST /api/devices/revoke {id} or
//                            {others: true} logs one out, or every device but this one (old-style logins too)
//   GET    /api/waiting      what's waiting on you, for the phone's approval page (public/approve.html): desks that
//                            need you, with their lists, and bots that missed a run (viewer cookie)
//   GET    /api/health       {ok: true}
//   GET    /api/checkin      WebSocket from scripts/hq_shell.py on your PC (Bearer SHELL_TOKEN)
//   GET    /api/shell/status can this browser open PowerShell, and is the PC connected?
//   GET    /api/shell/connect WebSocket from the page's PowerShell panel (Access login + viewer cookie)
//   POST   /api/checkin?type=otlp  Claude Code's (or Gemini CLI's) OpenTelemetry metrics as OTLP/JSON:
//                            only token and cost counters are kept, by session (scripts/enable-usage.ps1)
//   GET    /api/usage?days=1 runs, tokens and estimated cost per bot (today in HQ_TZ, or the last N days)
//   POST   /api/limits/:id   {daily_usd: 5} sets a desk's daily spending limit (API prices); {daily_usd: null} removes it.
//                            {stop: true|false}: whether a bot.py bot stops itself at that limit ("Stop it at the limit")
//                            Viewer login only: the agent token can't change a limit. Passing one never stops a bot.
//   POST   /api/checkin?type=money  your P&L ledger's summary, from scripts/money.py (Bearer HQ_TOKEN)
//   POST   /api/checkin?type=read&what=status|waiting|summary|review|done|reports&id=..|report&n=..
//                            the same read-only views for scripts on the PC (scripts/chief.py, Bearer HQ_TOKEN):
//                            /api/checkin is the one path Cloudflare Access lets through. Nothing here writes.
//   GET    /api/money        that summary plus this month's API spending per bot (viewer cookie)
//   GET    /api/review       each bot's last 14 days: active days, runs, reports; Active / Light use / Quiet / New
//   GET    /api/summary      the morning summary: what needs you, missed runs, what ran overnight, new reports
//   POST   /api/summary/send sends it to your phone now (it also goes out by itself at SUMMARY_HOUR, see wrangler.jsonc)
//   GET    /api/tasks        your PC's "AgentHQ - ..." scheduled tasks; POST {action: run|restart|stop|log, name},
//                            or {action: "stopall"}: Stop for every bot running right now
//                            runs, restarts or stops one, or reads the end of its log (secrets hidden on the PC)
//   POST   /api/letter       {key}: Read it on a listed application: its cover letter's text, read from the PC
//   POST   /api/revise       {key, note}: Ask for a change to that letter: the Career agent on the PC makes it
//   POST   /api/item         {action: "applied", key}: Mark applied on a listed application (same login checks as
//                            PowerShell; the PC sets that one tracker row's status to "applied", nothing else)
//                            {action: "pick", key, decision: "approve" | "decline"}: a GoodPicks draft pick. The PC has
//                            GoodPicks record it (approved or rejected; never published from here), then the pick
//                            leaves the desk's list
//   POST   /api/bet          {ticker, side, price, contracts, fee, label, note, rid}: log a Kalshi bet you placed in your
//                            P&L ledger on the PC (same login checks as PowerShell). It only logs; it never bets.
//   POST   /api/open         {path, how: "open" | "reveal"}: opens a file a bot listed (a video, a thumbnail) on your
//                            PC, or shows it in File Explorer (same login checks; the PC only opens viewer files in your user folder) (same login checks as PowerShell; the PC only touches its own tasks)
//
// Static files in /public are served by Cloudflare before this code runs.
//
// What gets stored for Claude Code: the tool it is using and its target (file path, command,
// URL or search), the folder and session, and the last few steps. Secrets that look like tokens,
// passwords or keys are replaced with [hidden]. Prompt text is stored only when STORE_PROMPTS is "true".
//
// Terminal: each agent also gets a short log the office shows as a live terminal: the prompt (its text
// only when STORE_PROMPTS is "true"), Claude's own messages (MessageDisplay hook), every tool call with its
// target, whether it worked, approvals and stops. Tool output itself is never stored, only error messages.
// Secrets are hidden the same way. Lines older than 2 days, or past the newest 600 per agent, are deleted.
// Set TERMINAL to "false" to store none.
//
// Remote Control: the hooks send the session's Remote Control ID (X-HQ-Remote header, from
// CLAUDE_CODE_BRIDGE_SESSION_ID) while it is on, so the office can link to the live session on claude.ai/code.
//
// Subagents: SubagentStart/SubagentStop hooks create a small "subagent" row linked to its parent
// session; tool events from inside a subagent update that row. Finished subagents are removed
// after 10 minutes.
//
// Closed sessions: when a Claude Code (or Codex/Gemini) session ends (you quit it, or close VS Code),
// its desk, its subagents and their terminal lines leave the office; the Activity list keeps the history.
// /clear and resume keep the desk, since a new session starts at once. A session that vanished without
// a SessionEnd (VS Code or the PC shut down) is swept once it has been quiet for SESSION_GONE_HOURS
// (default 3, "off" to keep them). The hooks also send which app the session runs in (X-HQ-App:
// CLAUDE_CODE_ENTRYPOINT, TERM_PROGRAM and VSCODE_PID), shown on the desk's card as App.
//
// Alerts: the Worker posts to Discord whenever an agent changes to one of ALERT_ON (default: needs_approval, error),
// at most once a minute per agent and not in quiet hours: from the Discord bot (DISCORD_BOT_TOKEN, DISCORD_CHANNEL_ID),
// with buttons, or else to DISCORD_WEBHOOK. Chief's briefs, and its answers to what you asked from Discord, go there too.
// Talking back from Discord (/status, /ask, the buttons): POST /api/checkin?type=discord, src/discord.js.

import { accessLogin } from "./shell.js";
import { alertPost, answerPost, botReady, briefPost, defang, digestPost, discordOn, doneUpdate, editOriginal, editPost, followCard, lastFail, modal, option, originalId, pieces, plain, postAs, postDiscord, provision,
  registerCommands, reply, reportPost, roomChannel, startThread, talkOn, typed, userOf, verifyDiscord } from "./discord.js";
export { ShellRelay } from "./shell.js";

export const STATUSES = ["working", "needs_approval", "answered", "error", "idle"];

const COOKIE = "hq_session";
const HOOK_THROTTLE_MS = 3_000; // identical hook updates are written at most every 3 s
const KEEP_STEPS = 15; // recent steps kept per agent
const KEEP_EVENTS = 500;
const DONE_DAYS = 30; // the Done page keeps each bot's finished runs this long
const READY_GAP_MS = 60 * 60_000; // "ready for you" rows: at most one an hour per bot (busy scanners)
const ALERT_COOLDOWN_MS = 60_000;
const SUB_DONE_TTL_MS = 10 * 60_000; // finished subagents leave the office after 10 minutes
const SUB_MAX_AGE_MS = 2 * 3600_000; // subagents with no news for 2 hours are dropped
const KEEP_DESK_ON_END = new Set(["clear", "resume"]); // a new session follows at once in the same folder
const LOG_KEEP_PER_AGENT = 600; // terminal lines kept per agent
const LOG_KEEP_MS = 2 * 24 * 3600_000; // and for at most 2 days
const LOG_KINDS = new Set(["prompt", "say", "tool", "ok", "fail", "ask", "todo", "stop", "error", "start", "sub", "end", "note"]);

// Claude Code hook event -> [status, message]. env decides whether prompt text is kept.
const HOOK_MAP = {
  SessionStart: () => ["idle", "Session started"],
  UserPromptSubmit: (p, env) =>
    env.STORE_PROMPTS === "true" && p.prompt ? ["working", `Prompt: ${redact(p.prompt)}`] : ["working", "Working on a prompt"],
  PreToolUse: (p) => ["working", `Using ${describeTool(p)}`],
  PostToolUse: (p) => ["working", `Finished ${describeTool(p)}`],
  PostToolUseFailure: (p) => ["working", p.is_interrupt ? `Stopped ${describeTool(p)}` : `Failed ${describeTool(p)}`],
  PermissionRequest: (p) => ["needs_approval", `Wants to use ${describeTool(p)}`],
  Stop: () => ["answered", "Done, waiting for you"],
  StopFailure: () => ["error", "Turn stopped by an API error"],
  Interrupt: () => ["answered", "Stopped, waiting for you"], // Codex: you pressed Esc
  SessionEnd: () => ["idle", "Session ended"],
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;

    try {
      if (pathname === "/api/health") return json({ ok: true });
      // the public demo (wrangler.demo.jsonc, DEMO=true): the page runs Simulate work and nothing else answers
      const demo = env.DEMO === "true";
      if (pathname === "/api/mode") return json(demo ? { demo: true, repo: clean(env.DEMO_REPO, 200) } : { demo: false });
      if (demo) return json({ error: "This is the public demo: every agent is simulated and nothing real is stored." }, 404);

      // PowerShell relay (src/shell.js). The PC dials in on /api/checkin, which skips Access.
      if (pathname === "/api/checkin" && isUpgrade(request)) return await shellPc(request, env);
      if (pathname === "/api/shell/connect") return await shellPage(request, env, url);
      if (pathname === "/api/shell/status" && method === "GET") return await shellStatus(request, env, url);
      if (pathname === "/api/tasks" && (method === "GET" || method === "POST")) return await pcTasks(request, env, url);
      if (pathname === "/api/open" && method === "POST") return await pcOpen(request, env, url);
      if (pathname === "/api/item" && method === "POST") return await pcItem(request, env, url);
      if (pathname === "/api/letter" && method === "POST") return await pcLetter(request, env, url);
      if (pathname === "/api/revise" && method === "POST") return await pcRevise(request, env, url);
      if (pathname === "/api/bet" && method === "POST") return await pcBet(request, env, url);
      if (!pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
      if (!env.DB) return json({ error: "D1 binding DB is missing. Check wrangler.jsonc." }, 500);
      zone = env.HQ_TZ || zone;
      await ensureSchema(env.DB);

      if (pathname === "/api/checkin" && method === "POST") return await checkin(request, env, url, ctx);
      if (pathname === "/api/status" && method === "GET") return await status(request, env);
      if (pathname === "/api/login" && method === "POST") return await login(request, env);
      if (pathname === "/api/login/access" && method === "POST") return await loginAccess(request, env, url);
      if (pathname === "/api/logout" && method === "POST") return await logout(request, env);
      if (pathname === "/api/devices" && method === "GET") return await devicesRoute(request, env);
      if (pathname === "/api/devices/revoke" && method === "POST") return await revokeDevice(request, env, url);
      if (pathname === "/api/waiting" && method === "GET") return await waitingRoute(request, env);

      const del = pathname.match(/^\/api\/agents\/([a-z0-9-]{1,64})$/);
      if (del && method === "DELETE") return await removeAgent(request, env, del[1]);

      if (pathname === "/api/log" && method === "POST") return await writeLog(request, env);
      const rlist = pathname.match(/^\/api\/reports\/([a-z0-9-]{1,64})$/);
      if (rlist && method === "GET") return await listReports(request, env, rlist[1]);
      const rone = pathname.match(/^\/api\/report\/(\d{1,12})$/);
      if (rone && method === "GET") return await readReport(request, env, Number(rone[1]));
      const pic = pathname.match(/^\/api\/picture\/(\d{1,12})$/);
      if (pic && method === "GET") return await readPicture(request, env, Number(pic[1]));
      if (pathname === "/api/push/key" && method === "GET") return await pushKey(request, env);
      if (pathname === "/api/push/latest" && method === "GET") return await pushLatest(request, env);
      if (pathname === "/api/push/subscribe" && method === "POST") return await pushSubscribe(request, env, url);
      if (pathname === "/api/push/unsubscribe" && method === "POST") return await pushUnsubscribe(request, env, url);
      if (pathname === "/api/push/test" && method === "POST") return await pushTest(request, env, url, ctx);
      if (pathname === "/api/quiet" && (method === "GET" || method === "POST")) return await quietRoute(request, env, url);
      if (pathname === "/api/pc" && method === "GET") return await pcRoute(request, env);
      if (pathname === "/api/pc/health" && method === "POST") return await pcHealthSeen(request, env, url);
      if (pathname === "/api/summary" && method === "GET") return await summaryRoute(request, env);
      if (pathname === "/api/usage" && method === "GET") return await usageRoute(request, env, url);
      if (pathname === "/api/review" && method === "GET") return await reviewRoute(request, env);
      if (pathname === "/api/done" && method === "GET") return await doneRoute(request, env, url);
      if (pathname === "/api/money" && method === "GET") return await moneyRoute(request, env);
      if (pathname === "/api/chief" && method === "GET") return await chiefRoute(request, env);
      if (pathname === "/api/chief/ask" && method === "POST") return await chiefAsk(request, env, url);
      const lim = pathname.match(/^\/api\/limits\/([a-z0-9-]{1,64})$/);
      if (lim && method === "POST") return await setLimit(request, env, url, lim[1]);
      const seen = pathname.match(/^\/api\/agents\/([a-z0-9-]{1,64})\/seen$/);
      if (seen && method === "POST") return await markSeen(request, env, url, seen[1]);
      const snz = pathname.match(/^\/api\/agents\/([a-z0-9-]{1,64})\/snooze$/);
      if (snz && method === "POST") return await snoozeRoute(request, env, url, snz[1]);
      if (pathname === "/api/summary/send" && method === "POST") return await summarySend(request, env, url);
      const log = pathname.match(/^\/api\/log\/([a-z0-9-]{1,64})$/);
      if (log && method === "GET") return await readLog(request, env, log[1], url);

      return json({ error: "Not found" }, 404);
    } catch (err) {
      console.error(err);
      return json({ error: "Server error" }, 500);
    }
  },

  // the cron in wrangler.jsonc (every 15 minutes): brings back snoozed desks, sweeps away sessions that
  // closed without saying so, sends the morning summary to your phone once a day, after quiet hours
  // sends one message about what came up during them, tells you when your PC has been offline a while,
  // and when a scheduled bot misses a run while the PC is on (it probably stopped), or keeps running but
  // produces nothing (outputWatch)
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      if (env.DB) {
        await ensureSchema(env.DB).then(() => cleanupSessions(env.DB, Date.now(), env)).catch((err) => console.error("session sweep", err));
        await wakeSnoozed(env, Math.max(Date.now(), event.scheduledTime || 0)).catch((err) => console.error("snooze", err));
      }
      const summary = await morningSummary(env, event.scheduledTime).catch((err) => console.error("morning summary", err));
      await quietCatchup(env, Math.max(Date.now(), event.scheduledTime || 0)).catch((err) => console.error("quiet hours", err));
      await pcWatch(env, Math.max(Date.now(), event.scheduledTime || 0)).catch((err) => console.error("pc watch", err));
      await pcBackWatch(env, Math.max(Date.now(), event.scheduledTime || 0)).catch((err) => console.error("pc back", err));
      await missedWatch(env, Math.max(Date.now(), event.scheduledTime || 0)).catch((err) => console.error("missed runs", err));
      await twoPcSync(env, "", Math.max(Date.now(), event.scheduledTime || 0)).catch((err) => console.error("two PCs", err));
      await outputWatch(env, Math.max(Date.now(), event.scheduledTime || 0)).catch((err) => console.error("empty output", err));
      await discordCron(env, Math.max(Date.now(), event.scheduledTime || 0)).catch((err) => console.error("discord", err));
      await publishWatch(env, Math.max(Date.now(), event.scheduledTime || 0)).catch((err) => console.error("publish watch", err));
      await alertSweep(env, Math.max(Date.now(), event.scheduledTime || 0)).catch((err) => console.error("alert sweep", err));
      // last: the PC takes a few seconds to answer this one
      await pcHealthWatch(env, Math.max(Date.now(), event.scheduledTime || 0)).catch((err) => console.error("pc health", err));
      return summary;
    })());
  },
};

// ---------- schema ----------

let schemaReady = false;
export const _resetSchemaForTests = () => { schemaReady = false; };
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        grp TEXT NOT NULL,
        system TEXT NOT NULL,
        status TEXT NOT NULL,
        message TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        detail TEXT NOT NULL DEFAULT '{}'
      )`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        message TEXT NOT NULL DEFAULT '',
        ts INTEGER NOT NULL
      )`
    ),
    // the Done page: every finished run (answered) or error a bot reports, with its note
    db.prepare(
      `CREATE TABLE IF NOT EXISTS done (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        name TEXT NOT NULL,
        grp TEXT NOT NULL,
        system TEXT NOT NULL,
        status TEXT NOT NULL,
        message TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        ts INTEGER NOT NULL
      )`
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS done_ts ON done (ts)"),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        ref TEXT NOT NULL DEFAULT ''
      )`
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS log_agent ON log (agent_id, id)"),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT ''
      )`
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS reports_agent ON reports (agent_id, id)"),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS pictures (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        mime TEXT NOT NULL,
        data TEXT NOT NULL
      )`
    ),
    db.prepare("CREATE INDEX IF NOT EXISTS pictures_agent ON pictures (agent_id, id)"),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS push_subs (
        endpoint TEXT PRIMARY KEY,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        created INTEGER NOT NULL,
        ua TEXT NOT NULL DEFAULT ''
      )`
    ),
    // one row per bot per day (HQ_TZ): runs started and status changes, for Usage and the 14-day review
    db.prepare(
      `CREATE TABLE IF NOT EXISTS activity (
        day TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        runs INTEGER NOT NULL DEFAULT 0,
        changes INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, agent_id)
      )`
    ),
    // which desk an agent CLI session belongs to, so its token counts land on the right bot
    db.prepare("CREATE TABLE IF NOT EXISTS sessions (session_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, ts INTEGER NOT NULL)"),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS token_usage (
        day TEXT NOT NULL,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        amount REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (day, session_id, kind)
      )`
    ),
    db.prepare("CREATE TABLE IF NOT EXISTS otel_last (k TEXT PRIMARY KEY, v REAL NOT NULL, ts INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS login_fails (ip TEXT NOT NULL, ts INTEGER NOT NULL)"),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS chief_asks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        q TEXT NOT NULL,
        asked INTEGER NOT NULL,
        device TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'waiting',
        answer TEXT NOT NULL DEFAULT '',
        updated INTEGER NOT NULL,
        agent_id TEXT NOT NULL DEFAULT ''
      )`
    ),
    db.prepare("CREATE TABLE IF NOT EXISTS limits (agent_id TEXT PRIMARY KEY, daily_usd REAL NOT NULL, updated INTEGER NOT NULL)"),
    // one row per logged-in device (a phone, a PC): its session can be listed and logged out on its own
    db.prepare(
      `CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        created INTEGER NOT NULL,
        expires INTEGER NOT NULL,
        seen INTEGER NOT NULL DEFAULT 0
      )`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS push_msgs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '/',
        tag TEXT NOT NULL DEFAULT ''
      )`
    ),
  ]);
  // v2 adds a detail column (JSON) to tables created by v1
  try {
    await db.prepare("SELECT detail FROM agents LIMIT 0").all();
  } catch {
    await db.prepare("ALTER TABLE agents ADD COLUMN detail TEXT NOT NULL DEFAULT '{}'").run();
  }
  // sessions marks the ones that have ended, so a closed session doesn't keep its folder's desk open
  try {
    await db.prepare("SELECT ended FROM sessions LIMIT 0").all();
  } catch {
    await db.prepare("ALTER TABLE sessions ADD COLUMN ended INTEGER NOT NULL DEFAULT 0").run();
  }
  // Dec 21 2026: a question to Chief can be about one bot ("Why did it fail?" on its card), so its answer shows there
  try {
    await db.prepare("SELECT agent_id FROM chief_asks LIMIT 0").all();
  } catch {
    await db.prepare("ALTER TABLE chief_asks ADD COLUMN agent_id TEXT NOT NULL DEFAULT ''").run();
  }
  await backfillActivity(db);
  await backfillDone(db);
  schemaReady = true;
}

// Daily activity starts now, but the events table already holds recent status changes: count those once.
// The Done page starts with the finished runs and errors the events table still holds (no notes), once,
// for desks still in the office (sessions and subagents stay out, as they do afterwards).
async function backfillDone(db) {
  if (await db.prepare("SELECT 1 FROM meta WHERE k = 'done_since'").first()) return;
  await db.batch([
    db.prepare(
      `INSERT INTO done (agent_id, name, grp, system, status, message, note, ts)
       SELECT e.agent_id, e.name, a.grp, a.system, e.status, e.message, '', e.ts
       FROM events e JOIN agents a ON a.id = e.agent_id
       WHERE e.status IN ('answered', 'error') AND json_extract(a.detail, '$.session') IS NULL
         AND COALESCE(json_extract(a.detail, '$.kind'), '') != 'subagent' AND NOT EXISTS (SELECT 1 FROM done)
       ORDER BY e.id`
    ),
    db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('done_since', ?)").bind(String(Date.now())),
  ]);
}

async function backfillActivity(db) {
  if (await db.prepare("SELECT 1 FROM meta WHERE k = 'activity_since'").first()) return;
  const rows = (await db.prepare("SELECT agent_id, status, ts FROM events").all()).results;
  const days = new Map();
  let first = Date.now();
  for (const r of rows) {
    const k = `${dayKey(r.ts)}|${r.agent_id}`;
    const d = days.get(k) ?? { runs: 0, changes: 0 };
    d.changes++;
    if (r.status === "working") d.runs++;
    days.set(k, d);
    first = Math.min(first, r.ts);
  }
  const stmts = [...days].map(([k, d]) => {
    const [day, agent] = k.split("|");
    return db.prepare("INSERT OR IGNORE INTO activity (day, agent_id, runs, changes) VALUES (?, ?, ?, ?)").bind(day, agent, d.runs, d.changes);
  });
  stmts.push(db.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('activity_since', ?)").bind(dayKey(first)));
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
}

// "Today" is your day, in HQ_TZ (set from env on each request)
let zone = "America/New_York";
function dayKey(ts) {
  const p = localParts(ts, zone);
  return `${p.year}-${p.month}-${p.day}`;
}
function lastDays(n, now = Date.now()) {
  const out = [];
  for (let i = 0; out.length < n && i < n + 2; i++) {
    const k = dayKey(now - i * 86_400_000);
    if (!out.includes(k)) out.push(k);
  }
  return out;
}

// ---------- routes ----------

async function checkin(request, env, url, ctx) {
  // Discord's requests carry its signature, not the agent token (this is the one path Cloudflare Access lets through)
  if (url.searchParams.get("type") === "discord") return discordRoute(request, env, url, ctx);
  if (!env.HQ_TOKEN) return json({ error: "Set the HQ_TOKEN secret first." }, 500);
  if (!safeEqual(bearer(request), env.HQ_TOKEN)) return json({ error: "Bad or missing token." }, 401);
  const type = url.searchParams.get("type");
  if (type === "log") return writeLog(request, env);
  if (type === "report") return writeReport(request, env, url, ctx);
  if (type === "picture") return writePicture(request, env);
  if (type === "side") return writeSide(request, env);
  if (type === "otlp") return writeOtlp(request, env, ctx);
  if (type === "money") return writeMoney(request, env);
  if (type === "read") return readRoute(request, env, url);
  if (type === "chief") return chiefBot(request, env, url, ctx);
  if (type === "board") return writeBoard(request, env);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Body must be JSON." }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Body must be a JSON object." }, 400);

  const now = Date.now();

  // Claude Code http hook
  if (typeof body.hook_event_name === "string") {
    const ev = body.hook_event_name;
    const folder = folderName(body.cwd);
    const nameParam = clean(url.searchParams.get("name"), 60);
    // Claude Code posts directly; Codex goes through scripts/codex_hook.py, which adds ?system=Codex
    const system = clean(url.searchParams.get("system"), 24) || "Claude Code";
    const prefix = system === "Claude Code" ? "cc" : slug(system);
    const parentId = slug(`${prefix}-${nameParam || folder}`);
    const parentName = nameParam || `${system}: ${folder}`;
    // the Codex script sends events in the background, so they can arrive out of order: hq_ts keeps the newest
    const clientTs = Number.isFinite(body.hq_ts) && Math.abs(body.hq_ts - now) < 3600_000 ? body.hq_ts : undefined;
    const grp = clean(url.searchParams.get("group"), 40) || "Dev sessions";
    const agentId = clean(body.agent_id, 64);
    const subId = agentId ? slug(`sub-${agentId}`) : "";
    const logOn = env.TERMINAL !== "false";
    const ts = clientTs ?? now;
    const subExists = async () => !!subId && !!(await env.DB.prepare("SELECT 1 AS x FROM agents WHERE id = ?").bind(subId).first());

    // Claude's own words as it writes them: terminal only, the desk doesn't change
    if (ev === "MessageDisplay") {
      const text = typeof body.delta === "string" ? block(body.delta, 4000) : "";
      if (logOn && text) await addLog(env.DB, [{ a: (await subExists()) ? subId : parentId, k: "say", t: text, ref: clean(body.message_id, 64) }], ts);
      return new Response(null, { status: 204 });
    }

    // a subagent starting or finishing
    if (ev === "SubagentStart" || ev === "SubagentStop") {
      if (!subId) return new Response(null, { status: 204 });
      const type = clean(body.agent_type, 60) || "Subagent";
      const short = type.split(":").pop() || type; // "caveman:cavecrew-investigator" -> "cavecrew-investigator"
      let state, message, report, task;
      if (ev === "SubagentStart") {
        task = await claimTask(env.DB, parentId, type, now);
        state = "working";
        message = task ? `Task: ${task}` : `Started by ${parentName}`;
      } else {
        state = "answered";
        report = body.last_assistant_message ? redact(clean(body.last_assistant_message, 500), 500) : "";
        message = report ? `Finished: ${report}` : "Finished";
      }
      const rec = {
        id: subId,
        name: `${short} (subagent)`,
        grp,
        system,
        clientTs,
        status: state,
        message: clean(message, 140),
        info: { kind: "subagent", parent: parentId, parentName, type, task: task || undefined, report: report || undefined },
      };
      await upsert(env.DB, rec, now, false);
      if (logOn) {
        const lines = [];
        if (ev === "SubagentStart") {
          lines.push({ a: parentId, k: "sub", t: `${short} started${task ? `: ${task}` : ""}`, ref: subId });
          lines.push({ a: subId, k: "start", t: task ? `Task: ${task}` : `Started by ${parentName}` });
        } else {
          if (body.last_assistant_message && !(await saidThisTurn(env.DB, subId))) {
            lines.push({ a: subId, k: "say", t: block(body.last_assistant_message, 4000) });
          }
          lines.push({ a: subId, k: "stop", t: "Finished" });
          lines.push({ a: parentId, k: "sub", t: `${short} finished${report ? `: ${clean(report, 120)}` : ""}`, ref: subId });
        }
        await addLog(env.DB, lines, ts);
      }
      if (Math.random() < 0.2) await cleanupSubagents(env.DB, now);
      return new Response(null, { status: 204 });
    }

    const map = HOOK_MAP[ev];
    if (!map) return new Response(null, { status: 204 }); // events we don't track
    const [state, message] = map(body, env);
    const rc = remoteId(request.headers.get("X-HQ-Remote"));
    const appName = appLabel(request.headers.get("X-HQ-App"));
    const info = {
      rc: rc || undefined,
      app: appName || undefined,
      folder: clean(body.cwd, 200),
      session: clean(body.session_id, 64),
      mode: clean(body.permission_mode, 30),
      tool: clean(body.tool_name, 60),
      target: body.tool_input ? toolTarget(body.tool_name, body.tool_input) : undefined,
    };

    // remember which desk this session is, so its token counts (OpenTelemetry) land on it
    if (info.session && (ev === "SessionStart" || ev === "UserPromptSubmit")) {
      await env.DB.prepare(
        "INSERT INTO sessions (session_id, agent_id, ts, ended) VALUES (?, ?, ?, 0) ON CONFLICT(session_id) DO UPDATE SET agent_id = excluded.agent_id, ts = excluded.ts, ended = 0"
      ).bind(info.session, parentId, now).run();
    }

    // events from inside a subagent go to its robot (only once SubagentStart has created it,
    // so a whole session started with `claude --agent` still reports as the main desk)
    const sub = subId ? await env.DB.prepare("SELECT name, grp FROM agents WHERE id = ?").bind(subId).first() : null;
    if (logOn) await addLog(env.DB, await hookLines(env.DB, ev, body, env, sub ? subId : parentId), ts);
    if (sub) {
      if (state !== "idle") {
        await upsert(env.DB, { id: subId, name: sub.name, grp: sub.grp, system, status: state, clientTs,
          message: clean(message, 140), info: { tool: info.tool, target: info.target } }, now, true);
      }
      return new Response(null, { status: 204 });
    }

    const rec = {
      id: parentId,
      name: parentName,
      grp,
      system,
      clientTs,
      status: state,
      message: clean(message, 140),
      info,
      clear: ev === "SessionEnd" ? ["rc"] : [], // an ended session has no live link
    };
    // remember what the parent asked a subagent to do, so the subagent's desk can show it
    if (ev === "PreToolUse" && (body.tool_name === "Agent" || body.tool_name === "Task") && body.tool_input) {
      rec.addTask = {
        desc: clean(body.tool_input.description || body.tool_input.prompt, 100),
        type: clean(body.tool_input.subagent_type, 60),
        t: now,
      };
    }
    const res = await upsert(env.DB, rec, now, true, alertStates(env));
    if (res.alert) background(ctx, Promise.all([sendAlert(env, rec, url.origin), alertPush(env, rec, url.origin, now)]));
    // a closed session leaves the office (its Activity history stays), unless another session
    // in the same folder is still in use
    if (ev === "SessionEnd" && !KEEP_DESK_ON_END.has(String(body.reason || "").toLowerCase())) {
      if (info.session) await env.DB.prepare("UPDATE sessions SET ended = 1 WHERE session_id = ?").bind(info.session).run();
      const other = await env.DB.prepare("SELECT 1 AS x FROM sessions WHERE agent_id = ? AND session_id != ? AND ended = 0 AND ts > ?")
        .bind(parentId, info.session || "", now - 2 * 3600_000).first();
      if (!other) await removeDesks(env.DB, [parentId]);
    }
    return new Response(null, { status: 204 }); // empty 2xx = success, no effect on Claude Code
  }

  // Plain check-in from any bot or script
  let state = String(body.status ?? "").toLowerCase().trim();
  if (!STATUSES.includes(state)) return json({ error: `status must be one of: ${STATUSES.join(", ")}` }, 400);
  const name = clean(body.name ?? body.agent, 60);
  if (!name) return json({ error: "name is required." }, 400);
  const id = slug(body.id || name);
  let message = clean(body.message, 140);
  // the one thing in Chief's brief is what another desk is already waiting on you for: Chief doesn't wait too
  const same = id === "chief" && state === "needs_approval" ? sameAsk(message, await waitingDesks(env, id, now)) : null;
  if (same) [state, message] = ["answered", same.message];

  const rec = {
    id,
    name,
    grp: clean(body.group, 40) || "General",
    system: clean(body.system, 24) || "Bot",
    status: state,
    message,
    info: { note: body.detail ? redact(clean(body.detail, 500), 500) : undefined },
    // "hold": true keeps a needs_approval desk waiting until you mark it seen or the bot reports
    // something else, instead of going idle after STICKY_HOURS (for work that waits on you for days)
    hold: body.hold === true,
    ask: cleanAsk(body.ask),
    list: cleanList(body.list),
    // "alert_every_min": 120 sends this desk's phone alert at most once per 120 minutes (busy bots, like a scanner)
    alertEveryMs: Math.min(Math.max(Number(body.alert_every_min) || 0, 0), 1440) * 60_000 || undefined,
  };
  // "progress": {step, of, label, pct} while working, a bar on its card (My Channel's narration, pictures, render)
  const progress = state === "working" ? cleanProgress(body.progress) : null;
  if (progress) rec.progress = progress;
  // what this run produced: the Inbox flags a bot that keeps running but produces nothing (noOutput)
  const output = cleanOutput(body.output);
  if (output) rec.output = output;
  // scheduled bots say when they run next; the Inbox flags the bot if that run doesn't happen
  const next = Number(body.next_run);
  if (Number.isFinite(next) && next > now - 3600_000 && next < now + 40 * 86400_000) {
    rec.info.nextRun = Math.round(next);
    rec.info.schedule = clean(body.schedule, 60) || undefined;
  }
  // "host": the PC this bot runs on (scripts/agent_hq.py sends the computer's name). Its card shows it, and a desk
  // that keeps reporting from two PCs gets flagged (twoPcSync)
  const host = clean(body.host, 40);
  if (host) rec.host = host;
  const res = await upsert(env.DB, rec, now, false, alertStates(env));
  if (res.alert) background(ctx, Promise.all([sendAlert(env, rec, url.origin), alertPush(env, rec, url.origin, now)]));
  // rare (only the check-in that starts or ends "two PCs" for this desk), so it's done before answering
  if (res.pcChanged) await twoPcSync(env, url.origin, now).catch((err) => console.error("two PCs", err));
  const pub = cleanPublish(body.publish, now);
  if (pub) {
    await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)")
      .bind(`yt_publish:${pub.video}`, JSON.stringify({ ...pub, id: rec.id, name: rec.name, grp: rec.grp })).run();
    background(ctx, publishScheduledPost(env, rec, pub));
  }
  // "session": the Claude Code session a bot run is using (scripts/bot.py reads it from Claude Code's output;
  // its hooks are off, so nothing else links it). Its token counts then land on this desk, not "not matched".
  const session = typeof body.session === "string" && /^[A-Za-z0-9-]{8,64}$/.test(body.session) ? body.session : "";
  if (session) {
    await env.DB.prepare(
      "INSERT INTO sessions (session_id, agent_id, ts, ended) VALUES (?, ?, ?, 1) ON CONFLICT(session_id) DO UPDATE SET agent_id = excluded.agent_id, ts = excluded.ts"
    ).bind(session, rec.id, now).run();
  }
  // every new status update is also a terminal line, so plain bots get a terminal too
  // ("log": false skips it, for heartbeats that only keep the desk fresh)
  if (env.TERMINAL !== "false" && body.log !== false && !res.same) {
    const lines = [{ a: rec.id, k: CHECKIN_KIND[state], t: rec.message || STATUS_TEXT[state] }];
    let note = body.detail ? block(body.detail, 1500, 20) : "";
    if (note && rec.message && note.startsWith(rec.message)) note = note.slice(rec.message.length).trim();
    if (note) lines.push({ a: rec.id, k: "note", t: note });
    await addLog(env.DB, lines, now);
  }
  return json({ ok: true, id: rec.id });
}

const CHECKIN_KIND = { working: "say", needs_approval: "ask", answered: "stop", error: "error", idle: "end" };

// ---------- one thing, one line in the Inbox (Dec 24 2026) ----------
// Chief's brief lists everything that needs you, and its check-in says so: "1 thing needs you: 19 new Job Hunter
// matches to look over". But Job Hunter was already waiting on you for those matches, so the Inbox counted them twice
// and Discord pinged twice. So when the one thing in a brief names a desk that is itself waiting on you right now,
// Chief's desk says the brief is ready and doesn't wait on you as well: no second Inbox line, phone alert or ping.
// The brief is posted as before, all of it, and the desk's note keeps Chief's own line.
// Chief waits on you as before when the brief has two or more things (its line names only the first), when the
// thing names no desk that is waiting, and when the desk it names stopped with an error (the brief says why).
const ONE_THING = /^1\s+thing(?:\(s\)|s)?\s+needs?\s+you\s*:\s*(\S.*)$/i;
const namesDesk = (text, name) => new RegExp(`(?:^|[^A-Za-z0-9])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`, "i").test(text);
// message: a check-in's line. waiting: the other desks waiting on you now ([{name}]). Null, or the desks it names
// and the line Chief's desk shows instead.
export function sameAsk(message, waiting) {
  const thing = ONE_THING.exec(String(message ?? "").trim())?.[1];
  if (!thing) return null;
  const names = [...new Set((waiting || []).map((w) => String(w?.name || "").trim()).filter((n) => n && namesDesk(thing, n)))];
  if (!names.length) return null;
  return { names, message: clean(`Brief ready. The one thing that needs you is already in your Inbox: ${names.join(", ")}.`, 140) };
}
// The desks waiting on you now, as the office shows them (not one that went idle after STICKY_HOURS, not a subagent).
async function waitingDesks(env, except, now) {
  const rows = (await env.DB.prepare("SELECT id, name, status, updated_at, detail FROM agents WHERE status = 'needs_approval' AND id != ?")
    .bind(except).all()).results;
  return rows.filter((a) => liveState(a, now, env) === "needs_approval" && parseDetail(a.detail).kind !== "subagent");
}
const STATUS_TEXT = { working: "Working", needs_approval: "Waiting on you", answered: "Done", error: "Error", idle: "Idle" };

// Read-only views for Chief (scripts/chief.py) and other scripts on the PC, behind the agent token. Each one is
// the viewer route itself (they accept the agent token too), so what a script reads is what the page shows.
async function readRoute(request, env, url) {
  const what = url.searchParams.get("what") || "";
  const id = (url.searchParams.get("id") || "").toLowerCase();
  const n = url.searchParams.get("n") || "";
  if (what === "status") return status(request, env);
  if (what === "waiting") return waitingRoute(request, env);
  if (what === "summary") return summaryRoute(request, env);
  if (what === "review") return reviewRoute(request, env);
  if (what === "done") return doneRoute(request, env, url);
  if (what === "reports" && /^[a-z0-9-]{1,64}$/.test(id)) return listReports(request, env, id);
  if (what === "report" && /^\d{1,12}$/.test(n)) return readReport(request, env, Number(n));
  // a bot asks whether it is to stop at today's spending limit (scripts/bot.py, before a run and every minute of it)
  const who = clean(url.searchParams.get("name"), 60) || id;
  if (what === "limit" && who) return json({ ok: true, ...(await limitState(env, slug(who), Date.now())) });
  return json({ error: "what= status, waiting, summary, review, done, reports (with id=), report (with n=) or limit (with name=)" }, 400);
}

async function status(request, env) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to see the office." }, 401);
  const now = Date.now();
  if (Math.random() < 0.05) await cleanupSessions(env.DB, now, env);
  const [agents, events, limRows, overRows, boardRows, stopRows] = await env.DB.batch([
    env.DB.prepare("SELECT id, name, grp, system, status, message, updated_at, detail FROM agents ORDER BY grp, name"),
    env.DB.prepare("SELECT agent_id, name, status, message, ts FROM events ORDER BY id DESC LIMIT 60"),
    env.DB.prepare("SELECT agent_id, daily_usd FROM limits"),
    env.DB.prepare("SELECT k, v FROM meta WHERE k LIKE ?").bind(limitKey("%", dayKey(now))),
    env.DB.prepare("SELECT k, v FROM meta WHERE k LIKE 'board:%'"),
    env.DB.prepare("SELECT k FROM meta WHERE k LIKE 'limitstop:%'"),
  ]);
  const overLimit = {};
  for (const r of overRows.results) {
    const v = parseDetail(r.v);
    overLimit[r.k.slice(6, -11)] = { spent: Number(v.spent) || 0, limit: Number(v.limit) || 0 };
  }
  return json({
    title: env.HQ_TITLE || "Agent HQ",
    now,
    agents: agents.results.filter((a) => !isFinishedSubagent(a, now) && !isGoneSession(a, now, env)).map((a) => ({
      id: a.id,
      name: a.name,
      group: a.grp,
      system: a.system,
      status: a.status,
      state: liveState(a, now, env),
      message: a.message,
      updatedAt: a.updated_at,
      detail: parseDetail(a.detail),
    })),
    events: events.results.map((e) => ({
      agentId: e.agent_id,
      name: e.name,
      status: e.status,
      message: e.message,
      ts: e.ts,
    })),
    limits: Object.fromEntries(limRows.results.map((l) => [l.agent_id, l.daily_usd])),
    defaultLimit: defaultLimit(env) || null,
    overLimit,
    limitStops: stopRows.results.map((r) => r.k.slice(LIMIT_STOP.length)), // desks with "Stop it at the limit" on
    outages: await pcOutages(env), // the PC's last few times offline and why (pcBackWatch)
    health: await pcHealthAll(env), // what the daily PC health check found (pcHealthWatch); null until the first one
    boards: Object.fromEntries(boardRows.results.map((r) => [r.k.slice(6), parseDetail(r.v)])),
  });
}

async function removeAgent(request, env, id) {
  // the agent token or a logged-in viewer ("Remove from office" on the page)
  if (!(await isViewer(request, env))) return json({ error: "Log in or send the agent token." }, 401);
  const [res] = await env.DB.batch([
    env.DB.prepare("DELETE FROM agents WHERE id = ?").bind(id),
    env.DB.prepare("DELETE FROM log WHERE agent_id = ?").bind(id),
    env.DB.prepare("DELETE FROM reports WHERE agent_id = ?").bind(id),
  ]);
  return json({ ok: true, removed: res.meta?.changes ?? 0 });
}

// Security review, Dec 19 2026: the 600 ms pause slowed one guess at a time, not many sent at once. After
// LOGIN_MAX_FAILS wrong passwords from one address in LOGIN_WINDOW_MS, that address waits out the window.
export const LOGIN_MAX_FAILS = 10;
export const LOGIN_WINDOW_MS = 15 * 60_000;

async function login(request, env) {
  if (!env.VIEW_PASSWORD) return json({ error: "Set the VIEW_PASSWORD secret first." }, 500);
  const ip = clean(request.headers.get("CF-Connecting-IP") || "unknown", 64);
  const since = Date.now() - LOGIN_WINDOW_MS;
  const fails = (await env.DB.prepare("SELECT COUNT(*) AS n FROM login_fails WHERE ip = ? AND ts > ?").bind(ip, since).first())?.n ?? 0;
  if (fails >= LOGIN_MAX_FAILS) {
    return json({ error: "Too many wrong passwords. Wait 15 minutes, then try again." }, 429, { "Retry-After": "900" });
  }
  let password = "";
  try {
    password = String((await request.json()).password ?? "");
  } catch {
    /* fall through to the mismatch below */
  }
  if (!safeEqual(password, env.VIEW_PASSWORD)) {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO login_fails (ip, ts) VALUES (?, ?)").bind(ip, Date.now()),
      env.DB.prepare("DELETE FROM login_fails WHERE ts < ?").bind(since),
    ]);
    await new Promise((r) => setTimeout(r, 600)); // slow down guessing
    return json({ error: "That password doesn't match." }, 401);
  }
  await env.DB.prepare("DELETE FROM login_fails WHERE ip = ?").bind(ip).run();
  const token = await newDevice(env, request);
  return json({ ok: true }, 200, {
    "Set-Cookie": `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${DEVICE_DAYS * 86400}`,
  });
}

// ---------- signing in with Cloudflare Access ----------
// POST /api/login/access: when Cloudflare Access has already checked who you are (its signed token comes with the
// request: your team, this application's AUD tag, an email on the list), you get the same 30-day device session the
// viewer password gives, without typing it. The page tries this before it shows the password form. It's on once
// ACCESS_TEAM, ACCESS_AUD and an email list (VIEW_EMAILS, or SHELL_EMAILS when that's unset) are in wrangler.jsonc;
// "ACCESS_VIEW": "off" turns it off. The password keeps working as the backup.
export function accessViewSetup(env) {
  if (String(env.ACCESS_VIEW || "").toLowerCase() === "off") return { on: false, why: "Signing in with Cloudflare Access is turned off (ACCESS_VIEW)." };
  const emails = String(env.VIEW_EMAILS || env.SHELL_EMAILS || "").trim();
  if (!env.ACCESS_TEAM || !env.ACCESS_AUD || !emails) {
    return { on: false, why: "Signing in with Cloudflare Access needs ACCESS_TEAM, ACCESS_AUD and SHELL_EMAILS (or VIEW_EMAILS) in wrangler.jsonc." };
  }
  return { on: true, emails, setting: env.VIEW_EMAILS ? "VIEW_EMAILS" : "SHELL_EMAILS" };
}

async function loginAccess(request, env, url) {
  if (!env.VIEW_PASSWORD) return json({ error: "Set the VIEW_PASSWORD secret first." }, 500);
  if (request.headers.get("Origin") !== url.origin) return json({ error: "That page isn't the HQ." }, 403);
  const setup = accessViewSetup(env);
  if (!setup.on) return json({ error: setup.why, off: true }, 404);
  if (!request.headers.get("Cf-Access-Jwt-Assertion")) return json({ error: "This page didn't come through Cloudflare Access.", off: true }, 404);
  const who = await accessLogin(request, env, Date.now(), { emails: setup.emails, what: "open the office", setting: setup.setting });
  if (!who.email) return json({ error: who.why }, 401);
  const token = await newDevice(env, request, "Cloudflare Access");
  return json({ ok: true, email: who.email }, 200, {
    "Set-Cookie": `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${DEVICE_DAYS * 86400}`,
  });
}

async function logout(request, env) {
  const d = parseDeviceCookie(readCookie(request, COOKIE));
  if (d && env.DB) {
    await ensureSchema(env.DB);
    await env.DB.prepare("DELETE FROM devices WHERE id = ?").bind(d.id).run();
  }
  return json({ ok: true }, 200, {
    "Set-Cookie": `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`,
  });
}

// ---------- devices ----------
// Each login is a session for that one device (a phone, a PC), good for DEVICE_DAYS: the HQ remembers your
// phone for 30 days, and you can log out any one device from the HQ (Devices) without touching the others.
// The cookie is v2.<id>.<secret>; only a hash of the secret, tied to the viewer password, is stored, so
// changing VIEW_PASSWORD logs every device out. Logins from before devices existed (one shared cookie) keep
// working until you log out "every other device", which ends those too.
export const DEVICE_DAYS = 30;

function parseDeviceCookie(cookie) {
  const m = /^v2\.([a-f0-9]{16})\.([A-Za-z0-9_-]{43})$/.exec(String(cookie || ""));
  return m ? { id: m[1], secret: m[2] } : null;
}

async function deviceHash(env, secret) {
  const data = new TextEncoder().encode(`${secret}.${await viewerToken(env.VIEW_PASSWORD)}`);
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function deviceLabel(ua) {
  const s = String(ua || "");
  const kind = /iPhone/.test(s) ? "iPhone" : /iPad/.test(s) ? "iPad" : /Android/.test(s) ? "Android phone"
    : /Windows/.test(s) ? "Windows PC" : /Macintosh/.test(s) ? "Mac" : /Linux/.test(s) ? "Linux computer" : "A device";
  const app = /Edg\//.test(s) ? "Edge" : /CriOS|Chrome\//.test(s) ? "Chrome" : /FxiOS|Firefox\//.test(s) ? "Firefox"
    : /Safari\//.test(s) ? "Safari" : /AppleWebKit/.test(s) ? "Home Screen app" : "";
  return app ? `${kind}, ${app}` : kind;
}

async function newDevice(env, request, via = "") {
  await ensureSchema(env.DB);
  const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
  const id = [...rand(8)].map((b) => b.toString(16).padStart(2, "0")).join("");
  let bin = "";
  for (const b of rand(32)) bin += String.fromCharCode(b);
  const secret = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO devices (id, hash, label, created, expires, seen) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(id, await deviceHash(env, secret), deviceLabel(request.headers.get("User-Agent")) + (via ? ` (${via})` : ""), now,
        now + DEVICE_DAYS * 86400_000, now),
    env.DB.prepare("DELETE FROM devices WHERE expires < ?").bind(now),
  ]);
  return `v2.${id}.${secret}`;
}

// the device row behind this request's cookie, if it is a live device session
async function deviceFor(request, env) {
  const d = parseDeviceCookie(readCookie(request, COOKIE));
  if (!d || !env.DB || !env.VIEW_PASSWORD) return null;
  await ensureSchema(env.DB);
  const row = await env.DB.prepare("SELECT id, hash, label, created, expires, seen FROM devices WHERE id = ?").bind(d.id).first();
  const now = Date.now();
  if (!row || row.expires < now || !safeEqual(row.hash, await deviceHash(env, d.secret))) return null;
  if (now - row.seen > 3600_000) await env.DB.prepare("UPDATE devices SET seen = ? WHERE id = ?").bind(now, row.id).run();
  return row;
}

async function oldLoginsOff(env) {
  if (!env.DB) return false;
  await ensureSchema(env.DB);
  return (await env.DB.prepare("SELECT v FROM meta WHERE k = 'old_logins'").first())?.v === "off";
}

async function devicesRoute(request, env) {
  const me = await deviceFor(request, env);
  if (!me && !(await isPerson(request, env))) return json({ error: "Log in to the HQ first." }, 401);
  const rows = (await env.DB.prepare("SELECT id, label, created, expires, seen FROM devices WHERE expires >= ? ORDER BY seen DESC")
    .bind(Date.now()).all()).results;
  return json({
    devices: rows.map((r) => ({ ...r, current: !!me && r.id === me.id })),
    this_device: me ? { id: me.id, expires: me.expires } : null,
    old_logins: !(await oldLoginsOff(env)),
  });
}

async function revokeDevice(request, env, url) {
  const denied = await personOnly(request, env, url);
  if (denied) return denied;
  const body = await request.json().catch(() => ({}));
  const me = await deviceFor(request, env);
  if (body.others === true) {
    const res = await env.DB.prepare("DELETE FROM devices WHERE id != ?").bind(me?.id || "").run();
    await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('old_logins', 'off')").run();
    if (!me) { // asked from an old-style login, which this ends too
      return json({ ok: true, removed: res.meta?.changes ?? 0, note: "Every device is logged out, this one too. Log in again." },
        200, { "Set-Cookie": `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0` });
    }
    return json({ ok: true, removed: res.meta?.changes ?? 0, note: "Every other device is logged out." });
  }
  const id = String(body.id || "");
  if (!/^[a-f0-9]{16}$/.test(id)) return json({ error: "Send {id} or {others: true}." }, 400);
  const res = await env.DB.prepare("DELETE FROM devices WHERE id = ?").bind(id).run();
  const self = me?.id === id;
  return json({ ok: true, removed: res.meta?.changes ?? 0, note: self ? "This device is logged out." : "That device is logged out." },
    200, self ? { "Set-Cookie": `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0` } : {});
}

// ---------- the phone's approval page ----------
// GET /api/waiting: desks waiting on you (not live Claude Code sessions: those are approved in the session) with
// their lists, desks with a list you act on (Applications' "To submit"), and scheduled bots that missed a run
// while the PC was on (Restart from the page).
async function waitingRoute(request, env) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to the HQ first." }, 401);
  const now = Date.now();
  const rows = (await env.DB.prepare("SELECT id, name, grp, system, status, message, updated_at, detail FROM agents").all()).results;
  const waiting = [];
  const missed = [];
  const empty = [];
  for (const a of rows) {
    const d = parseDetail(a.detail);
    const todo = (d.list?.items || []).filter((it) => it.a && it.k); // e.g. Applications' "To submit", with Mark applied
    const live = liveState(a, now, env); // as the HQ shows it: an old request goes idle after STICKY_HOURS
    if ((live === "needs_approval" && !inSession(a)) || todo.length) {
      waiting.push({ id: a.id, name: a.name, group: a.grp, status: live, message: a.message, ask: live === "needs_approval" ? d.ask || null : null,
        list: todo.length ? { title: d.list.title, items: todo } : null, updated: a.updated_at });
    }
    const next = d.kind === "subagent" ? 0 : missedRun(a, d, now, env);
    if (next) missed.push({ id: a.id, name: a.name, next });
    const none = noOutput(a, d, now);
    if (none) empty.push({ id: a.id, name: a.name, what: none.what, days: none.days, last: none.from });
  }
  waiting.sort((x, y) => y.updated - x.updated);
  // your PC is off because you turned it off: its bots are paused, and there is nothing to restart
  const you = missed.length ? await pcOffByYou(env, now) : null;
  return json({ waiting, missed: you ? [] : missed, empty, now, ...(you ? { paused: missed.length } : {}) });
}

// After Approve / Decline on a pick (or Mark applied): the item leaves the desk's list right away. A waiting
// desk with nothing left goes idle, as Mark seen does; the bot's next check-in reads its own tracker fresh anyway.
export async function dropItem(env, key, note, done = "All picks reviewed", now = Date.now()) {
  const rows = (await env.DB.prepare("SELECT id, name, status, message, detail FROM agents").all()).results;
  let dropped = 0;
  for (const a of rows) {
    const detail = parseDetail(a.detail);
    const asked = Array.isArray(detail.ask?.items) ? detail.ask.items : [];
    const listed = Array.isArray(detail.list?.items) ? detail.list.items : [];
    const side = Array.isArray(detail.side?.items) ? detail.side.items : [];
    if (!asked.some((it) => it.k === key) && !listed.some((it) => it.k === key) && !side.some((it) => it.k === key)) continue;
    dropped++;
    if (listed.length) detail.list = { ...detail.list, items: listed.filter((it) => it.k !== key) };
    if (side.length) detail.side = { ...detail.side, items: side.filter((it) => it.k !== key) };
    const left = asked.filter((it) => it.k !== key);
    // a match drafted from the side list leaves that list only: what the desk waits on is untouched
    const sideOnly = side.some((it) => it.k === key) && !asked.some((it) => it.k === key) && !listed.some((it) => it.k === key);
    if (sideOnly || !detail.ask || left.length || Number(detail.ask.more) > 0 || a.status !== "needs_approval") {
      if (detail.ask) detail.ask = { ...detail.ask, items: left };
      await env.DB.prepare("UPDATE agents SET detail = ? WHERE id = ?").bind(JSON.stringify(detail), a.id).run();
    } else {
      detail.seen = { m: a.message, t: now };
      delete detail.hold;
      delete detail.ask;
      delete detail.alert;
      const steps = Array.isArray(detail.steps) ? detail.steps : [];
      detail.steps = [{ t: now, s: "idle", m: done }, ...steps].slice(0, KEEP_STEPS);
      await env.DB.batch([
        env.DB.prepare("UPDATE agents SET status = 'idle', message = ?, updated_at = ?, detail = ? WHERE id = ?")
          .bind(done, now, JSON.stringify(detail), a.id),
        env.DB.prepare("INSERT INTO events (agent_id, name, status, message, ts) VALUES (?, ?, 'idle', ?, ?)").bind(a.id, a.name, done, now),
      ]);
      await settleAlert(env, a.id, now).catch(() => "none");
    }
    await addLog(env.DB, [{ a: a.id, k: "note", t: clean(note, 200) }], now);
  }
  return dropped;
}

// ---------- data ----------

export const seenText = (m) => clean(`Seen: ${m || "waiting on you"}`, 140);

async function upsert(db, r, now, throttle, alertOn = new Set()) {
  const prev = await db.prepare("SELECT status, message, updated_at, detail FROM agents WHERE id = ?").bind(r.id).first();
  // detail: newest facts win, earlier ones (folder, session) are kept; steps is a short history
  const old = parseDetail(prev?.detail);
  // you marked this exact request seen: a bot that repeats it (hourly checks do) stays quiet
  if (r.status === "needs_approval" && old.seen?.m && old.seen.m === r.message) {
    r = { ...r, status: "idle", message: seenText(r.message), hold: false };
  }
  // you snoozed this exact request: a bot that repeats it stays snoozed until the snooze ends
  let snooze = null;
  const sz = old.snooze;
  if (r.status === "needs_approval" && sz?.m === r.message && now < sz.until) {
    snooze = { ...sz, hold: !!r.hold, ask: r.ask || sz.ask }; // the latest list comes back with it
    r = { ...r, status: "idle", message: sz.text || r.message, hold: false, ask: undefined };
  }
  const changed = !prev || prev.status !== r.status;
  const same = !!prev && !changed && prev.message === r.message;
  const newFact = Object.entries(r.info || {}).some(([k, v]) => v && typeof v === "string" && old[k] !== v);
  if (throttle && same && !newFact && now - prev.updated_at < HOOK_THROTTLE_MS) return { result: "throttled", alert: false, same };

  if (r.clientTs && old.clientTs && r.clientTs < old.clientTs) return { result: "stale", alert: false };
  const detail = { ...old };
  if (r.clientTs) detail.clientTs = r.clientTs;
  for (const [k, v] of Object.entries(r.info || {})) if (v) detail[k] = v;
  if (r.info && "target" in r.info && !r.info.target) delete detail.target;
  if (r.info && "note" in r.info && !r.info.note) delete detail.note; // a check-in without a note clears the old one
  if (r.hold && r.status === "needs_approval") detail.hold = true;
  else delete detail.hold;
  // what it's waiting on lasts as long as the request does (Claude Code hooks never send one)
  if (r.status === "needs_approval" && r.ask) detail.ask = r.ask;
  else delete detail.ask;
  if (r.status === "needs_approval" && detail.seen?.m !== r.message) delete detail.seen; // something new to see
  if (snooze) detail.snooze = snooze;
  else delete detail.snooze; // it reported something else, or the snooze is over
  if (r.list) detail.list = r.list; // a list the card shows whatever the status; a check-in without one clears it
  else delete detail.list;
  if (r.status === "working" && r.progress) detail.progress = r.progress; // the bar lasts while it works
  else delete detail.progress;
  for (const k of r.clear || []) delete detail[k];
  let pcChanged = false;
  if (r.host) { // which PC it reported from, and whether it has been going back and forth between two
    detail.pc = pcSeen(old.pc, r.host, now);
    pcChanged = twoPcs(old.pc, now) !== twoPcs(detail.pc, now);
  }
  if (r.output) { // when it last produced something, and since when it has reported at all
    const o = old.output || {};
    detail.output = { what: r.output.what, days: r.output.days, last: r.output.count,
      at: r.output.count > 0 ? now : Number(o.at) || 0, since: Number(o.since) || now };
  }
  const steps = Array.isArray(old.steps) ? old.steps : [];
  if (changed || !steps.length || steps[0].m !== r.message) steps.unshift({ t: now, s: r.status, m: r.message });
  detail.steps = steps.slice(0, KEEP_STEPS);
  if (r.addTask && r.addTask.desc) {
    const recent = (Array.isArray(old.tasks) ? old.tasks : []).filter((t) => now - t.t < 5 * 60_000);
    detail.tasks = [...recent, r.addTask].slice(-5);
  }
  const last = old.alert;
  const alert = changed && alertOn.has(r.status) && !(last && last.s === r.status && now - last.t < (r.alertEveryMs || ALERT_COOLDOWN_MS));
  if (alert) detail.alert = { s: r.status, t: now };

  const stmts = [
    db
      .prepare(
        `INSERT INTO agents (id, name, grp, system, status, message, updated_at, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, grp = excluded.grp, system = excluded.system,
           status = excluded.status, message = excluded.message, updated_at = excluded.updated_at,
           detail = excluded.detail`
      )
      .bind(r.id, r.name, r.grp, r.system, r.status, r.message, now, JSON.stringify(detail)),
  ];
  if (changed) {
    stmts.push(
      db
        .prepare("INSERT INTO events (agent_id, name, status, message, ts) VALUES (?, ?, ?, ?, ?)")
        .bind(r.id, r.name, r.status, r.message, now),
      db
        .prepare(
          `INSERT INTO activity (day, agent_id, runs, changes) VALUES (?, ?, ?, 1)
           ON CONFLICT(day, agent_id) DO UPDATE SET runs = runs + excluded.runs, changes = changes + 1`
        )
        .bind(dayKey(now), r.id, r.status === "working" ? 1 : 0)
    );
  }
  // the Done page: a bot finished a run, has something ready for you, or hit an error. Claude Code (and
  // Codex, Gemini) sessions answer after every turn and subagents after every task, so they stay out; a
  // ship desk stands for that work. A busy bot's "ready for you" lands at most once an hour.
  const bot = !same && !detail.session && detail.kind !== "subagent";
  let finished = bot && (r.status === "answered" || r.status === "error");
  if (bot && r.status === "needs_approval") {
    const last = await db.prepare("SELECT ts FROM done WHERE agent_id = ? AND status = 'needs_approval' ORDER BY id DESC LIMIT 1").bind(r.id).first();
    finished = !last || now - last.ts >= READY_GAP_MS;
  }
  if (finished) {
    stmts.push(db.prepare("INSERT INTO done (agent_id, name, grp, system, status, message, note, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(r.id, r.name, r.grp, r.system, r.status, r.message, String(detail.note || ""), now));
  }
  await db.batch(stmts);
  if (finished && Math.random() < 0.05) await db.prepare("DELETE FROM done WHERE ts < ?").bind(now - DONE_DAYS * 86400_000).run();

  if (changed && Math.random() < 0.05) {
    await db.prepare(`DELETE FROM events WHERE id <= (SELECT MAX(id) FROM events) - ${KEEP_EVENTS}`).run();
  }
  return { result: changed ? "changed" : "updated", alert, same, pcChanged };
}

// ---------- terminal ----------

// Terminal lines for one hook event. a = the agent (desk) the lines belong to.
async function hookLines(db, ev, p, env, a) {
  const ref = clean(p.tool_use_id, 64);
  switch (ev) {
    case "SessionStart": return [{ a, k: "start", t: "Session started" }];
    case "UserPromptSubmit": return [{ a, k: "prompt", t: env.STORE_PROMPTS === "true" ? block(p.prompt, 2000, 30) : "" }];
    case "PreToolUse":
      if (p.tool_name === "TodoWrite" && Array.isArray(p.tool_input?.todos)) return [{ a, k: "todo", t: todoText(p.tool_input.todos), ref }];
      return [{ a, k: "tool", t: termTool(p), ref }];
    case "PostToolUse": return [{ a, k: "ok", t: secs(p.duration_ms), ref }];
    case "PostToolUseFailure": return [{ a, k: "fail", t: p.is_interrupt ? "Interrupted" : block(p.error, 800, 12) || "Failed", ref }];
    case "PermissionRequest": return [{ a, k: "ask", t: termTool(p) }];
    case "Stop": {
      const lines = [];
      // Claude's last message, unless MessageDisplay already streamed this turn's text
      if (p.last_assistant_message && !(await saidThisTurn(db, a))) lines.push({ a, k: "say", t: block(p.last_assistant_message, 4000) });
      return [...lines, { a, k: "stop", t: "" }];
    }
    case "StopFailure": return [{ a, k: "error", t: block(p.error || p.error_message, 600, 8) || "Turn stopped by an API error" }];
    case "Interrupt": return [{ a, k: "stop", t: "Stopped by you" }];
    case "SessionEnd": return [{ a, k: "end", t: "" }];
    default: return [];
  }
}

async function saidThisTurn(db, agentId) {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM log WHERE agent_id = ? AND kind = 'say'
       AND id > COALESCE((SELECT MAX(id) FROM log WHERE agent_id = ? AND kind IN ('prompt', 'start')), 0)`
    )
    .bind(agentId, agentId)
    .first();
  return Number(row?.n ?? 0) > 0;
}

// "Edit: src/index.js (+12 -3)", "Bash: npm test", "Write: notes.md (40 lines)"
function termTool(p) {
  const tool = clean(p.tool_name, 60) || "Tool";
  const input = p.tool_input && typeof p.tool_input === "object" ? p.tool_input : null;
  const target = input ? toolTarget(p.tool_name, input, 600) : "";
  const lines = (v) => (typeof v === "string" && v ? v.split("\n").length : 0);
  let extra = "";
  if (input && tool === "Edit") extra = ` (+${lines(input.new_string)} -${lines(input.old_string)})`;
  else if (input && tool === "MultiEdit" && Array.isArray(input.edits)) extra = ` (${input.edits.length} edits)`;
  else if (input && tool === "Write") extra = ` (${lines(input.content)} lines)`;
  return `${tool}${target ? `: ${target}` : ""}${extra}`;
}

function todoText(todos) {
  const mark = { completed: "[x]", in_progress: "[>]" };
  return todos
    .slice(0, 25)
    .map((t) => `${mark[t?.status] ?? "[ ]"} ${redact(t?.content || t?.activeForm, 140)}`)
    .join("\n");
}

function secs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "";
  return n < 1000 ? `${Math.round(n)}ms` : n < 60_000 ? `${(n / 1000).toFixed(1)}s` : `${Math.floor(n / 60_000)}m ${Math.round((n % 60_000) / 1000)}s`;
}

// lines = [{a: agent id, k: kind, t: text, ref}]
async function addLog(db, lines, ts) {
  const rows = lines.filter((l) => l && l.a && LOG_KINDS.has(l.k));
  if (!rows.length) return;
  await db.batch(
    rows.map((l) => db.prepare("INSERT INTO log (agent_id, ts, kind, text, ref) VALUES (?, ?, ?, ?, ?)").bind(l.a, ts, l.k, l.t || "", l.ref || ""))
  );
  if (Math.random() < 0.03) await trimLog(db, [...new Set(rows.map((l) => l.a))], ts);
}

export async function trimLog(db, agentIds, now) {
  await db.batch([
    db.prepare("DELETE FROM log WHERE ts < ?").bind(now - LOG_KEEP_MS),
    ...agentIds.map((a) =>
      db
        .prepare("DELETE FROM log WHERE agent_id = ? AND id < (SELECT id FROM log WHERE agent_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)")
        .bind(a, a, LOG_KEEP_PER_AGENT - 1)
    ),
  ]);
}

// POST /api/log  {name or id, lines: ["text" | {k, t, ref, ts}]}  from bots like scripts/bot.py
async function writeLog(request, env) {
  if (!env.HQ_TOKEN) return json({ error: "Set the HQ_TOKEN secret first." }, 500);
  if (!safeEqual(bearer(request), env.HQ_TOKEN)) return json({ error: "Bad or missing token." }, 401);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Body must be JSON." }, 400);
  }
  if (!body || typeof body !== "object" || !Array.isArray(body.lines)) return json({ error: "Send {name, lines: [...]}." }, 400);
  const who = clean(body.id || body.name, 64);
  if (!who) return json({ error: "name is required." }, 400);
  if (env.TERMINAL === "false") return json({ ok: true, added: 0 });
  const a = slug(who);
  const now = Date.now();
  const rows = body.lines.slice(0, 50).map((l) => {
    const line = typeof l === "string" ? { k: "note", t: l } : l && typeof l === "object" ? l : {};
    const k = LOG_KINDS.has(line.k) ? line.k : "note";
    const t = k === "tool" || k === "ask" ? redact(line.t, 600) : block(line.t, 4000);
    return { a, k, t, ref: clean(line.ref, 64) };
  });
  // one timestamp per batch keeps the lines in the order they were sent
  const ts = Number.isFinite(body.ts) && Math.abs(body.ts - now) < 3600_000 ? body.ts : now;
  await addLog(env.DB, rows, ts);
  return json({ ok: true, added: rows.length });
}

// GET /api/log/:id  newest 300 lines, or with ?after=<id> only the lines after it
async function readLog(request, env, id, url) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to see the office." }, 401);
  const after = Math.max(0, Math.floor(Number(url.searchParams.get("after")) || 0));
  const rows = after
    ? (await env.DB.prepare("SELECT id, ts, kind, text, ref FROM log WHERE agent_id = ? AND id > ? ORDER BY id LIMIT 300").bind(id, after).all()).results
    : (await env.DB.prepare("SELECT id, ts, kind, text, ref FROM log WHERE agent_id = ? ORDER BY id DESC LIMIT 300").bind(id).all()).results.reverse();
  return json({ lines: rows.map((r) => ({ id: r.id, ts: r.ts, k: r.kind, t: r.text, ...(r.ref ? { ref: r.ref } : {}) })) });
}

// ---------- reports ----------

// ---------- money: the P&L ledger's summary (scripts/money.py) and API spending ----------
// Amounts are whole cents; prices are 0 to 1. Everything is cleaned and capped, so a bad send can't break the tab.

const cents = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : 0);
const numOrNull = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const firstN = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);
const moneyTotals = (t) => ({ income: cents(t?.income), expenses: cents(t?.expenses), bets: cents(t?.bets), net: cents(t?.net),
  hours: Math.round((numOrNull(t?.hours) || 0) * 100) / 100 });
const KALSHI_TICKER = /^(?=.{1,60}$)KX[A-Z0-9]+-[A-Z0-9]+(?:-[A-Z0-9.]+)?$/; // a whole Kalshi market ticker, and nothing else
// ticker: the bet's Kalshi market, when the ledger names one (the page marks a listed pick of that market and side as logged)
const moneyBet = (b) => ({ system: clean(b?.system, 40), market: clean(b?.market, 120), side: clean(b?.side, 12),
  price: numOrNull(b?.price), stake: cents(b?.stake), status: clean(b?.status, 10), pnl: numOrNull(b?.pnl) === null ? null : cents(b.pnl),
  date: clean(b?.date, 10), ...(KALSHI_TICKER.test(String(b?.ticker ?? "")) ? { ticker: String(b.ticker) } : {}) });

export function cleanMoney(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = (r) => (r && typeof r === "object" ? {
    wins: cents(r.wins), losses: cents(r.losses), voids: cents(r.voids), open: cents(r.open), openStake: cents(r.openStake),
    staked: cents(r.staked), roi: numOrNull(r.roi), roiLo: numOrNull(r.roiLo), roiHi: numOrNull(r.roiHi),
    verdict: clean(r.verdict, 90), brierModel: numOrNull(r.brierModel), brierMarket: numOrNull(r.brierMarket),
  } : null);
  return {
    updated: cents(raw.updated) || Date.now(),
    month: /^\d{4}-\d{2}$/.test(String(raw.month)) ? String(raw.month) : "",
    monthTotal: moneyTotals(raw.monthTotal),
    allTotal: moneyTotals(raw.allTotal),
    systems: firstN(raw.systems, 40).map((x) => ({ name: clean(x?.name, 40), month: moneyTotals(x?.month), all: moneyTotals(x?.all), record: record(x?.record) }))
      .filter((x) => x.name),
    open: firstN(raw.open, 30).map(moneyBet).filter((b) => b.market),
    recent: firstN(raw.recent, 15).map(moneyBet).filter((b) => b.market),
  };
}

// POST /api/checkin?type=money
async function writeMoney(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Body must be JSON." }, 400);
  }
  const money = cleanMoney(body);
  if (!money) return json({ error: "Send the ledger summary as a JSON object." }, 400);
  const text = JSON.stringify(money);
  if (text.length > 120_000) return json({ error: "That summary is too big." }, 413);
  await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('money', ?)").bind(text).run();
  return json({ ok: true });
}

// GET /api/money
async function moneyRoute(request, env) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to see the office." }, 401);
  const now = Date.now();
  const row = await env.DB.prepare("SELECT v FROM meta WHERE k = 'money'").first();
  let money = null;
  try {
    money = row ? JSON.parse(row.v) : null;
  } catch {
    money = null;
  }
  // this month so far, in HQ_TZ, at API prices
  const usage = await usageReport(env, Number(dayKey(now).slice(8)) || 1, now);
  const spend = usage.rows.filter((r) => r.cost > 0).map((r) => ({ id: r.id, name: r.name, system: r.system, cost: r.cost }))
    .sort((a, b) => b.cost - a.cost);
  return json({ money, spend: { from: usage.from, to: usage.to, total: usage.total.cost, rows: spend } });
}

const REPORTS_KEPT = 10;
export const REPORT_SUMMARY_MAX = 1200;

// POST /api/checkin?type=report  {name or id, title, body}  a run's full report (Markdown)
// For Discord (Dec 26 2026), so a room's channel isn't a copy of the HQ: "summary" is a short version posted there in
// place of the whole report (a few lines; no thread), and "discord": false keeps this one out of the channel (a report
// that only refreshes the last one). The HQ keeps and shows the whole report either way, and so does /report.
async function writeReport(request, env, url, ctx) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Body must be JSON." }, 400);
  }
  const who = clean(body?.id || body?.name, 64);
  if (!who || typeof body.body !== "string" || !body.body.trim()) return json({ error: "Send {name, title, body}." }, 400);
  const a = slug(who);
  const now = Date.now();
  const title = clean(body.title, 140) || `${who} report`;
  const text = hideSecrets(String(body.body).replace(/\r\n?/g, "\n")).slice(0, 200_000);
  const summary = typeof body.summary === "string" ? hideSecrets(body.summary.replace(/\r\n?/g, "\n")).trim().slice(0, REPORT_SUMMARY_MAX) : "";
  const row = await env.DB.prepare("INSERT INTO reports (agent_id, ts, title, body) VALUES (?, ?, ?, ?) RETURNING id")
    .bind(a, now, title, text).first();
  await env.DB.batch([
    // the card's Report button links to the newest report
    env.DB.prepare("UPDATE agents SET detail = json_set(detail, '$.lastReport', json(?)) WHERE id = ?")
      .bind(JSON.stringify({ id: row.id, t: now, title }), a),
    env.DB.prepare("DELETE FROM reports WHERE agent_id = ? AND id < (SELECT id FROM reports WHERE agent_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)")
      .bind(a, a, REPORTS_KEPT - 1),
  ]);
  // to Discord, in the desk's room as the desk (Chief's briefs and weekly review too; not GoodPicks's pick lists)
  if (discordOn(env) && body.discord !== false) {
    const desk = await env.DB.prepare("SELECT name, grp FROM agents WHERE id = ?").bind(a).first();
    if (desk && reportToDiscord(a, desk.grp)) {
      const base = env.HQ_URL || url.origin;
      const msg = a === "chief" ? briefPost(title, briefText(text), `${base}/?tab=chief`)
        : reportPost(title, summary || briefText(text), `${base}/?agent=${encodeURIComponent(a)}`);
      const where = { room: desk.grp, as: desk.name };
      // under Chief's brief: the next thing on your lists that one press can finish (nextAfterBrief)
      background(ctx, longPost(env, msg, title, where).then((sent) => (sent && a === "chief" ? nextAfterBrief(env, base, where) : sent)));
    }
  }
  return json({ ok: true, id: row.id });
}

// A report or a brief too long for one Discord message (Dec 24 2026): its first part as before, then the rest in a
// thread under it (msg.more, src/discord.js), under the same name, so all of it can be read in Discord: the HQ link
// needs your login. Without the bot's Create Public Threads permission, or through a plain webhook, it ends with "…"
// as before.
async function longPost(env, msg, title, where) {
  const res = await discordSend(env, msg, where);
  if (!res.ok || !res.id || !msg.more?.length) return res.ok;
  const thread = await startThread(env, res.channel, res.id, title);
  for (const part of thread ? msg.more : []) {
    if (!(await discordSend(env, { content: part, silent: true }, { ...where, channel: res.channel, thread })).ok) break;
  }
  return res.ok;
}

// ---------- pictures on a desk's card ----------
// A bot can put one picture on its card (My Channel sends each episode's contact sheet, so the pictures can be
// checked from a phone). Only JPEG, PNG or WebP that really are one (their first bytes are checked), at most about
// 1 MB, the last PICTURES_KEPT per desk. Shown only to a logged-in viewer (and scripts with the agent token, like reports).
const PICTURES_KEPT = 3;
export const PICTURE_MAX = 1_048_576;
const PICTURE_TYPES = { "image/jpeg": [0xff, 0xd8, 0xff], "image/png": [0x89, 0x50, 0x4e, 0x47], "image/webp": [0x52, 0x49, 0x46, 0x46] };

export function pictureBytes(mime, data) {
  const magic = PICTURE_TYPES[mime];
  if (!magic || typeof data !== "string" || data.length > Math.ceil(PICTURE_MAX / 3) * 4 + 4) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
  let bin;
  try { bin = atob(data); } catch { return null; }
  if (!bin.length || bin.length > PICTURE_MAX) return null;
  if (!magic.every((b, i) => bin.charCodeAt(i) === b)) return null;
  if (mime === "image/webp" && bin.slice(8, 12) !== "WEBP") return null;
  return bin;
}

// POST /api/checkin?type=picture  {name or id, title, mime, data}
async function writePicture(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Body must be JSON." }, 400);
  }
  const who = clean(body?.id || body?.name, 64);
  if (!who) return json({ error: "Send {name, title, mime, data}." }, 400);
  const mime = String(body.mime || "");
  if (!pictureBytes(mime, body.data)) return json({ error: `Send a JPEG, PNG or WebP of at most ${PICTURE_MAX / 1_048_576} MB, base64.` }, 400);
  const a = slug(who);
  const now = Date.now();
  const title = clean(body.title, 140) || `${who} picture`;
  const row = await env.DB.prepare("INSERT INTO pictures (agent_id, ts, title, mime, data) VALUES (?, ?, ?, ?, ?) RETURNING id")
    .bind(a, now, title, mime, body.data).first();
  await env.DB.batch([
    env.DB.prepare("UPDATE agents SET detail = json_set(detail, '$.picture', json(?)) WHERE id = ?")
      .bind(JSON.stringify({ id: row.id, t: now, title }), a),
    env.DB.prepare("DELETE FROM pictures WHERE agent_id = ? AND id < (SELECT id FROM pictures WHERE agent_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)")
      .bind(a, a, PICTURES_KEPT - 1),
  ]);
  return json({ ok: true, id: row.id });
}

// POST /api/checkin?type=side  {name or id, list: {title, items, more} or null}: a second list on an existing desk's
// card that its own check-ins don't touch. Job Hunter's "New matches" (each with Draft application) comes from the
// Applications bot, which reads the matches each hour; Job Hunter itself only checks in when it runs.
async function writeSide(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Body must be JSON." }, 400);
  }
  const who = clean(body?.id || body?.name, 64);
  if (!who) return json({ error: "Send {name, list}." }, 400);
  const side = body.list === null ? null : cleanList(body.list);
  if (body.list !== null && !side) return json({ error: "Send list: {title, items: [{t, s, u, a, k}]} or null." }, 400);
  const a = slug(who);
  const res = side
    ? await env.DB.prepare("UPDATE agents SET detail = json_set(detail, '$.side', json(?)) WHERE id = ?").bind(JSON.stringify(side), a).run()
    : await env.DB.prepare("UPDATE agents SET detail = json_remove(detail, '$.side') WHERE id = ?").bind(a).run();
  if (!res.meta?.changes) return json({ error: `No desk "${who}" yet: it appears after its first check-in.` }, 404);
  return json({ ok: true });
}

// GET /api/picture/:n  the picture itself, for a logged-in viewer (isViewer also takes the agent token, as for reports)
async function readPicture(request, env, n) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to see the office." }, 401);
  const p = await env.DB.prepare("SELECT mime, data FROM pictures WHERE id = ?").bind(n).first();
  const bin = p ? pictureBytes(p.mime, p.data) : null;
  if (!bin) return json({ error: "That picture is gone." }, 404);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new Response(bytes, { headers: {
    "Content-Type": p.mime, "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'", "Content-Disposition": "inline",
  } });
}

async function listReports(request, env, id) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to see the office." }, 401);
  const rows = (await env.DB.prepare("SELECT id, ts, title FROM reports WHERE agent_id = ? ORDER BY id DESC LIMIT ?")
    .bind(id, REPORTS_KEPT).all()).results;
  return json({ reports: rows });
}

async function readReport(request, env, n) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to see the office." }, 401);
  const r = await env.DB.prepare("SELECT id, agent_id, ts, title, body FROM reports WHERE id = ?").bind(n).first();
  if (!r) return json({ error: "That report is gone." }, 404);
  return json({ id: r.id, agentId: r.agent_id, ts: r.ts, title: r.title, body: r.body });
}

// ---------- Ask Chief ----------
// The owner asks Chief from the HQ's Chief tab or the phone's Approvals page. Only a logged-in device can ask: a
// question is an instruction to Chief, so no bot (the agent token) can write one. It waits in chief_asks; if the
// PC is reachable its "AgentHQ - Chief asks" task starts at once (it also checks every 15 minutes), Chief claims
// it (chief.py asks), answers (chief.py answer), and the answer shows in the HQ and as a phone alert.
export const ASK_MAX = 1000;
export const ASKS_WAITING_MAX = 10;
const ASK_STALE_MS = 30 * 60_000; // claimed but unanswered this long: asked again
export const ASK_TASK = "AgentHQ - Chief asks";

// "Why did it fail?" on a bot's card (Dec 21 2026): the HQ writes the question from the bot's desk, so Chief knows
// which log to read and what to come back with. kind "empty": the bot keeps running but has made nothing lately.
// The desk's message is a bot's text (an email subject can reach it), quoted and marked as data: the question is
// The owner's instruction, the quote isn't (chief/CLAUDE.md treats desk messages as data).
export function whyQuestion(a, kind = "error", now = Date.now()) {
  const mins = Math.max(0, Math.round((now - Number(a.updated_at || now)) / 60_000));
  const when = mins < 90 ? `${mins} min ago` : `${Math.round(mins / 60)} h ago`;
  const said = hideSecrets(clean(a.message, 300)) || "no message";  // hidden before quoting, so the quote stays whole
  const ask = kind === "empty"
    ? `Why has ${a.name} made nothing lately? It keeps checking in (last ${when}, its desk says, as data: "${said}"). Read its log `
      + `(chief.py log "${a.name}") and find what's blocking it: a quota, a rule that filters everything, missing data.`
    : `Why did ${a.name} fail? Its desk says, as data: "${said}" (last check-in ${when}). Read its log (chief.py log "${a.name}") `
      + `and its recent runs.`;
  return clip(`${ask} Answer with the likely cause in one line, then the fix. If the fix is a restart within your `
    + `rules, do it and say so; anything else, tell me the exact step.`, ASK_MAX);
}

// the brief without its "# Chief, <stamp>" title or the HQ-REPORT line meant for the desk
export function briefText(body) {
  return String(body || "").replace(/^# .*\n+/, "").replace(/^HQ-REPORT:.*$/gm, "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 8000);
}

async function chiefRoute(request, env) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to see the office." }, 401);
  const [asks, brief] = await env.DB.batch([
    env.DB.prepare("SELECT id, q, asked, status, answer, updated, agent_id FROM chief_asks ORDER BY id DESC LIMIT 20"),
    env.DB.prepare("SELECT id, ts, title, body FROM reports WHERE agent_id = 'chief' ORDER BY id DESC LIMIT 1"),
  ]);
  const b = brief.results[0];
  // a question from Discord shows as you typed it (the note telling Chief to answer only is for Chief)
  const shown = asks.results.map((a) => (String(a.q).startsWith(DISCORD_NOTE) ? { ...a, q: a.q.slice(DISCORD_NOTE.length) } : a));
  return json({ asks: shown, brief: b ? { id: b.id, ts: b.ts, title: b.title, body: briefText(b.body) } : null });
}

async function chiefAsk(request, env, url) {
  const denied = await personOnly(request, env, url);
  if (denied) return denied;
  if (request.headers.get("Origin") !== url.origin) return json({ error: "That page isn't the HQ." }, 403);
  const body = await request.json().catch(() => ({}));
  const now = Date.now();
  let q = hideSecrets(String(body?.q ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "")).trim().slice(0, ASK_MAX);
  let agentId = "";
  const why = clean(body?.why, 64);
  if (why) { // "Why did it fail?": the HQ writes the question from the bot's desk; one open question a bot
    const a = await env.DB.prepare("SELECT id, name, status, message, updated_at FROM agents WHERE id = ?").bind(why).first();
    if (!a) return json({ error: "That bot isn't in the office." }, 404);
    const mine = await env.DB.prepare("SELECT id FROM chief_asks WHERE agent_id = ? AND status IN ('waiting', 'working')").bind(a.id).first();
    if (mine) return json({ ok: true, id: mine.id, started: false, note: "Chief is already looking into it." });
    q = whyQuestion(a, body?.kind === "empty" ? "empty" : "error", now);
    agentId = a.id;
  }
  if (!q) return json({ error: "Type a question first." }, 400);
  const dev = await deviceFor(request, env);
  const queued = await queueAsk(env, q, dev?.label || "", agentId, now);
  if (queued.error) return json({ error: queued.error }, 429);
  const row = queued.row;
  let started = false; // start Chief on the PC now, through the same login checks as Run now
  const gate = await shellGate(request, env, url).catch(() => ({}));
  if (gate.email) {
    try {
      const res = await relayStub(env).fetch("https://relay/task", {
        method: "POST", body: JSON.stringify({ action: "run", name: ASK_TASK, email: gate.email }),
      });
      started = !!(await res.json())?.ok;
    } catch {
      /* the PC is offline: its 15-minute check answers it */
    }
  }
  return json({ ok: true, id: row.id, started,
    note: started ? "Chief is on it." : "Saved. Chief answers on its next check (every 15 minutes while your PC is on)." });
}

// A question for Chief, from the HQ or from Discord (device "Discord"). At most ASKS_WAITING_MAX open at once.
async function queueAsk(env, q, device, agentId, now) {
  const open = (await env.DB.prepare("SELECT COUNT(*) AS n FROM chief_asks WHERE status IN ('waiting', 'working')").first())?.n ?? 0;
  if (open >= ASKS_WAITING_MAX) return { error: `Chief already has ${open} questions to answer. Wait for those first.` };
  const row = await env.DB.prepare("INSERT INTO chief_asks (q, asked, device, status, answer, updated, agent_id) VALUES (?, ?, ?, 'waiting', '', ?, ?) RETURNING id")
    .bind(q, now, device, now, agentId).first();
  return { row };
}

// POST /api/checkin?type=chief {action: list | claim | answer}: Chief's side (chief.py), with the agent token
async function chiefBot(request, env, url, ctx) {
  const body = await request.json().catch(() => ({}));
  const now = Date.now();
  const action = String(body?.action || "");
  if (action === "list" || action === "claim") {
    const rows = (await env.DB.prepare(
      "SELECT id, q, asked, status FROM chief_asks WHERE status = 'waiting' OR (status = 'working' AND updated < ?) ORDER BY id"
    ).bind(now - ASK_STALE_MS).all()).results;
    if (action === "claim" && rows.length) {
      await env.DB.batch(rows.map((r) => env.DB.prepare("UPDATE chief_asks SET status = 'working', updated = ? WHERE id = ?").bind(now, r.id)));
    }
    return json({ asks: rows });
  }
  if (action === "answer") {
    const id = Number(body.id);
    const text = block(body.text, 6000, 150);
    if (!Number.isInteger(id) || !text) return json({ error: "Send {action: answer, id, text}." }, 400);
    const row = await env.DB.prepare("SELECT id, q, device FROM chief_asks WHERE id = ?").bind(id).first();
    if (!row) return json({ error: "No question with that number." }, 404);
    await env.DB.prepare("UPDATE chief_asks SET status = 'answered', answer = ?, updated = ? WHERE id = ?").bind(text, now, id).run();
    let offered = ""; // what became of a restart Chief suggested with its answer, for chief.py to tell it
    if (row.device === DISCORD_DEVICE) { // asked from Discord: the answer goes back to that channel, from Chief or the bot
      const k = `discord_ask:${id}`;
      const v = (await env.DB.prepare("SELECT v FROM meta WHERE k = ?").bind(k).first())?.v || "";
      let at = {};
      try { at = v.startsWith("{") ? JSON.parse(v) : { c: v }; } catch { at = {}; }
      const q = at.q || row.q.replace(DISCORD_NOTE, "");
      // Chief says the fix is restarting a bot (chief.py answer --restart): a Restart button under the answer, if that
      // task is one Discord may start (restartOffer). Chief itself still only answers.
      const offer = restartOffer(env, body.restart);
      if (body.restart) offered = offer ? "button" : "not on Discord's list";
      const post = answerPost(q, text, `${env.HQ_URL || url.origin}/?tab=chief`, at.as || "", `more:${id}${at.desk ? `:${at.desk}` : ""}`,
        offer ? [offer.button] : [], offer ? "Restart asks you first, then your PC does it. Chief only suggested it." : "");
      if (me(env)) { post.content = `<@${me(env)}> ${post.content}`; post.ping = me(env); } // you asked: it buzzes
      background(ctx, discordPost(env, post, { channel: at.c || "", thread: at.t || "", room: at.room || "Office", as: at.as || "Chief" })
        .finally(() => env.DB.prepare("DELETE FROM meta WHERE k = ?").bind(k).run()));
      // where this answer went and when: a quick /ask in the same place goes to Chief with it (lastAnswer)
      await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)")
        .bind(LAST_ANSWER, JSON.stringify({ id, c: String(at.c || ""), t: String(at.t || ""), at: now })).run();
    } else if (body.restart) offered = "asked from the HQ";
    if (!isQuiet(await quietSettings(env), now, zone)) {
      const first = text.split("\n").find((l) => l.trim()) || "";
      background(ctx, pushMessage(env, { title: "Chief answered", body: clip(`${clean(row.q, 80)}: ${clean(first, 120)}`, 180),
        url: "/?tab=chief", tag: `chief-${id}` }, url.origin));
    }
    return json({ ok: true, ...(offered ? { restart: offered } : {}) });
  }
  return json({ error: "Send {action: list, claim or answer}." }, 400);
}

// ---------- boards: a project's numbers on a screen in its room ----------
// POST /api/checkin?type=board {key, data}: a project's board (GoodPicks's scripts/hq_board.py, and this repo's
// scripts/boards.py and inbox_bot.py); it's kept in meta as board:<key>, sent with /api/status, and drawn on the
// screen in its room: data.room (a room's name), or the room whose name matches the key. A room with two boards
// shows them in turn. data.desk names the desk a click on the board opens. Only short text and numbers.
const BOARD_TONES = new Set(["good", "bad", "warn", "plain"]);
export function cleanBoard(raw) {
  if (!raw || typeof raw !== "object") return null;
  const tone = (t) => (BOARD_TONES.has(t) ? t : "plain");
  const int = (v, lo, hi) => (Number.isInteger(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : null);
  const out = {
    title: clean(raw.title, 40) || "Board",
    room: clean(raw.room, 40),
    desk: clean(raw.desk, 64),
    updated: Number.isFinite(Number(raw.updated)) ? Number(raw.updated) : Date.now(),
    headline: redact(raw.headline, 160),
    tiles: firstN(raw.tiles, 4).map((t) => ({ label: clean(t?.label, 32), value: clean(t?.value, 28), tone: tone(t?.tone) }))
      .filter((t) => t.label && t.value),
    lines: firstN(raw.lines, 14).map((l) => (typeof l === "string" ? { t: redact(l, 140), tone: "plain" } : { t: redact(l?.t, 140), tone: tone(l?.tone) }))
      .filter((l) => l.t),
  };
  const p = raw.progress;
  const of = int(p?.of, 1, 20);
  if (p && of) out.progress = { label: clean(p.label, 40), done: int(p.done, 0, of) ?? 0, of };
  return out;
}

async function writeBoard(request, env) {
  const body = await request.json().catch(() => null);
  const key = String(body?.key || "").toLowerCase();
  const data = cleanBoard(body?.data);
  if (!/^[a-z0-9-]{1,40}$/.test(key) || !data) return json({ error: "Send {key, data: {title, headline, tiles, lines, progress}}." }, 400);
  await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").bind(`board:${key}`, JSON.stringify(data)).run();
  return json({ ok: true });
}

// ---------- phone alerts (Web Push) ----------
//
// Each alert is encrypted for each phone (RFC 8291, so only that browser can read it) and sent to its
// browser's push service; public/sw.js shows it. If a push arrives empty, the service worker asks
// /api/push/latest instead. Keys: scripts/new-push-keys.ps1 sets VAPID_PUBLIC and VAPID_PRIVATE.
// Only the browsers' own push services are ever contacted.

const PUSH_HOSTS = /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9.-]*push\.services\.mozilla\.com|[a-z0-9.-]*\.push\.apple\.com|[a-z0-9.-]*\.notify\.windows\.com)$/;

export function pushEndpointOk(endpoint) {
  try {
    const u = new URL(endpoint);
    return u.protocol === "https:" && PUSH_HOSTS.test(u.hostname) && endpoint.length < 1000;
  } catch {
    return false;
  }
}

async function pushKey(request, env) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to see the office." }, 401);
  return json({ key: env.VAPID_PUBLIC && env.VAPID_PRIVATE ? env.VAPID_PUBLIC : null });
}

async function pushLatest(request, env) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to see the office." }, 401);
  const m = await env.DB.prepare("SELECT title, body, url, tag, ts FROM push_msgs ORDER BY id DESC LIMIT 1").first();
  return json(m || { title: "Agent HQ", body: "Open the HQ to see what's new.", url: "/", tag: "hq" });
}

async function personOnly(request, env, url) {
  if (!(await isPerson(request, env))) return json({ error: "Log in to the HQ first." }, 401);
  const origin = request.headers.get("Origin");
  if (origin && origin !== url.origin) return json({ error: "That page isn't the HQ." }, 403);
  return null;
}

async function pushSubscribe(request, env, url) {
  const denied = await personOnly(request, env, url);
  if (denied) return denied;
  let sub;
  try {
    sub = await request.json();
  } catch {
    return json({ error: "Body must be JSON." }, 400);
  }
  if (!pushEndpointOk(sub?.endpoint)) return json({ error: "That isn't a browser push address." }, 400);
  const p256dh = String(sub.keys?.p256dh || "");
  const auth = String(sub.keys?.auth || "");
  if (!/^[A-Za-z0-9_-]{86,88}$/.test(p256dh) || !/^[A-Za-z0-9_-]{21,24}$/.test(auth)) return json({ error: "That subscription has no usable keys." }, 400);
  await env.DB.prepare("INSERT OR REPLACE INTO push_subs (endpoint, p256dh, auth, created, ua) VALUES (?, ?, ?, ?, ?)")
    .bind(sub.endpoint, p256dh, auth, Date.now(), clean(request.headers.get("User-Agent"), 120)).run();
  return json({ ok: true });
}

async function pushUnsubscribe(request, env, url) {
  const denied = await personOnly(request, env, url);
  if (denied) return denied;
  const sub = await request.json().catch(() => ({}));
  const res = await env.DB.prepare("DELETE FROM push_subs WHERE endpoint = ?").bind(String(sub?.endpoint || "")).run();
  return json({ ok: true, removed: res.meta?.changes ?? 0 });
}

async function pushTest(request, env, url, ctx) {
  const denied = await personOnly(request, env, url);
  if (denied) return denied;
  if (!env.VAPID_PUBLIC || !env.VAPID_PRIVATE) return json({ error: "Phone alerts aren't set up yet: run scripts/new-push-keys.ps1." }, 503);
  const sent = await sendPush(env, { id: "", name: "Agent HQ", status: "test", message: "Phone alerts are working." }, url.origin);
  return json({ ok: true, sent });
}

// Shortens to n characters at a word break, with an ellipsis, so a phone never cuts a word in half.
export function clip(value, n) {
  const t = clean(value, 2000);
  if (t.length <= n) return t;
  const cut = t.slice(0, n - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > n * 0.5 ? cut.slice(0, space) : cut).replace(/[\s,;:.\u2013\u2014-]+$/, "")}\u2026`;
}
const firstSentence = (t) => (String(t || "").match(/^.*?[.!?](?=\s|$)/) || [String(t || "")])[0].trim();
const endStop = (t) => (!t || /[.!?\u2026]$/.test(t) ? t : `${t}.`);

// What a phone alert says. The title is what happened, in the bot's words; the body says which bot
// and what to do about it, and how much is waiting behind the tap.
// A live Claude Code session (its desk comes from the hooks, id "cc-..."): when it waits on you, you approve
// or deny in the session itself. A scheduled bot that runs on Claude Code (Job Hunter, Chief) waits on you
// with a report or brief instead, like any other bot: Mark seen, Snooze, the phone's approval page.
export const inSession = (a) => a?.system === "Claude Code" && /^(cc|sub)-/.test(String(a.id || ""));

export function alertMessage(rec) {
  const name = clean(rec.name, 60) || "A bot";
  const msg = clean(rec.message, 300);
  const ask = rec.ask;
  switch (rec.status) {
    case "needs_approval": {
      if (ask) {
        const n = (ask.items?.length || 0) + (ask.more || 0);
        const todo = firstSentence(ask.do) || "It's waiting on you.";
        const tap = n > 1 ? `Tap to see all ${n}.` : n === 1 ? "Tap to see it." : "Tap to open it.";
        return { title: clip(msg || `${name} is waiting on you`, 70), body: clip(`${name}: ${endStop(todo)} ${tap}`, 180) };
      }
      const how = inSession(rec) ? "Approve or deny it in its session." : "Tap to see what it needs.";
      return { title: clip(`${name} is waiting on you`, 70), body: clip(msg ? `${endStop(msg)} ${how}` : how, 180) };
    }
    case "error":
      return { title: clip(`${name} stopped with an error`, 70), body: clip(`${endStop(msg) || "It didn't say why."} Tap to see its terminal.`, 180) };
    case "answered":
      return { title: clip(`${name} finished`, 70), body: clip(msg || "Tap to see what it did.", 180) };
    case "test":
      return { title: "Phone alerts are on", body: "You'll get one when a bot is waiting on you or stops with an error, and a summary each morning." };
    default:
      return { title: clip(`${name}: ${(STATUS_TEXT[rec.status] || rec.status || "").toLowerCase()}`, 70), body: clip(msg, 180) };
  }
}

// ---------- quiet hours ----------
// Phone alerts that come up in quiet hours wait, and come as one message when quiet hours end (unless the
// morning summary already covered them). Discord alerts wait too (Discord always gets that message). The morning
// summary and test alerts aren't held.
export const QUIET_DEFAULT = { on: true, from: 23, to: 7 };
const hourOk = (v) => Number.isInteger(v) && v >= 0 && v <= 23;

async function quietSettings(env) {
  const row = await env.DB.prepare("SELECT v FROM meta WHERE k = 'quiet'").first().catch(() => null);
  try {
    const q = JSON.parse(row?.v || "null");
    if (q && typeof q.on === "boolean" && hourOk(q.from) && hourOk(q.to)) return q;
  } catch { /* fall through */ }
  return { ...QUIET_DEFAULT };
}

export function isQuiet(q, now, tz = "America/New_York") {
  if (!q?.on || q.from === q.to) return false;
  const h = Number(localParts(now, tz).hour) % 24;
  return q.from < q.to ? h >= q.from && h < q.to : h >= q.from || h < q.to;
}

// A status alert (waiting on you, stopped with an error): to the phone now, or held for after quiet hours.
async function alertPush(env, rec, origin, now = Date.now()) {
  await ensureSchema(env.DB);
  if (!isQuiet(await quietSettings(env), now, env.HQ_TZ || "America/New_York")) return sendPush(env, rec, origin);
  const row = await env.DB.prepare("SELECT v FROM meta WHERE k = 'quiet_held'").first();
  let held = [];
  try { held = JSON.parse(row?.v || "[]"); } catch { held = []; }
  if (!Array.isArray(held)) held = [];
  held = [...held.filter((x) => x && x.id !== rec.id), { id: rec.id, name: clean(rec.name, 60), status: rec.status, t: now }].slice(-50);
  await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet_held', ?)").bind(JSON.stringify(held)).run();
  return 0;
}

// Called by the cron: once quiet hours are over, one message about what still needs you.
export async function quietCatchup(env, now = Date.now()) {
  if (!env.DB) return "off";
  await ensureSchema(env.DB);
  const tz = env.HQ_TZ || "America/New_York";
  if (isQuiet(await quietSettings(env), now, tz)) return "quiet";
  const row = await env.DB.prepare("SELECT v FROM meta WHERE k = 'quiet_held'").first();
  if (!row) return "nothing held";
  await env.DB.prepare("DELETE FROM meta WHERE k = 'quiet_held'").run();
  let held = [];
  try { held = JSON.parse(row.v); } catch { held = []; }
  if (!Array.isArray(held) || !held.length) return "nothing held";
  const first = Math.min(...held.map((x) => Number(x.t) || now));
  // only what still needs you
  const ids = [...new Set(held.map((x) => String(x.id)))].slice(0, 50);
  const rows = (await env.DB.prepare(`SELECT id, name, status, updated_at, detail FROM agents WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all()).results;
  const waiting = [];
  const errors = [];
  for (const a of rows) {
    const st = liveState(a, now, env);
    if (st === "needs_approval") waiting.push(a.name);
    else if (st === "error") errors.push(a.name);
  }
  const n = waiting.length + errors.length;
  if (!n) return "all handled";
  const body = [
    waiting.length ? `Waiting on you: ${nameList(waiting)}.` : "",
    errors.length ? `Stopped with an error: ${nameList(errors)}.` : "",
  ].filter(Boolean).join(" ");
  const base = env.HQ_URL || "https://agent-hq.example";
  if (discordOn(env)) { // Discord gets no morning summary, so it always gets this
    await postDiscord(env, { ping: me(env), content: `${me(env) ? `<@${me(env)}> ` : ""}\u{1F319} **While alerts were quiet: ${plural(n, "thing")} ${n === 1 ? "needs" : "need"} you**\n${body}`,
      url: `${base}/?tab=checkup`, components: [{ type: 1, components: [{ type: 2, style: 5, label: "Open the Inbox", url: `${base}/?tab=checkup` }] }] }).catch(() => false);
  }
  const summary = await env.DB.prepare("SELECT 1 FROM push_msgs WHERE tag LIKE 'summary-%' AND ts >= ? LIMIT 1").bind(first).first();
  if (summary) return "the morning summary covered it";
  const sent = await pushMessage(env, {
    title: `While alerts were quiet: ${plural(n, "thing")} ${n === 1 ? "needs" : "need"} you`,
    body: clip(`${body} Tap to see them in the Inbox.`, 180),
    url: "/?tab=checkup",
    tag: "quiet",
  }, env.HQ_URL || "https://agent-hq.example");
  return `sent to ${sent}`;
}

// GET /api/quiet: the settings (any viewer); POST {on, from, to}: change them (a logged-in person only)
async function quietRoute(request, env, url) {
  await ensureSchema(env.DB);
  if (request.method === "POST") {
    const denied = await personOnly(request, env, url);
    if (denied) return denied;
    const body = await request.json().catch(() => ({}));
    const q = { on: body.on === true, from: Number(body.from), to: Number(body.to) };
    if (!hourOk(q.from) || !hourOk(q.to)) return json({ error: "Send {on: true|false, from: 0-23, to: 0-23}." }, 400);
    await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").bind(JSON.stringify(q)).run();
  } else if (!(await isViewer(request, env))) {
    return json({ error: "Log in to see the office." }, 401);
  }
  const q = await quietSettings(env);
  return json({ ...q, now: isQuiet(q, Date.now(), env.HQ_TZ || "America/New_York") });
}

// ---------- is your PC there? ----------
// The PowerShell helper (scripts/hq_shell.py) keeps a connection to the relay and says "ping" every minute.
async function pcPresence(env) {
  const p = await (await relayStub(env).fetch("https://relay/status")).json();
  const host = clean(p.host, 40); // which PC has the connection, when its helper says (Dec 26 2026)
  // rival: another PC's helper that the relay is refusing the connection, because this one has it (twoHelpers reads it)
  return { online: !!p.pc, seen: Number(p.seen) || null, bye: pcBye(p.bye), ...(host ? { host } : {}), rival: p.rival || null };
}

// ---------- a PC you turned off yourself (Dec 25 2026) ----------
// A PC shut down from the Start menu at 1 AM was reported like one that crashed: a "PC offline" ping when quiet hours
// ended and seven "missed runs" in the morning summary, for something you did on purpose. Now the PC's helper says
// "bye" as Windows ends the session (scripts/hq_shell.py SessionEnd; the relay keeps it, src/shell.js), with how long
// ago a key or the mouse was last touched. A shut down, restart or sign-out with someone at the keyboard is yours:
// one quiet line in Discord, a calm line in the Inbox, and its bots count as paused, not as having missed their runs.
// Everything else alerts as before: a crash, a power cut, sleep and a lost connection never say "bye", and a shut down
// of an idle PC (an update at 3 AM, a script) says it with nobody there.
export const BYE_IDLE_MS = 5 * 60_000; // a key or the mouse within this long before it: someone was at the PC
export const BYE_NEAR_MS = 5 * 60_000; // the "bye" is from when the PC was last heard, not from some earlier time
export const BYE_BOTS_MS = 2 * 60_000; // its bots still checking in this long after: the PC didn't go off after all
// What the relay kept of it, checked: {at, why: "off" (shut down or restart) | "logoff", idle: seconds or null}.
function pcBye(raw) {
  const at = Number(raw?.at);
  if (!raw || typeof raw !== "object" || !(at > 0)) return null;
  const idle = Number(raw.idle);
  return { at, why: raw.why === "logoff" ? "logoff" : "off", idle: raw.idle !== null && raw.idle !== undefined && Number.isFinite(idle) && idle >= 0 ? idle : null };
}
// {at, why} when the PC is off because you turned it off; null for every other way of being gone, and when it's on.
// p: pcPresence's answer; bots: its Python bots' latest check-in (pcBots).
export function offByYou(p, bots, now = Date.now()) {
  const b = p?.bye;
  if (!p || p.online || !p.seen || !b) return null;
  if (Math.abs(b.at - p.seen) > BYE_NEAR_MS || b.at > now + 60_000) return null;
  if (b.idle === null || b.idle * 1000 > BYE_IDLE_MS) return null; // nobody was at the keyboard: not your doing
  if (bots && bots > b.at + BYE_BOTS_MS) return null; // the PC is on: only its helper left
  return { at: b.at, why: b.why };
}
// The same, asked of the relay now. Never throws: when it can't be told, the PC isn't called "off by you".
async function pcOffByYou(env, now = Date.now()) {
  if (!shellOn(env)) return null;
  try {
    return offByYou(await pcPresence(env), await pcBots(env), now);
  } catch {
    return null;
  }
}
const youDid = (you) => (you.why === "logoff" ? "you signed out" : "you turned it off");
const youDidPc = (you) => (you.why === "logoff" ? "you signed out of your PC" : "you turned your PC off");
// how many desks run on a schedule (they say when their next run is)
async function scheduledBots(env) {
  const rows = (await env.DB.prepare("SELECT detail FROM agents").all()).results;
  return rows.map((r) => parseDetail(r.detail)).filter((d) => d.kind !== "subagent" && Number(d.nextRun) > 0).length;
}

// The PC's Python bots (scheduled tasks on it) checking in means the PC itself is on, even when the helper's
// connection is gone: then it's the helper to restart, not the PC to wake. {bots}: their latest check-in.
export const PC_BOTS_FRESH_MS = 30 * 60_000;
async function pcBots(env) {
  if (!env.DB) return null;
  await ensureSchema(env.DB);
  const row = await env.DB.prepare("SELECT MAX(updated_at) AS t FROM agents WHERE system = 'Python'").first();
  return Number(row?.t) || null;
}

// GET /api/pc: {on, online, seen} for the page's "PC offline" warning; you: {at, why} when you turned it off yourself
async function pcRoute(request, env) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to see the office." }, 401);
  if (!shellOn(env)) return json({ on: false });
  try {
    const last = (await pcOutages(env))[0];
    // the findings with their names are for a logged-in person: a script holding the agent token gets them from
    // GET /api/status instead, without the names
    const health = (await isPerson(request, env)) ? await pcHealthNew(env) : null;
    const p = await pcPresence(env);
    const bots = await pcBots(env);
    const you = offByYou(p, bots); // off because you turned it off: the page says so calmly, and calls its bots paused
    return json({ on: true, online: p.online, seen: p.seen, ...(p.host ? { host: p.host } : {}), bots, ...(you ? { you } : {}),
      ...(last && Date.now() - last.on < OUTAGE_SHOWN_MS ? { last } : {}), ...(health ? { health } : {}) });
  } catch {
    return json({ on: true, online: false, seen: null, bots: null, error: "The relay isn't reachable right now." });
  }
}

// "2:14 PM" for today, "Wed 9:00 PM" for another day
function sinceWhen(t, now, tz) {
  const day = (x) => localTime(x, tz, { year: "numeric", month: "numeric", day: "numeric" });
  return localTime(t, tz, day(t) === day(now) ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", hour: "numeric", minute: "2-digit" });
}

// The HQ's own watches (your PC offline, a bot that missed a run) say so in Discord's main channel too, and mention
// you (Dec 24 2026): they mean bots have stopped, and a stopped bot posts nothing, so Discord would just go quiet.
// The watch has already waited out quiet hours, and says it once.
async function watchToDiscord(env, icon, title, body, path, label, hush = false, extra = []) {
  if (!discordOn(env)) return false;
  const url = `${env.HQ_URL || "https://agent-hq.example"}${path}`;
  const ping = hush ? "" : me(env); // hush: it's there to read, but doesn't buzz (quiet hours)
  return postDiscord(env, { ping, silent: hush, content: `${ping ? `<@${ping}> ` : ""}${icon} **${plain(title, 120)}**\n${plain(body, 400)}`, url,
    components: [{ type: 1, components: [{ type: 2, style: 5, label, url }, ...extra] }] }).catch(() => false);
}

// Is your PC there to answer? {since, helper} when the HQ can't reach it (helper: its bots still check in, so it's on
// and only the PowerShell helper is disconnected, as in pcWatch; you: you turned it off yourself, offByYou); null when
// it can, when it never connected, or when that can't be told within `ms` (Discord wants its reply within 3 seconds).
async function pcAway(env, now = Date.now(), ms = 1000) {
  if (!shellOn(env)) return null;
  let timer;
  try {
    const p = await Promise.race([pcPresence(env), new Promise((_, no) => { timer = setTimeout(() => no(new Error("slow")), ms); })]);
    if (p.online || !p.seen) return null;
    const bots = await pcBots(env);
    const you = offByYou(p, bots, now);
    return { since: sinceWhen(you ? you.at : p.seen, now, env.HQ_TZ || "America/New_York"), helper: !!bots && now - bots < PC_BOTS_FRESH_MS && bots > p.seen,
      ...(you ? { you } : {}) };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
// What a question asked from Discord is told then, instead of "within a few minutes": Chief runs on your PC.
const pcAwayNote = (away, what) => (away.helper
  ? `The HQ can't reach your PC right now, though its bots are checking in. ${what} comes here at Chief's next check (every 15 minutes).`
  : away.you ? `Your PC has been off since ${away.since} (${youDid(away.you)}), so nothing can answer yet. ${what} comes here once it's back on.`
    : `Your PC has been offline since ${away.since}, so nothing can answer yet. ${what} comes here once it's back on.`);

// Called by the cron: one phone alert when your PC has been offline for PC_OFFLINE_HOURS (3 by default,
// "off" for none), once per time it goes offline, and not in quiet hours (it comes after them instead).
// Not when you turned it off yourself (offByYou): then it's one quiet line in Discord, and nothing on your phone.
export async function pcWatch(env, now = Date.now()) {
  if (!shellOn(env) || !env.DB || String(env.PC_OFFLINE_HOURS ?? "").toLowerCase() === "off") return "off";
  const hours = Math.max(0.25, num(env.PC_OFFLINE_HOURS, 3));
  let p;
  try {
    p = await pcPresence(env);
  } catch {
    return "relay unreachable";
  }
  await ensureSchema(env.DB);
  if (p.online) {
    await env.DB.prepare("DELETE FROM meta WHERE k = 'pc_alerted'").run();
    return "online";
  }
  if (!p.seen) return "never seen";
  const tz = env.HQ_TZ || "America/New_York";
  const bots = await pcBots(env);
  const told = await env.DB.prepare("SELECT v FROM meta WHERE k = 'pc_alerted'").first();
  // You turned it off yourself: no phone alert and no ping, now or after quiet hours. One line in Discord that
  // doesn't buzz, at the next check, so the channel says why its bots went quiet. Kept under its own mark, so if it
  // turns out the PC is still on (its bots keep checking in), the alert below still comes.
  const you = offByYou(p, bots, now);
  if (you) {
    if (told?.v === `you:${p.seen}`) return "you turned it off";
    const n = await scheduledBots(env);
    const when = sinceWhen(you.at, now, tz);
    await watchToDiscord(env, "\u{1F5A5}\uFE0F", you.why === "logoff" ? "You signed out of your PC" : "You turned your PC off",
      `Off since ${when} (${you.why === "logoff" ? "signed out" : "shut down or restarted"}). ${n ? `Its ${plural(n, "scheduled bot")} ${n === 1 ? "is" : "are"}` : "Its bots are"} `
      + "paused until you sign in again. No alert follows this: those are for a crash, sleep or a lost connection.", "/?tab=checkup", "Open the Inbox", true);
    await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('pc_alerted', ?)").bind(`you:${p.seen}`).run();
    return "you turned it off";
  }
  if (now - p.seen < hours * 3600_000) return "not long";
  if (Number(told?.v) === p.seen) return "already told";
  if (isQuiet(await quietSettings(env), now, tz)) return "quiet";
  const since = sinceWhen(p.seen, now, tz);
  const gone = Math.floor((now - p.seen) / 3600_000);
  const helperOnly = bots && now - bots < PC_BOTS_FRESH_MS && bots > p.seen; // the PC is on; its helper isn't
  const msg = helperOnly ? {
    title: "The PowerShell helper isn't connected",
    body: `Your PC is on and its bots are checking in, but the HQ hasn't reached the PC since ${since}, so Run now and `
      + "PowerShell won't work. Restart \"AgentHQ - PowerShell helper\" in Task Scheduler.",
  } : {
    title: gone >= 1 ? `Your PC has been offline for ${plural(gone, "hour")}` : "Your PC is offline",
    body: `Not connected since ${since}, so the bots on it aren't running. It may be asleep, off or without internet.`,
  };
  const sent = await pushMessage(env, { ...msg, url: "/?tab=checkup", tag: "pc" }, env.HQ_URL || "https://agent-hq.example");
  await watchToDiscord(env, "\u{1F5A5}\uFE0F", msg.title, msg.body, "/?tab=checkup", "Open the Inbox");
  await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('pc_alerted', ?)").bind(String(p.seen)).run();
  return `sent to ${sent}`;
}

// ---------- why the PC went off (Dec 24 2026) ----------
// "PC offline" said that it was gone, never why, and three outages in two days went unexplained (they were shut downs
// from the Start menu). Once the PC is back, the cron asks its helper what Windows logged in between (scripts/hq_shell.py
// why_off: it reads the System log) and says so: one quiet line in Discord, a line in the Inbox for 12 hours, and Chief
// reads the last few (GET /api/status, outages), so a brief no longer has to guess.
// The helper sends a kind and a "by" from fixed lists, a program's file name and an account name; this checks them
// again and writes every sentence itself, so no words from the PC's log reach Discord, the page or Chief.
const PC_GONE = "pc_gone"; // meta: {seen: the PC's last ping, back: when the cron first saw it online again}
const PC_OUTAGES = "pc_outages"; // meta: the last few, newest first: [{off, on, why, you?: "off" | "logoff" when you turned it off yourself}]
const OUTAGES_KEPT = 8;
export const OUTAGE_MIN_MS = 5 * 60_000; // shorter than this isn't worth a line
export const OUTAGE_ASK_MS = 45 * 60_000; // how long the cron keeps asking a PC that is back but doesn't answer
export const OUTAGE_SHOWN_MS = 12 * 3600_000; // how long the Inbox shows the last one
const OUTAGE_LEAD_MS = 90_000; // how long before the PC's last ping an event can be and still be why it left
const WHY_KINDS = ["off", "restart", "crash", "sleep", "start"];
const WHY_BY = ["start_menu", "desktop", "command", "sign_in_screen", "memory_test", "update", "other", "unknown"];
const SYSTEM_ACCOUNT = /^(system|local service|network service)$/i;

async function pcOutages(env) {
  if (!env.DB) return [];
  try {
    const list = JSON.parse((await env.DB.prepare("SELECT v FROM meta WHERE k = ?").bind(PC_OUTAGES).first())?.v || "[]");
    return Array.isArray(list) ? list.filter((o) => o && Number(o.off) > 0 && Number(o.on) > 0).map((o) => ({ off: Number(o.off), on: Number(o.on), why: clean(o.why, 500),
      ...(o.you === "off" || o.you === "logoff" ? { you: o.you } : {}) })) : []; // you: you turned it off yourself (offByYou)
  } catch {
    return [];
  }
}
// What the helper said Windows logged, checked: only known kinds and whos, and names made of plain characters.
export function whyEvents(raw) {
  return (Array.isArray(raw) ? raw : []).slice(-60).map((e) => {
    const t = Number(e?.t);
    if (!(t > 0) || !WHY_KINDS.includes(e.kind)) return null;
    const ev = { t, kind: e.kind };
    if (e.kind === "off" || e.kind === "restart") {
      ev.by = WHY_BY.includes(e.by) ? e.by : "unknown";
      if (/^[A-Za-z0-9 ._-]{1,40}$/.test(String(e.user ?? ""))) ev.user = String(e.user);
      if (ev.by === "other" && /^[A-Za-z0-9._-]{1,40}$/.test(String(e.exe ?? ""))) ev.exe = String(e.exe);
    }
    return ev;
  }).filter(Boolean).sort((a, b) => a.t - b.t);
}
function downSentence(ev) {
  if (ev.kind === "crash") return "It went down without warning: a crash, a power cut or the power button held down.";
  if (ev.kind === "sleep") return "It went to sleep.";
  const again = ev.kind === "restart";
  const done = again ? "restarted" : "shut down";
  const who = ev.user && !SYSTEM_ACCOUNT.test(ev.user) ? `, signed in as ${ev.user}` : "";
  switch (ev.by) {
    case "start_menu": return `It was ${done} from the Start menu${who}.`;
    case "desktop": return `It was ${done} from the desktop${who}.`;
    case "sign_in_screen": return `It was ${done} from the sign-in screen.`;
    case "update": return again ? "Windows Update restarted it." : "Windows Update shut it down.";
    case "command": return `A shutdown command ${again ? "restarted it" : "shut it down"}${who} (a script, or typed in a terminal).`;
    case "memory_test": return "Windows Memory Diagnostic restarted it to test the memory.";
    case "other": return `${ev.exe || "A program"} ${again ? "restarted it" : "shut it down"}${who}.`;
    default: return `It was ${done}, and Windows' log doesn't say by what.`;
  }
}
const spanText = (ms) => {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return plural(min, "minute");
  if (min >= 48 * 60) return plural(Math.round(min / 1440), "day");
  return `${plural(Math.floor(min / 60), "hour")}${min % 60 ? ` ${plural(min % 60, "minute")}` : ""}`;
};
// Why it was gone from `off` to `on`. answer: the helper's {events, started}, or null when the PC didn't say.
export function outageWhy(off, on, answer, now, tz) {
  if (!answer) return "The HQ couldn't read Windows' log on your PC, so it can't say why.";
  // From just before its last ping: Windows logs a shutdown, and the helper can still ping once more before it is
  // closed. No earlier: a restart a few minutes before, which the PC came back from, isn't what took it away
  // (your own log, Dec 23 2026: an update restart at 9:26 PM, back by 9:27, then shut down at 9:29).
  const evs = whyEvents(answer.events).filter((e) => e.t >= off - OUTAGE_LEAD_MS && e.t <= on + 60_000);
  const downs = evs.filter((e) => e.kind !== "start");
  const start = evs.filter((e) => e.kind === "start").pop();
  const out = [];
  if (downs.length) {
    out.push(downSentence(downs[0]));
    if (downs.length > 1) out.push(`It went off or restarted ${downs.length - 1} more ${downs.length === 2 ? "time" : "times"} before it stayed up.`);
  } else if (start && start.t > off + 30_000) {
    // Windows started again after the PC's last ping, so it did go off: in a way these events don't record. (Your
    // own log, Dec 24 2026: it started at 2:28 AM and again at 4:41 PM with no shutdown, crash or sleep between.)
    out.push("It went off, but Windows' log doesn't say how: there is no shutdown, crash or sleep in it, only Windows starting again.");
  } else {
    return "Windows logged no shutdown, restart or sleep in that time, so the PC stayed on and lost its connection to the HQ: the internet dropped, or the helper stopped.";
  }
  // Windows started long before the helper did: the bots' tasks start when you sign in
  const lastDown = downs.length ? downs[downs.length - 1].t : off;
  const started = Number(answer.started);
  if (start && start.t >= lastDown - 60_000 && started - start.t > 10 * 60_000 && started <= on + 60_000) {
    out.push(`Windows was running again at ${sinceWhen(start.t, now, tz)}, but the bots start when you sign in, and that was ${sinceWhen(started, now, tz)}.`);
  }
  return out.join(" ");
}
async function pcWhy(env, since) {
  try {
    const res = await relayStub(env).fetch("https://relay/task", { method: "POST", body: JSON.stringify({ action: "why", since: since - 10 * 60_000, email: "HQ" }) });
    const data = await res.json();
    return data?.ok && Array.isArray(data.events) ? data : null;
  } catch {
    return null;
  }
}
// Called by the cron. While the PC is offline it notes since when; once it is back it asks why, keeps the answer,
// and says it in Discord without a ping (nothing needs you: it's there to read).
export async function pcBackWatch(env, now = Date.now()) {
  if (!shellOn(env) || !env.DB) return "off";
  let p;
  try {
    p = await pcPresence(env);
  } catch {
    return "relay unreachable";
  }
  await ensureSchema(env.DB);
  const gone = parseDetail((await env.DB.prepare("SELECT v FROM meta WHERE k = ?").bind(PC_GONE).first())?.v);
  const keep = (v) => env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").bind(PC_GONE, JSON.stringify(v)).run();
  if (!p.online) {
    // off because you turned it off yourself (offByYou): noted with it, so the record of this time away says so, and
    // Chief's brief doesn't call a shut down you chose a problem (Dec 25 2026: it opened with "the PC was off" that day)
    const mine = offByYou(p, await pcBots(env), now)?.why || "";
    if (p.seen && (Number(gone.seen) !== p.seen || (gone.you || "") !== mine)) await keep({ seen: p.seen, ...(mine ? { you: mine } : {}) });
    return "offline";
  }
  const off = Number(gone.seen);
  if (!off) return "online";
  const you = gone.you === "off" || gone.you === "logoff" ? gone.you : "";
  const sawBack = Number(gone.back) || now;
  if (!gone.back) await keep({ seen: off, back: now, ...(you ? { you } : {}) });
  const answer = await pcWhy(env, off);
  if (!answer && now - sawBack < OUTAGE_ASK_MS) return "back, no answer yet";
  await env.DB.prepare("DELETE FROM meta WHERE k = ?").bind(PC_GONE).run();
  const linked = Number(answer?.linked);
  const on = linked > off && linked <= now ? linked : sawBack; // when its helper reconnected, if it says
  if (on - off < OUTAGE_MIN_MS) return "too short";
  const tz = env.HQ_TZ || "America/New_York";
  const why = outageWhy(off, on, answer, now, tz);
  const list = [{ off, on, why, ...(you ? { you } : {}) }, ...(await pcOutages(env)).filter((o) => o.off !== off)].slice(0, OUTAGES_KEPT);
  await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").bind(PC_OUTAGES, JSON.stringify(list)).run();
  await watchToDiscord(env, "\u{1F5A5}\uFE0F", "Your PC is back",
    `Off from ${sinceWhen(off, now, tz)} to ${sinceWhen(on, now, tz)} (${spanText(on - off)}). ${why}`, "/?tab=checkup", "Open the Inbox", true);
  return "told";
}

// ---------- PC health (Dec 25 2026) ----------
// The checks you'd otherwise run by hand in PowerShell, once a day and again after the PC comes back from being off:
// devices Windows says have a problem, a disk that doesn't report Healthy or is almost full, hardware errors, blue
// screens and shutdowns without warning in the last 7 days, and an update waiting for a restart. The cron asks the
// PC's helper (scripts/hq_shell.py pc_health: it only reads). The Inbox gets one line while there is a finding you
// haven't said "Got it" to; Discord hears of a new one once, quietly (a failing disk pings you); Chief reads them all
// (GET /api/status, health).
// The helper sends counts, codes and times, plus device and disk names cut to plain characters. This checks every
// field again and writes each sentence itself. The names go to your own Inbox line only: Discord and Chief get the
// findings without them, so a name a device gives itself can't reach an agent.
const PC_HEALTH = "pc_health"; // meta: {t: checked, asked: last try, parts: what the PC could read, items: [{k, s, g, n}]}
const PC_HEALTH_SEEN = "pc_health_seen"; // meta: the keys of findings you've said Got it to
export const HEALTH_EVERY_MS = 24 * 3600_000;
export const HEALTH_RETRY_MS = 3600_000; // after an ask the PC didn't answer (an older helper, or a slow start)
export const HEALTH_SETTLE_MS = 10 * 60_000; // after the PC is back: Windows is still starting and writing its log
// each part of the check, and the findings (by the start of their key) that come from it
const HEALTH_PARTS = { dev: ["dev:"], disk: ["disk:"], vol: ["low:"], ev: ["crash:", "bsod:", "hw:"], reboot: ["reboot"] };
const DEVICE_SKIP = [22, 45]; // you turned the device off yourself; it isn't plugged in right now
const DEVICE_WORDS = {
  1: "isn't set up correctly", 3: "has a damaged driver", 10: "can't start", 14: "needs a restart before it works",
  18: "needs its driver installed again", 28: "has no driver installed", 29: "is turned off in the BIOS",
  31: "isn't working: Windows can't load its driver", 32: "has its driver turned off", 37: "has a driver that failed to start",
  39: "has a driver Windows can't load", 43: "was stopped by Windows after it reported a problem",
  48: "has a driver Windows blocked", 52: "has a driver Windows can't verify",
};
const HEALTH_NAME = /^[A-Za-z0-9 ._()+#-]{1,60}$/;

// What the helper found, checked, as findings: {parts, items: [{k: its key, s: the sentence for your Inbox,
// g: the same for Discord and Chief when it names nothing, n: how many devices}]}.
export function healthItems(raw, now = Date.now(), tz = "America/New_York") {
  const h = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const parts = [...new Set(Array.isArray(h.parts) ? h.parts : [])].filter((p) => Object.hasOwn(HEALTH_PARTS, p));
  const items = [];
  const add = (it) => { if (!items.some((x) => x.k === it.k)) items.push(it); };
  const whole = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : null);
  const recent = (t) => (Number.isFinite(t) && t > now - 8 * 86_400_000 && t <= now + 3600_000 ? t : null);
  const when = (t) => `${localTime(t, tz, { weekday: "short" })} at ${localTime(t, tz, { hour: "numeric", minute: "2-digit" })}`;
  const name = (v, or) => { const s = String(v ?? "").trim(); return HEALTH_NAME.test(s) ? s : or; };
  const list = (v, max) => (Array.isArray(v) ? v.slice(0, max).filter((x) => x && typeof x === "object") : []);
  if (parts.includes("dev")) {
    for (const d of list(h.devices, 20)) {
      const code = whole(d.code, 1, 99);
      if (code === null || DEVICE_SKIP.includes(code)) continue;
      const who = name(d.name, "A device");
      const n = whole(d.n, 1, 40) ?? 1;
      add({ k: `dev:${code}:${who}`, s: `${who}${n > 1 ? ` (${n} of them)` : ""} ${DEVICE_WORDS[code] || "has a problem"} (Windows code ${code}).`, n });
    }
  }
  if (parts.includes("disk")) {
    for (const d of list(h.disks, 8)) {
      if (d.health !== "Warning" && d.health !== "Unhealthy") continue;
      const who = name(d.name, "A disk");
      add({ k: `disk:${d.health}:${who}`, s: `${who} reports ${d.health}: back up what's on it, then check the disk.` });
    }
  }
  if (parts.includes("vol")) {
    for (const v of list(h.low, 8)) {
      const free = whole(v.free_gb, 0, 1_000_000);
      const size = whole(v.size_gb, 1, 1_000_000);
      if (!/^[A-Z]:$/.test(String(v.drive ?? "")) || free === null || size === null || free > size) continue;
      const s = `Drive ${v.drive} is almost full: ${free} GB free of ${size} GB.`;
      add({ k: `low:${v.drive}`, s, g: s });
    }
  }
  if (parts.includes("ev")) {
    const of = (v) => (v && typeof v === "object" ? v : {});
    const [c, b, w] = [of(h.crashes), of(h.bluescreens), of(h.hardware)];
    // Windows writes both of these when it next starts, so their time is when it came back, not when it went down
    let n = whole(c.n, 1, 500);
    let last = recent(c.last);
    if (n && last) {
      const s = `It went down without warning ${n === 1 ? "once" : `${n} times`} in the last 7 days: a crash, a power cut or the power button held down. `
        + `Windows noted ${n === 1 ? "it" : "the last one"} when it next started, on ${when(last)}.`;
      add({ k: `crash:${last}`, s, g: s });
    }
    n = whole(b.n, 1, 500);
    last = recent(b.last);
    if (n && last) {
      const code = whole(b.code, 1, 0xffffffff);
      const s = `Windows stopped with a blue screen ${n === 1 ? "once" : `${n} times`} in the last 7 days${code ? ` (${n === 1 ? "" : "last "}stop code 0x${code.toString(16).toUpperCase()})` : ""}. `
        + `It noted ${n === 1 ? "it" : "the last one"} when it next started, on ${when(last)}.`;
      add({ k: `bsod:${last}`, s, g: s });
    }
    const errors = whole(w.errors, 1, 5000);
    last = recent(w.last);
    if (errors && last) {
      const s = `Windows logged ${plural(errors, "hardware error")} in the last 7 days, the last on ${when(last)}. That points at the processor, the memory or a card, not at a program.`;
      add({ k: `hw:err:${last}`, s, g: s });
    }
    const warnings = whole(w.warnings, 1, 5000);
    if (warnings) {
      const s = `Windows logged ${plural(warnings, "hardware error")} that it corrected by itself in the last 7 days. A few are harmless; a number that keeps rising is worth a look.`;
      add({ k: "hw:warn", s, g: s });
    }
  }
  if (parts.includes("reboot") && h.reboot === true) {
    const s = "A Windows update is waiting for a restart. Windows may restart the PC by itself, which stops your bots: restart it when they're idle.";
    add({ k: "reboot", s, g: s });
  }
  return { parts, items };
}
// The findings without the names a device or disk gives itself: what Discord and Chief get.
export function healthLines(items) {
  const out = [];
  const devices = items.filter((i) => i.k.startsWith("dev:")).reduce((n, i) => n + (Number(i.n) || 1), 0);
  if (devices) out.push(`${plural(devices, "device")} ${devices === 1 ? "has" : "have"} a problem with ${devices === 1 ? "its" : "their"} driver or setup.`);
  const disks = items.filter((i) => i.k.startsWith("disk:")).length;
  if (disks) out.push(disks === 1 ? "A disk reports a problem: back up what's on it." : `${disks} disks report a problem: back up what's on them.`);
  for (const i of items) if (i.g) out.push(i.g);
  return out;
}
async function healthStored(env) {
  const v = parseDetail((await env.DB.prepare("SELECT v FROM meta WHERE k = ?").bind(PC_HEALTH).first())?.v);
  const items = (Array.isArray(v.items) ? v.items : []).filter((i) => i && typeof i.k === "string" && i.k && typeof i.s === "string")
    .map((i) => ({ k: i.k.slice(0, 120), s: clean(i.s, 300), ...(i.g ? { g: clean(i.g, 300) } : {}), ...(Number(i.n) > 1 ? { n: Number(i.n) } : {}) }));
  return { t: Number(v.t) || 0, asked: Number(v.asked) || 0, parts: (Array.isArray(v.parts) ? v.parts : []).filter((p) => Object.hasOwn(HEALTH_PARTS, p)), items };
}
async function healthSeen(env) {
  try {
    const list = JSON.parse((await env.DB.prepare("SELECT v FROM meta WHERE k = ?").bind(PC_HEALTH_SEEN).first())?.v || "[]");
    return Array.isArray(list) ? list.filter((k) => typeof k === "string").slice(0, 100) : [];
  } catch {
    return [];
  }
}
// For the page (GET /api/pc): the findings you haven't said Got it to, with their names. null when there are none.
async function pcHealthNew(env) {
  if (!env.DB) return null;
  const st = await healthStored(env);
  const seen = await healthSeen(env);
  const items = st.items.filter((i) => !seen.includes(i.k)).map((i) => ({ k: i.k, s: i.s }));
  return items.length ? { t: st.t, items, known: st.items.length - items.length } : null;
}
// For Chief (GET /api/status): every finding, without the names. null until the PC has been checked once.
async function pcHealthAll(env) {
  if (!env.DB) return null;
  const st = await healthStored(env);
  if (!st.t) return null;
  const seen = await healthSeen(env);
  return { t: st.t, lines: healthLines(st.items), unread: st.items.filter((i) => !seen.includes(i.k)).length };
}
// POST /api/pc/health {seen: [keys]}: Got it, on the Inbox's PC health line. A person on the HQ page only. The
// findings stay known (Chief still reads them); the line comes back when something new turns up.
async function pcHealthSeen(request, env, url) {
  const denied = await personOnly(request, env, url);
  if (denied) return denied;
  const body = await request.json().catch(() => ({}));
  await ensureSchema(env.DB);
  const now = new Set((await healthStored(env)).items.map((i) => i.k));
  const keys = (Array.isArray(body?.seen) ? body.seen : []).filter((k) => typeof k === "string" && now.has(k));
  if (!keys.length) return json({ ok: false, error: "Send {seen: [...]}: the findings you've read." }, 400);
  const seen = [...new Set([...(await healthSeen(env)).filter((k) => now.has(k)), ...keys])];
  await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").bind(PC_HEALTH_SEEN, JSON.stringify(seen)).run();
  return json({ ok: true, note: "Got it. This line comes back only if something new turns up." });
}
// Called by the cron: asks the PC once a day (PC_HEALTH: "off" for never), and once it has been back for 10 minutes
// after being off. Says a new finding once.
export async function pcHealthWatch(env, now = Date.now()) {
  if (!shellOn(env) || !env.DB || String(env.PC_HEALTH ?? "").toLowerCase() === "off") return "off";
  let p;
  try {
    p = await pcPresence(env);
  } catch {
    return "relay unreachable";
  }
  if (!p.online) return "offline";
  await ensureSchema(env.DB);
  const prev = await healthStored(env);
  const back = Number((await pcOutages(env))[0]?.on) || 0;
  if (prev.t && now - prev.t < HEALTH_EVERY_MS && !(back > prev.t && now - back >= HEALTH_SETTLE_MS)) return "not due";
  if (prev.asked > prev.t && now - prev.asked < HEALTH_RETRY_MS) return "asked lately";
  const keep = (v) => env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").bind(PC_HEALTH, JSON.stringify(v));
  let answer = null;
  try {
    const res = await relayStub(env).fetch("https://relay/task", { method: "POST", body: JSON.stringify({ action: "health", email: "HQ" }) });
    const data = await res.json();
    if (data?.ok) answer = data.health;
  } catch {
    // asked again in an hour
  }
  const tz = env.HQ_TZ || "America/New_York";
  const { parts, items: found } = healthItems(answer, now, tz);
  if (!parts.length) {
    await keep({ ...prev, asked: now }).run();
    return "no answer";
  }
  // a part the PC couldn't read this time keeps what it said last time, so nothing vanishes and comes back as new
  const missing = Object.entries(HEALTH_PARTS).filter(([part]) => !parts.includes(part) && prev.parts.includes(part));
  const kept = prev.items.filter((i) => missing.some(([, starts]) => starts.some((x) => i.k.startsWith(x))));
  const items = [...found, ...kept];
  const keys = new Set(items.map((i) => i.k));
  const seen = (await healthSeen(env)).filter((k) => keys.has(k)); // a finding that went away and returns is news again
  await env.DB.batch([
    keep({ t: now, asked: now, parts: [...parts, ...missing.map(([part]) => part)], items }),
    env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").bind(PC_HEALTH_SEEN, JSON.stringify(seen)),
  ]);
  const was = new Set(prev.items.map((i) => i.k));
  const fresh = items.filter((i) => !was.has(i.k));
  if (!fresh.length) return items.length ? "nothing new" : "healthy";
  const lines = healthLines(fresh);
  const title = lines.length === 1 ? "PC health: 1 new thing to look at" : `PC health: ${lines.length} new things to look at`;
  // a disk that reports a problem is the one finding worth a buzz; the rest are there to read
  const loud = fresh.some((i) => i.k.startsWith("disk:")) && !isQuiet(await quietSettings(env), now, tz);
  if (loud) await pushMessage(env, { title, body: clean(lines.join(" "), 300), url: "/?tab=checkup", tag: "pc-health" }, env.HQ_URL || "https://agent-hq.example");
  await watchToDiscord(env, "\u{1FA7A}", title, lines.join(" "), "/?tab=checkup", "Open the Inbox", !loud);
  return `told ${lines.length}`;
}

// The run a scheduled bot said was next (its check-in's next_run), if it came and went with no
// check-in: 30 minutes' grace, and never while the bot is working. The page uses the same rule.
const MISSED_GRACE_MS = 30 * 60_000;
// A bot whose scheduled task was still running on the PC when its run came due hasn't stopped (missedWatch asks the
// PC, and notes it on the desk as detail.alive). Some bots run quiet jobs between reports: the GoodPicks scheduler
// does, and that sent a false "missed its run" alert most hours (Dec 19 to 24 2026). Such a bot counts as missed only
// once it has stayed silent this long past its run time.
export const RUNNING_GRACE_MS = 3 * 3600_000;
// How late a run is when missedWatch first asks the PC about it: early enough (the cron comes every 15 minutes) that a
// bot whose task is running is noted before MISSED_GRACE_MS is up, so no screen calls its run missed in between.
const LATE_ASK_MS = 5 * 60_000;
export function missedRun(a, detail, now, env = {}, grace = MISSED_GRACE_MS) {
  const next = Number(detail?.nextRun);
  if (!(next > 0 && now > next + grace && a.updated_at < next && liveState(a, now, env) !== "working")) return 0;
  return Number(detail.alive) === next && now < next + RUNNING_GRACE_MS ? 0 : next;
}
// The PC's "AgentHQ - ..." scheduled tasks as it lists them ({name, bots, state, ...}); null when it can't be asked.
async function pcTaskList(env) {
  try {
    const res = await relayStub(env).fetch("https://relay/task", { method: "POST", body: JSON.stringify({ action: "list", email: "HQ" }) });
    const data = await res.json();
    return data?.ok && Array.isArray(data.tasks) ? data.tasks : null;
  } catch {
    return null;
  }
}

// A scheduled bot missed a run while your PC is on, so the bot itself probably stopped (pcWatch covers
// a PC that's off or asleep). One phone alert per missed run, held through quiet hours, and only once
// the PC has been back 30 minutes, so bots catching up after it wakes aren't flagged.
// ---------- one bot, two PCs (Dec 26 2026) ----------
// The bots moved to a second PC, and one of them was then started on the first PC again. Had the second PC come back
// up, that bot would have run twice: two check-ins a minute on one desk, two posts in Discord, and nothing saying so.
// So a bot's check-in names its PC ("host"), and a desk whose check-ins go back and forth between two PCs is put on a
// "Two PCs" desk in the Ops room that waits on you (the Inbox, a phone alert, Discord) until one copy is turned off.
//
// Moving a bot is one change of PC and is never flagged, nor is moving it back later. Back and forth means three
// changes within TWO_PC_WINDOW_MS, or two changes within TWO_PC_QUICK_MS of each other: two PCs running the same
// daily bot check in seconds apart, once a day.
//
// The PowerShell helper doesn't check in: it holds a connection to the relay, one PC at a time. The PC that has it
// keeps it and a second PC's helper is refused (src/shell.js), asking again every minute. A PC whose connection has
// only died is dropped after three minutes, so a helper still being refused after TWO_HELPER_MIN_MS means the first
// one is alive: two helpers, and "PowerShell helper" goes on the same desk until the second stops asking.
export const TWO_PC_WINDOW_MS = 2 * 3600_000;
export const TWO_PC_QUICK_MS = 5 * 60_000;
export const TWO_HELPER_MIN_MS = 5 * 60_000;
export const TWO_HELPER_FRESH_MS = 3 * 60_000;
const TWO_PC_ID = "two-pcs";
const TWO_PC_CLEAR = "No bot is running on two PCs";

// detail.pc: {h: the PC it last reported from, t: when, prev: {h, t} the PC before, flips: changes of PC in a row
// (each within the window of the one before), flipAt: the last change, gap: the time between the last two changes}
export function pcSeen(pc, host, now) {
  if (!pc || typeof pc !== "object" || !pc.h) return { h: host, t: now };
  if (pc.h === host) return { ...pc, t: now };
  const gap = now - (Number(pc.flipAt) || 0);
  const again = gap < TWO_PC_WINDOW_MS;
  return { h: host, t: now, prev: { h: pc.h, t: Number(pc.t) || now }, flips: again ? (Number(pc.flips) || 0) + 1 : 1,
    flipAt: now, gap: again ? gap : undefined };
}

export function twoPcs(pc, now) {
  if (!pc || typeof pc !== "object" || now - (Number(pc.flipAt) || 0) >= TWO_PC_WINDOW_MS) return false;
  const flips = Number(pc.flips) || 0;
  return flips >= 3 || (flips >= 2 && Number(pc.gap) <= TWO_PC_QUICK_MS);
}

// What pcPresence says about a second helper, as a line for the desk; null when there isn't one.
export function twoHelpers(p, now) {
  const r = p?.online ? p.rival : null;
  const name = (v) => (typeof v === "string" ? clean(v, 40) : ""); // what the relay says is checked, like anything else
  const holder = name(r?.holder);
  if (!holder || !(now - r.last < TWO_HELPER_FRESH_MS) || !(r.last - r.first >= TWO_HELPER_MIN_MS)) return null;
  const other = name(r.h) || "another PC (an older helper, which doesn't give its name)";
  return { name: "PowerShell helper", sub: `${holder} has the HQ's connection; ${other} keeps asking for it` };
}

// Puts every desk that is going back and forth, and a second PowerShell helper, on the "Two PCs" desk, or clears that
// desk once there is none. Called when a check-in starts or ends it for a desk, and by the cron (it ends by time
// passing, not by a check-in; a second helper is only seen by the cron).
export async function twoPcSync(env, origin, now = Date.now()) {
  if (!env.DB) return "off";
  await ensureSchema(env.DB);
  const rows = (await env.DB.prepare("SELECT id, name, status, message, detail FROM agents").all()).results;
  const both = rows.map((a) => ({ name: a.name, pc: parseDetail(a.detail).pc })).filter((m) => twoPcs(m.pc, now))
    .map((m) => ({ name: m.name, sub: `From ${m.pc.h} and ${m.pc.prev?.h || "another PC"}, in turn` }));
  // a relay that can't be reached says nothing about the helper: the bots are still listed
  const helper = shellOn(env) ? await pcPresence(env).then((p) => twoHelpers(p, now), () => null) : null;
  if (helper) both.push(helper);
  both.sort((x, y) => x.name.localeCompare(y.name));
  const desk = rows.find((a) => a.id === TWO_PC_ID);
  const base = { id: TWO_PC_ID, name: "Two PCs", grp: "Ops", system: "HQ" };
  if (!both.length) { // a desk you marked seen is idle already, but still says which bots: that goes too
    if (!desk || desk.message === TWO_PC_CLEAR) return "none";
    // "seen" ends with it: Mark seen keeps it quiet for as long as it goes on, and if it starts again you're told again
    await upsert(env.DB, { ...base, status: "idle", message: TWO_PC_CLEAR, info: { note: "" }, clear: ["seen"] }, now, false);
    return "cleared";
  }
  const names = both.map((m) => m.name);
  const rec = { ...base, status: "needs_approval", hold: true,
    message: clean(`${names.length === 1 ? "1 bot is" : `${names.length} bots are`} running on two PCs: ${names.join(", ")}`, 140),
    info: { note: "Two computers are each running a copy of the same bot." },
    ask: cleanAsk({ do: "Turn that bot's task off on one of the two PCs (Task Scheduler, or Disable-ScheduledTask), so only one copy runs. This clears by itself once the second copy has stopped: within about two hours for a bot, 20 minutes for the PowerShell helper.",
      items: both.slice(0, 25).map((m) => ({ t: m.name, s: m.sub })),
      more: Math.max(0, both.length - 25) || undefined }) };
  const res = await upsert(env.DB, rec, now, false, alertStates(env));
  if (res.alert) await Promise.all([sendAlert(env, rec, origin), alertPush(env, rec, origin, now)]);
  return `flagged ${names.length}`;
}

export async function missedWatch(env, now = Date.now()) {
  if (!shellOn(env) || !env.DB) return "off";
  let p;
  try {
    p = await pcPresence(env);
  } catch {
    return "relay unreachable";
  }
  await ensureSchema(env.DB);
  if (!p.online) {
    await env.DB.prepare("DELETE FROM meta WHERE k = 'pc_up'").run();
    return "pc offline";
  }
  const up = await env.DB.prepare("SELECT v FROM meta WHERE k = 'pc_up'").first();
  if (!up) await env.DB.prepare("INSERT INTO meta (k, v) VALUES ('pc_up', ?)").bind(String(now)).run();
  if (!up || now - Number(up.v) < MISSED_GRACE_MS) return "pc just came back";
  const [agentRows, toldRows] = await env.DB.batch([
    env.DB.prepare("SELECT id, name, status, message, updated_at, detail FROM agents ORDER BY name"),
    env.DB.prepare("SELECT k, v FROM meta WHERE k LIKE 'missed:%'"),
  ]);
  const told = new Map(toldRows.results.map((r) => [r.k.slice(7), Number(r.v)]));
  // runs that look missed, and runs a few minutes late that soon will
  const cand = agentRows.results.map((a) => ({ a, d: parseDetail(a.detail) }))
    .map((m) => ({ ...m, next: missedRun(m.a, m.d, now, env, LATE_ASK_MS) }))
    .filter((m) => m.next && m.d.kind !== "subagent" && told.get(m.a.id) !== m.next);
  if (!cand.length) return "none";
  // Before saying a bot stopped, ask the PC. A task that's still running hasn't: that's noted on the desk
  // (detail.alive), so no screen calls the run missed, and there's no alert unless it then stays silent for
  // RUNNING_GRACE_MS. A PC that doesn't answer, or an older helper: the alert goes out, as it always did.
  const tasks = await pcTaskList(env);
  const taskOf = (m) => tasks?.find((t) => (Array.isArray(t.bots) ? t.bots : [t.bot]).includes(m.a.name)) || null;
  const running = (m) => taskOf(m)?.state === "Running";
  const alive = cand.filter((m) => Number(m.d.alive) !== m.next && running(m));
  if (alive.length) {
    await env.DB.batch(alive.map((m) => env.DB.prepare("UPDATE agents SET detail = json_set(detail, '$.alive', ?) WHERE id = ? AND json_valid(detail)")
      .bind(m.next, m.a.id)));
  }
  const missed = cand.filter((m) => !alive.includes(m) && missedRun(m.a, m.d, now, env)); // the 30 minutes are up
  if (!missed.length) return alive.length ? "running" : "none";
  const tz = env.HQ_TZ || "America/New_York";
  if (isQuiet(await quietSettings(env), now, tz)) return "quiet";
  const at = (t) => localTime(t, tz, { hour: "numeric", minute: "2-digit" });
  const one = missed.length === 1 ? missed[0] : null;
  const stuck = missed.filter(running); // still running, and silent past RUNNING_GRACE_MS
  const title = one ? `${one.a.name} missed its ${at(one.next)} run` : `${missed.length} bots missed a run`;
  const names = one ? "" : `${missed.map((m) => m.a.name).join(", ")}. `;
  const why = one && stuck.length ? "It's still running on your PC but hasn't reported for hours, so it's probably stuck."
    : `Your PC is on, so ${one ? "it has" : "they have"} probably stopped${stuck.length ? " or got stuck" : ""}.`;
  const path = one ? `/approve.html?agent=${encodeURIComponent(one.a.id)}` : "/approve.html"; // Restart from the approval page
  const sent = await pushMessage(env, { title, body: `${names}${why} Tap to restart ${one ? "it" : "them"} from your phone.`, url: path, tag: "missed" },
    env.HQ_URL || "https://agent-hq.example");
  // In Discord, Restart is on the alert too when it's one bot whose task is on the /run list. It asks first, like /run.
  const task = one ? taskOf(one)?.name : "";
  const extra = task && discordTasks(env).includes(task) ? [pressable("Restart", `ask:restart:${task}`)] : [];
  await watchToDiscord(env, "\u23F0", title, `${names}${why} Restart ${one ? "it" : "them"} ${extra.length ? "here or " : ""}from the HQ.`,
    path, "Open to restart", false, extra);
  await env.DB.batch(missed.map((m) => env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").bind(`missed:${m.a.id}`, String(m.next))));
  return `sent to ${sent}`;
}

// Empty output (Dec 20 2026): GoodPicks ran every day from Dec 18 to 20, checked in as healthy each time, and made
// no pick, and nothing here said so. A bot can add "output" to its check-in, {"count": 3, "what": "picks", "days": 2}:
// what this run produced and how many days of nothing are worth a flag (OUTPUT_DAYS by default, 1 to 30).
export const OUTPUT_DAYS = 2;
export function cleanProgress(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const of = Math.round(Number(raw.of));
  const step = Math.round(Number(raw.step));
  if (!Number.isFinite(of) || !Number.isFinite(step) || of < 1 || of > 20 || step < 1 || step > of) return null;
  const out = { step, of, label: clean(raw.label, 40) };
  const pct = Number(raw.pct);
  if (raw.pct !== undefined && raw.pct !== null && Number.isFinite(pct)) out.pct = Math.min(100, Math.max(0, Math.round(pct)));
  return out;
}

export function cleanOutput(raw) {
  if (!raw || typeof raw !== "object") return null;
  const count = Number(raw.count);
  if (!Number.isFinite(count) || count < 0) return null;
  return { count: Math.floor(count), what: clean(raw.what, 40) || "results",
    days: Math.min(Math.max(Math.round(Number(raw.days) || OUTPUT_DAYS), 1), 30) };
}

// A bot that reports output and has produced nothing for its "days", counted from its last run with output (or
// from when it first reported, if it never has): { days, what, from }, else null. Only while it still runs: a bot
// that stopped checking in is a missed run (missedWatch), not empty output. The page uses the same rule.
export function noOutput(a, detail, now) {
  const o = detail?.output;
  if (!o || detail.kind === "subagent") return null;
  const from = Number(o.at) || Number(o.since) || 0;
  const span = (Number(o.days) || OUTPUT_DAYS) * 86400_000;
  if (!from || now - from < span || now - a.updated_at > span) return null;
  return { days: Math.floor((now - from) / 86400_000), what: o.what || "results", from };
}

// One phone alert per stretch of empty output (a run with output ends the stretch; the next one alerts again), held
// through quiet hours. The PC doesn't need to be on: the bot is checking in, so it is.
export async function outputWatch(env, now = Date.now()) {
  if (!env.DB) return "off";
  await ensureSchema(env.DB);
  const [agentRows, toldRows] = await env.DB.batch([
    env.DB.prepare("SELECT id, name, status, message, updated_at, detail FROM agents ORDER BY name"),
    env.DB.prepare("SELECT k, v FROM meta WHERE k LIKE 'nooutput:%'"),
  ]);
  const told = new Map(toldRows.results.map((r) => [r.k.slice(9), r.v]));
  const empty = agentRows.results.map((a) => ({ a, n: noOutput(a, parseDetail(a.detail), now) }))
    .filter((m) => m.n && told.get(m.a.id) !== String(m.n.from));
  if (!empty.length) return "none";
  if (isQuiet(await quietSettings(env), now, env.HQ_TZ || "America/New_York")) return "quiet";
  const one = empty.length === 1 ? empty[0] : null;
  const sent = await pushMessage(env, {
    title: one ? `${one.a.name} has made no ${one.n.what} in ${one.n.days} days` : `${empty.length} bots are running but producing nothing`,
    body: (one ? "" : `${empty.map((m) => `${m.a.name} (no ${m.n.what} in ${m.n.days} days)`).join(", ")}. `)
      + "It keeps running and checking in, so something upstream is probably blocking it. Tap for the Inbox.",
    url: "/?tab=checkup",
    tag: "output",
  }, env.HQ_URL || "https://agent-hq.example");
  const which = one ? "" : `${empty.map((m) => `${m.a.name} (no ${m.n.what} in ${m.n.days} days)`).join(", ")}. `;
  await watchToDiscord(env, "\u{1F4ED}", one ? `${one.a.name} has made no ${one.n.what} in ${one.n.days} days` : `${empty.length} bots are running but producing nothing`,
    `${which}${one ? "It keeps" : "They keep"} running and checking in, so something upstream is probably blocking ${one ? "it" : "them"}.`,
    "/?tab=checkup", "Open the Inbox");
  await env.DB.batch(empty.map((m) => env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").bind(`nooutput:${m.a.id}`, String(m.n.from))));
  return `sent to ${sent}`;
}

// Sends one alert to every subscribed phone or browser. Returns how many push services accepted it.
export async function sendPush(env, rec, origin) {
  return pushMessage(env, {
    ...alertMessage(rec),
    url: deskPath(rec),
    tag: rec.id || "hq",
  }, origin);
}

// Where an alert opens: the phone's approval page for a desk waiting on you (Approve / Decline there), else its card.
export const deskPath = (rec) => !rec.id ? "/" : rec.status === "needs_approval" && !inSession(rec)
  ? `/approve.html?agent=${encodeURIComponent(rec.id)}`
  : `/?agent=${encodeURIComponent(rec.id)}`;

async function pushMessage(env, msg, origin) {
  if (!env.VAPID_PUBLIC || !env.VAPID_PRIVATE) return 0;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO push_msgs (ts, title, body, url, tag) VALUES (?, ?, ?, ?, ?)")
      .bind(Date.now(), msg.title, msg.body, msg.url, msg.tag),
    env.DB.prepare("DELETE FROM push_msgs WHERE id <= (SELECT MAX(id) FROM push_msgs) - 50"),
  ]);
  const subs = (await env.DB.prepare("SELECT endpoint, p256dh, auth FROM push_subs ORDER BY created DESC LIMIT 20").all()).results;
  const payload = new TextEncoder().encode(JSON.stringify(msg));
  let sent = 0;
  for (const sub of subs) {
    const { endpoint } = sub;
    if (!pushEndpointOk(endpoint)) continue;
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { ...(await vapidHeaders(env, endpoint, origin)), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream" },
        body: await encryptPush(sub, payload),
      });
      if (res.status === 404 || res.status === 410) {
        await env.DB.prepare("DELETE FROM push_subs WHERE endpoint = ?").bind(endpoint).run(); // that phone unsubscribed
      } else if (res.ok) sent++;
      else console.error("push refused", res.status, new URL(endpoint).hostname);
    } catch (err) {
      console.error("push failed", err);
    }
  }
  return sent;
}

// ---------- usage: runs and tokens per bot ----------

const arr = (v) => (Array.isArray(v) ? v : []);
function otelAttrs(list) {
  const out = {};
  for (const a of arr(list)) {
    const v = a?.value || {};
    out[String(a?.key)] = v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue ?? "";
  }
  return out;
}

// POST /api/checkin?type=otlp  OTLP/JSON metrics. Keeps only *.token.usage (by type) and *.cost.usage,
// per session and day. Everything else (models, tool names, any account fields) is dropped.
async function writeOtlp(request, env, ctx) {
  if (!(request.headers.get("Content-Type") || "").includes("json")) {
    return json({ error: "Send OTLP as JSON: set OTEL_EXPORTER_OTLP_METRICS_PROTOCOL=http/json." }, 415);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Body must be JSON." }, 400);
  }
  const now = Date.now();
  const day = dayKey(now);
  const adds = new Map(); // "session|kind" -> amount
  const cumulative = [];
  let points = 0;
  for (const rm of arr(body?.resourceMetrics)) {
    const res = otelAttrs(rm?.resource?.attributes);
    for (const sm of arr(rm?.scopeMetrics)) {
      for (const m of arr(sm?.metrics)) {
        const name = String(m?.name || "");
        const isTokens = name.endsWith(".token.usage");
        if (!isTokens && !name.endsWith(".cost.usage")) continue;
        const sum = m.sum;
        if (!sum) continue;
        const cumul = sum.aggregationTemporality === 2 || sum.aggregationTemporality === "AGGREGATION_TEMPORALITY_CUMULATIVE";
        for (const dp of arr(sum.dataPoints)) {
          if (++points > 500) break;
          const a = { ...res, ...otelAttrs(dp?.attributes) };
          const session = clean(a["session.id"], 64) || "unknown";
          const kind = isTokens ? clean(a.type, 20) || "tokens" : "cost";
          const value = Number(dp?.asDouble ?? dp?.asInt ?? 0);
          if (!Number.isFinite(value) || value < 0 || value > 1e10) continue;
          const key = `${session}|${kind}`;
          if (cumul) cumulative.push({ k: `${session}|${name}|${kind}|${clean(a.model, 60)}`, key, value });
          else adds.set(key, (adds.get(key) ?? 0) + value);
        }
      }
    }
  }
  // cumulative counters: add what grew since the last export (a restart starts again from 0)
  for (let i = 0; i < cumulative.length; i += 50) {
    const part = cumulative.slice(i, i + 50);
    const prev = new Map((await env.DB.prepare(`SELECT k, v FROM otel_last WHERE k IN (${part.map(() => "?").join(",")})`)
      .bind(...part.map((c) => c.k)).all()).results.map((r) => [r.k, r.v]));
    for (const c of part) {
      const last = prev.get(c.k);
      const grew = last === undefined || c.value < last ? c.value : c.value - last;
      adds.set(c.key, (adds.get(c.key) ?? 0) + grew);
    }
    await env.DB.batch(part.map((c) => env.DB.prepare(
      "INSERT INTO otel_last (k, v, ts) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, ts = excluded.ts"
    ).bind(c.k, c.value, now)));
  }
  const stmts = [...adds].filter(([, v]) => v > 0).map(([key, v]) => {
    const [session, kind] = key.split("|");
    return env.DB.prepare(
      `INSERT INTO token_usage (day, session_id, kind, amount) VALUES (?, ?, ?, ?)
       ON CONFLICT(day, session_id, kind) DO UPDATE SET amount = amount + excluded.amount`
    ).bind(day, session, kind, v);
  });
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  // sessions that just spent money: did their desk pass its daily limit?
  const spent = [...new Set([...adds].filter(([key, v]) => v > 0 && key.endsWith("|cost")).map(([key]) => key.split("|")[0]))];
  if (spent.length) {
    const p = checkLimits(env, spent, now, new URL(request.url).origin).catch((err) => console.error("limits", err));
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p);
    else await p;
  }
  if (Math.random() < 0.02) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM otel_last WHERE ts < ?").bind(now - 7 * 86_400_000),
      env.DB.prepare("DELETE FROM sessions WHERE ts < ?").bind(now - 90 * 86_400_000),
      env.DB.prepare("DELETE FROM meta WHERE k LIKE 'limit:%' AND substr(k, -10) < ?").bind(dayKey(now - 14 * 86_400_000)),
    ]);
  }
  return json({}); // an empty ExportMetricsServiceResponse = accepted
}

const TOKEN_KINDS = ["input", "output", "cacheRead", "cacheCreation"];

export async function usageReport(env, days = 1, now = Date.now()) {
  const keys = lastDays(days, now);
  const marks = keys.map(() => "?").join(",");
  const [agentRows, actRows, tokRows, limRows] = await env.DB.batch([
    env.DB.prepare("SELECT id, name, grp, system, detail FROM agents"),
    env.DB.prepare(`SELECT agent_id, SUM(runs) AS runs FROM activity WHERE day IN (${marks}) GROUP BY agent_id`).bind(...keys),
    env.DB.prepare(
      `SELECT COALESCE(s.agent_id, '') AS agent_id, t.kind, SUM(t.amount) AS amount
       FROM token_usage t LEFT JOIN sessions s ON s.session_id = t.session_id
       WHERE t.day IN (${marks}) GROUP BY COALESCE(s.agent_id, ''), t.kind`
    ).bind(...keys),
    env.DB.prepare("SELECT agent_id, daily_usd FROM limits"),
  ]);
  const agents = new Map(agentRows.results.map((a) => [a.id, a]));
  const limits = new Map(limRows.results.map((l) => [l.agent_id, l.daily_usd]));
  const fallback = defaultLimit(env);
  const rows = new Map();
  const row = (id) => {
    if (!rows.has(id)) {
      const a = agents.get(id);
      const sub = a && parseDetail(a.detail).kind === "subagent";
      rows.set(id, { id, name: a ? a.name : id ? "Removed bot" : "Sessions not matched to a desk", group: a?.grp || "", system: a?.system || "",
        runs: 0, tokens: {}, total: 0, cost: 0, sub });
    }
    return rows.get(id);
  };
  for (const r of actRows.results) if (r.runs) row(r.agent_id).runs += r.runs;
  for (const r of tokRows.results) {
    const x = row(r.agent_id);
    if (r.kind === "cost") x.cost += r.amount;
    else {
      x.tokens[r.kind] = (x.tokens[r.kind] ?? 0) + Math.round(r.amount);
      x.total += Math.round(r.amount);
    }
  }
  const list = [...rows.values()].filter((r) => !r.sub && (r.runs || r.total || r.cost))
    .map(({ sub, ...r }) => {
      const limit = r.id ? limits.get(r.id) ?? (fallback || null) : null;
      // a daily limit compares with one day only
      return { ...r, cost: Math.round(r.cost * 10000) / 10000, limit, over: days === 1 && !!limit && r.cost >= limit };
    })
    .sort((a, b) => b.total - a.total || b.runs - a.runs || a.name.localeCompare(b.name));
  const total = list.reduce((t, r) => ({ runs: t.runs + r.runs, total: t.total + r.total, cost: t.cost + r.cost }), { runs: 0, total: 0, cost: 0 });
  total.cost = Math.round(total.cost * 10000) / 10000;
  const tracking = await env.DB.prepare("SELECT COUNT(*) AS n FROM token_usage").first();
  return { days, from: keys.at(-1), to: keys[0], tz: zone, rows: list, total, kinds: TOKEN_KINDS, tokensOn: (tracking?.n ?? 0) > 0, defaultLimit: fallback || null };
}

async function usageRoute(request, env, url) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to see the office." }, 401);
  const days = Math.min(30, Math.max(1, Math.floor(Number(url.searchParams.get("days")) || 1)));
  return json(await usageReport(env, days));
}

// ---------- daily spending limits ----------
// A limit is US dollars a day at API prices (Claude Code's cost counter), per desk, per day in HQ_TZ.
// It is kept by desk id, so it outlives the desk. Passing it gets you one phone alert per bot per day, a line in
// its terminal, an Inbox item and a line in the next morning summary.
// DAILY_LIMIT_USD (off unless set) is the limit for desks that have none of their own.
// Passing it doesn't stop a bot unless you tick "Stop it at the limit" on its card (Dec 24 2026; meta limitstop:<id>).
// Then a bot that scripts/bot.py runs asks the HQ before each run and every minute of it (limitState, through the
// read route), doesn't start once it is past the limit, and ends Claude Code part-way when a run passes it. The bot
// stops itself: the HQ only answers. It can't stop a Claude Code session you are typing in.

const ASK_ITEMS = 25;
const askUrl = (u) => {
  const s = String(u ?? "").trim();
  return /^https?:\/\/[^\s"'<>]{1,600}$/i.test(s) ? s : "";
};
// A waiting bot's "ask": what to do, the things waiting (each a line, a second line and a link) and one
// main link. Only http(s) links are kept; text is cleaned and secrets hidden like everything else.
export const ITEM_ACTIONS = ["applied", "pick", "draft"]; // Mark applied; Approve / Decline a GoodPicks pick; Draft application

// {title, items}: like an ask's items, shown on the card whatever the status (the Applications desk's "To submit")
export function cleanList(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const items = cleanAsk({ items: raw.items, more: raw.more });
  if (!items?.items) return undefined;
  return { title: clean(raw.title, 40) || "List", ...items };
}

export function cleanAsk(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const items = (Array.isArray(raw.items) ? raw.items : []).slice(0, ASK_ITEMS).map((it) => {
    const item = { t: redact(it?.t ?? it?.text ?? "", 140) };
    const sub = redact(it?.s ?? it?.sub ?? "", 200);
    const url = askUrl(it?.u ?? it?.url);
    const file = [it?.f ?? it?.file, sub].map((x) => String(x ?? "").trim()).find((x) => WIN_PATH.test(x));
    if (sub) item.s = sub;
    if (url) item.u = url;
    if (file) item.f = file; // a file on your PC: its card gets Open and Show in folder
    const act = String(it?.a ?? "");
    const key = String(it?.k ?? "");
    if (ITEM_ACTIONS.includes(act) && /^[a-f0-9]{16}$/.test(key)) Object.assign(item, { a: act, k: key }); // Mark applied
    const bet = betHint(it?.b);
    if (bet) item.b = bet; // a Kalshi pick: its card gets "Log my bet"
    return item;
  }).filter((it) => it.t);
  const ask = {};
  if (items.length) ask.items = items;
  const todo = redact(raw.do ?? "", 300);
  if (todo) ask.do = todo;
  const linkUrl = askUrl(raw.link?.u ?? raw.link?.url);
  if (linkUrl) ask.link = { t: redact(raw.link?.t ?? raw.link?.text ?? "", 60) || "Open", u: linkUrl };
  const more = Math.round(Number(raw.more));
  if (Number.isFinite(more) && more > 0) ask.more = Math.min(more, 99_999);
  return Object.keys(ask).length ? ask : undefined;
}

// POST /api/agents/:id/seen  from the card's "Mark seen" button
async function markSeen(request, env, url, id) {
  // a logged-in person only: a bot holding the agent token can't dismiss its own request
  const denied = await personOnly(request, env, url);
  if (denied) return denied;
  const res = await seenDesk(env, id, Date.now(), "You marked this seen");
  return json(res, res.code || 200);
}

// Mark seen: the desk goes idle with "Seen: <what it waited on>". From the HQ and from Discord.
async function seenDesk(env, id, now, why) {
  const a = await env.DB.prepare("SELECT name, status, message, detail FROM agents WHERE id = ?").bind(id).first();
  if (!a) return { error: "That desk isn't in the office any more.", code: 404 };
  if (a.status !== "needs_approval") return { ok: true, status: a.status, message: a.message };
  const detail = parseDetail(a.detail);
  const message = seenText(a.message);
  detail.seen = { m: a.message, t: now };
  delete detail.hold;
  delete detail.ask;
  delete detail.alert;
  const steps = Array.isArray(detail.steps) ? detail.steps : [];
  detail.steps = [{ t: now, s: "idle", m: message }, ...steps].slice(0, KEEP_STEPS);
  await env.DB.batch([
    env.DB.prepare("UPDATE agents SET status = 'idle', message = ?, updated_at = ?, detail = ? WHERE id = ?")
      .bind(message, now, JSON.stringify(detail), id),
    env.DB.prepare("INSERT INTO events (agent_id, name, status, message, ts) VALUES (?, ?, 'idle', ?, ?)").bind(id, a.name, message, now),
  ]);
  await addLog(env.DB, [{ a: id, k: "end", t: why }], now);
  await settleAlert(env, id, now).catch(() => "none");
  return { ok: true, status: "idle", message };
}

// ---------- snooze ----------
// The time a local clock in tz shows as y-mo-d h:mi.
function zonedTime(tz, y, mo, d, h, mi) {
  const want = Date.UTC(y, mo - 1, d, h, mi);
  let t = want;
  for (let i = 0; i < 3; i++) {
    const p = localParts(t, tz);
    t += want - Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute);
  }
  return t;
}

// When a snooze ends: "hour" in an hour; "tonight" at 7 PM today; "morning" at the next morning summary
// (half past SUMMARY_HOUR, 8:30 AM by default), which lists it, so that one comes back without its own alert.
export function snoozeUntil(choice, now, env = {}) {
  const tz = env.HQ_TZ || "America/New_York";
  const p = localParts(now, tz);
  const at = (q, h, mi) => zonedTime(tz, +q.year, +q.month, +q.day, h, mi);
  if (choice === "hour") return { until: now + 3600_000, quiet: false };
  if (choice === "tonight") {
    const t = at(p, 19, 0);
    return t > now + 15 * 60_000 ? { until: t, quiet: false } : null;
  }
  if (choice === "morning") {
    const on = String(env.SUMMARY_HOUR ?? "8").toLowerCase() !== "off";
    const hour = on ? Math.min(23, Math.max(0, num(env.SUMMARY_HOUR, 8))) : 8;
    let t = at(p, hour, 30);
    if (t <= now + 15 * 60_000) t = at(localParts(at(p, 12, 0) + 86400_000, tz), hour, 30); // tomorrow's
    return { until: t, quiet: on };
  }
  return null;
}

export function snoozeText(m, until, now, env = {}) {
  const tz = env.HQ_TZ || "America/New_York";
  const day = (t) => localTime(t, tz, { year: "numeric", month: "numeric", day: "numeric" });
  const when = localTime(until, tz, day(until) === day(now)
    ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", hour: "numeric", minute: "2-digit" });
  return clean(`Snoozed until ${when}: ${m || "waiting on you"}`, 140);
}

// POST /api/agents/:id/snooze  from the card's and the Inbox's Snooze buttons
async function snoozeRoute(request, env, url, id) {
  const denied = await personOnly(request, env, url);
  if (denied) return denied;
  const body = await request.json().catch(() => ({}));
  const choice = String(body.for || "");
  const a = await env.DB.prepare("SELECT name, grp, system, status, message, detail FROM agents WHERE id = ?").bind(id).first();
  if (!a) return json({ error: "That desk isn't in the office any more." }, 404);
  const now = Date.now();
  const detail = parseDetail(a.detail);
  if (choice === "now") {
    if (!detail.snooze) return json({ ok: true, status: a.status, message: a.message });
    return json({ ok: true, ...(await wake(env, { id, ...a, detail }, now, { push: false, why: "You brought it back" })) });
  }
  const res = await snoozeDesk(env, { id, ...a, detail }, choice, now, "You snoozed this.");
  return json(res, res.code || 200);
}

// Snooze: idle until then, then back to waiting on you (wakeSnoozed). From the HQ and from Discord.
async function snoozeDesk(env, a, choice, now, why) {
  const { id, detail } = a;
  if (a.status !== "needs_approval") return { error: "It isn't waiting on you any more.", code: 409 };
  const when = snoozeUntil(choice, now, env);
  if (!when) {
    return { error: choice === "tonight" ? "It's already evening. Pick 1 hour or morning." : "Pick 1 hour, tonight or morning.", code: 400 };
  }
  const message = snoozeText(a.message, when.until, now, env);
  detail.snooze = { m: a.message, text: message, until: when.until, quiet: when.quiet, hold: !!detail.hold, ask: detail.ask, t: now };
  delete detail.hold;
  delete detail.ask;
  delete detail.alert;
  const steps = Array.isArray(detail.steps) ? detail.steps : [];
  detail.steps = [{ t: now, s: "idle", m: message }, ...steps].slice(0, KEEP_STEPS);
  await env.DB.batch([
    env.DB.prepare("UPDATE agents SET status = 'idle', message = ?, updated_at = ?, detail = ? WHERE id = ?")
      .bind(message, now, JSON.stringify(detail), id),
    env.DB.prepare("INSERT INTO events (agent_id, name, status, message, ts) VALUES (?, ?, 'idle', ?, ?)").bind(id, a.name, message, now),
  ]);
  await addLog(env.DB, [{ a: id, k: "end", t: `${why} ${message}` }], now);
  await settleAlert(env, id, now).catch(() => "none");
  return { ok: true, status: "idle", message, snooze: detail.snooze };
}

// Puts a snoozed desk back to waiting on you, with what it was waiting on, and (unless quiet) a phone alert.
async function wake(env, a, now, { push = true, why = "Back from snooze" } = {}) {
  const detail = a.detail;
  const s = detail.snooze;
  delete detail.snooze;
  if (s.hold) detail.hold = true;
  if (s.ask) detail.ask = s.ask;
  const message = s.m;
  const alert = push && !s.quiet;
  if (alert) detail.alert = { s: "needs_approval", t: now };
  const steps = Array.isArray(detail.steps) ? detail.steps : [];
  detail.steps = [{ t: now, s: "needs_approval", m: message }, ...steps].slice(0, KEEP_STEPS);
  await env.DB.batch([
    env.DB.prepare("UPDATE agents SET status = 'needs_approval', message = ?, updated_at = ?, detail = ? WHERE id = ?")
      .bind(message, now, JSON.stringify(detail), a.id),
    env.DB.prepare("INSERT INTO events (agent_id, name, status, message, ts) VALUES (?, ?, 'needs_approval', ?, ?)").bind(a.id, a.name, message, now),
  ]);
  await addLog(env.DB, [{ a: a.id, k: CHECKIN_KIND.needs_approval, t: `${why}: ${message}` }], now);
  if (alert) {
    const origin = env.HQ_URL || "https://agent-hq.example";
    const rec = { id: a.id, name: a.name, grp: a.grp, system: a.system, status: "needs_approval", message, ask: s.ask };
    await Promise.all([sendAlert(env, rec, origin).catch(() => false), alertPush(env, rec, origin, now).catch(() => 0)]);
  }
  return { status: "needs_approval", message, detail };
}

// Called by the cron: every snooze that has ended comes back. Returns how many did.
export async function wakeSnoozed(env, now = Date.now()) {
  if (!env.DB) return 0;
  await ensureSchema(env.DB);
  const rows = (await env.DB.prepare(`SELECT id, name, grp, system, status, message, detail FROM agents WHERE detail LIKE '%"snooze":%'`).all()).results;
  let n = 0;
  for (const a of rows) {
    const detail = parseDetail(a.detail);
    if (!detail.snooze || !(Number(detail.snooze.until) <= now)) continue;
    await wake(env, { ...a, detail }, now);
    n++;
  }
  return n;
}

const MAX_LIMIT_USD = 10_000;
export function defaultLimit(env) {
  const v = Number(env.DAILY_LIMIT_USD);
  return Number.isFinite(v) && v > 0 ? v : 0;
}
const usd = (v) => `$${Number(v).toFixed(2)}`;
const limitKey = (id, day) => `limit:${id}:${day}`;
const LIMIT_STOP = "limitstop:"; // meta limitstop:<desk id>: "Stop it at the limit" is on for that desk
const limitStopOn = async (env, id) => !!(await env.DB.prepare("SELECT 1 AS x FROM meta WHERE k = ?").bind(LIMIT_STOP + id).first());
// Where a desk stands today: {limit, spent, stop, reason}. stop: it has passed its limit and is set to stop there.
export async function limitState(env, id, now = Date.now()) {
  const [limRow, spentRow, stopRow] = await env.DB.batch([
    env.DB.prepare("SELECT daily_usd FROM limits WHERE agent_id = ?").bind(id),
    env.DB.prepare("SELECT SUM(t.amount) AS spent FROM token_usage t JOIN sessions s ON s.session_id = t.session_id WHERE t.day = ? AND t.kind = 'cost' AND s.agent_id = ?")
      .bind(dayKey(now), id),
    env.DB.prepare("SELECT 1 AS x FROM meta WHERE k = ?").bind(LIMIT_STOP + id),
  ]);
  const limit = Number(limRow.results[0]?.daily_usd ?? defaultLimit(env)) || null;
  const spent = Math.round((Number(spentRow.results[0]?.spent) || 0) * 100) / 100;
  const stop = !!limit && spent >= limit && stopRow.results.length > 0;
  return { limit, spent, stop,
    reason: stop ? `Stopped at today's ${usd(limit)} limit: ${usd(spent)} so far at API prices. It runs again tomorrow, or raise the limit on its card.` : "" };
}

// POST /api/limits/:id  {daily_usd: 5 | null}
async function setLimit(request, env, url, id) {
  // a logged-in person on the HQ page only: a bot holding the agent token can't raise its own limit
  const denied = await personOnly(request, env, url);
  if (denied) return denied;
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Body must be JSON." }, 400);
  }
  const raw = body?.daily_usd;
  const now = Date.now();
  const clearToday = env.DB.prepare("DELETE FROM meta WHERE k = ?").bind(limitKey(id, dayKey(now)));
  // "stop": true | false turns "Stop it at the limit" on or off for this desk, with or without a new amount
  const hasStop = typeof body?.stop === "boolean";
  const setStop = () => (body.stop
    ? env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, '1')").bind(LIMIT_STOP + id)
    : env.DB.prepare("DELETE FROM meta WHERE k = ?").bind(LIMIT_STOP + id));
  if (hasStop && !(body && "daily_usd" in body)) {
    await setStop().run();
    return json({ ok: true, stop: body.stop });
  }
  if (raw === null || raw === "" || raw === undefined) {
    // no limit of its own: nothing of its own to stop at either
    await env.DB.batch([env.DB.prepare("DELETE FROM limits WHERE agent_id = ?").bind(id), clearToday,
      env.DB.prepare("DELETE FROM meta WHERE k = ?").bind(LIMIT_STOP + id)]);
    return json({ ok: true, limit: null });
  }
  const value = Math.round(Number(raw) * 100) / 100;
  if (!Number.isFinite(value) || value <= 0 || value > MAX_LIMIT_USD) {
    return json({ error: `Send a dollar amount from $0.01 to $${MAX_LIMIT_USD.toLocaleString("en-US")}.` }, 400);
  }
  // a new limit starts fresh today: passing it again sends a new alert
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO limits (agent_id, daily_usd, updated) VALUES (?, ?, ?) ON CONFLICT(agent_id) DO UPDATE SET daily_usd = excluded.daily_usd, updated = excluded.updated"
    ).bind(id, value, now),
    clearToday,
    ...(hasStop ? [setStop()] : []),
  ]);
  return json({ ok: true, limit: value, ...(hasStop ? { stop: body.stop } : {}) });
}

// After an OTLP export: the desks behind these sessions that are now at or over today's limit.
// Each one is reported once a day. Returns what it reported.
export async function checkLimits(env, sessionIds, now = Date.now(), origin = "") {
  const ids = sessionIds.filter((s) => s && s !== "unknown").slice(0, 100);
  const fallback = defaultLimit(env);
  if (!ids.length) return [];
  const day = dayKey(now);
  const marks = ids.map(() => "?").join(",");
  const rows = (await env.DB.prepare(
    `SELECT s.agent_id AS id, SUM(t.amount) AS spent, l.daily_usd AS lim, a.name AS name
     FROM token_usage t JOIN sessions s ON s.session_id = t.session_id
     LEFT JOIN limits l ON l.agent_id = s.agent_id
     LEFT JOIN agents a ON a.id = s.agent_id
     WHERE t.day = ? AND t.kind = 'cost'
       AND s.agent_id IN (SELECT agent_id FROM sessions WHERE session_id IN (${marks}))
     GROUP BY s.agent_id, l.daily_usd, a.name`
  ).bind(day, ...ids).all()).results;
  const passed = [];
  for (const r of rows) {
    const limit = r.lim ?? fallback;
    if (!limit || r.spent < limit) continue;
    const spent = Math.round(r.spent * 100) / 100;
    const name = r.name || r.id;
    const res = await env.DB.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES (?, ?)")
      .bind(limitKey(r.id, day), JSON.stringify({ spent, limit, ts: now, name })).run();
    if (!res.meta?.changes) continue; // already reported today
    // with "Stop it at the limit" on, the bot ends its own run at its next look (within a minute or two)
    const stops = await limitStopOn(env, r.id);
    const then = stops ? "Stop it at the limit is on: its run ends within a minute or two, and it won't start again today."
      : "It keeps running: stop it from its session if you want.";
    passed.push({ id: r.id, name, spent, limit, ...(stops ? { stop: true } : {}) });
    await addLog(env.DB, [{ a: r.id, k: "note", t: `Passed today's ${usd(limit)} limit: ${usd(spent)} at API prices. ${stops ? "It stops at the limit." : "It keeps running."}` }], now);
    await pushMessage(env, {
      title: clean(`${name} passed its daily limit`, 80),
      body: clean(`${usd(spent)} today at API prices (limit ${usd(limit)}). ${then}`, 180),
      url: `/?agent=${encodeURIComponent(r.id)}`,
      tag: `limit-${r.id}`,
    }, origin).catch((err) => console.error("limit push", err));
    // in Discord too (Dec 24 2026), without the buzz in quiet hours: the phone's push isn't held either
    const hush = isQuiet(await quietSettings(env), now, env.HQ_TZ || "America/New_York");
    await watchToDiscord(env, "\u{1F4B8}", `${name} passed its daily limit`,
      `${usd(spent)} today at API prices (limit ${usd(limit)}). ${then}`,
      `/?agent=${encodeURIComponent(r.id)}`, "Open", hush).catch(() => false);
  }
  return passed;
}

// ---------- the 14-day bot review ----------
// Active: on 5+ of the last 14 days. Light use: 1-4 days, or checked in without a status change.
// Quiet: no check-in at all for 14 days. New: first seen in the last 7 days (after tracking began).

const REVIEW_DAYS = 14;
const REVIEW_ORDER = { quiet: 0, light: 1, new: 2, active: 3 };

export async function botReview(env, now = Date.now()) {
  const keys = lastDays(REVIEW_DAYS, now);
  const week = lastDays(7, now).at(-1);
  const marks = keys.map(() => "?").join(",");
  const since = now - REVIEW_DAYS * 86_400_000;
  const [agentRows, actRows, firstRows, repRows, metaRow] = await env.DB.batch([
    env.DB.prepare("SELECT id, name, grp, system, updated_at, detail FROM agents ORDER BY grp, name"),
    env.DB.prepare(`SELECT agent_id, COUNT(*) AS days, SUM(runs) AS runs FROM activity WHERE day IN (${marks}) AND changes > 0 GROUP BY agent_id`).bind(...keys),
    env.DB.prepare("SELECT agent_id, MIN(day) AS first FROM activity GROUP BY agent_id"),
    env.DB.prepare("SELECT agent_id, COUNT(*) AS n, MAX(ts) AS last FROM reports WHERE ts >= ? GROUP BY agent_id").bind(since),
    env.DB.prepare("SELECT v FROM meta WHERE k = 'activity_since'"),
  ]);
  const act = new Map(actRows.results.map((r) => [r.agent_id, r]));
  const first = new Map(firstRows.results.map((r) => [r.agent_id, r.first]));
  const reps = new Map(repRows.results.map((r) => [r.agent_id, r]));
  const today = keys[0];
  const trackingSince = metaRow.results[0]?.v || today;
  const bots = agentRows.results.filter((a) => parseDetail(a.detail).kind !== "subagent").map((a) => {
    const d = parseDetail(a.detail);
    const firstSeen = first.get(a.id) || trackingSince;
    const activeDays = act.get(a.id)?.days ?? 0;
    const label = firstSeen >= week && firstSeen > trackingSince ? "new"
      : activeDays >= 5 ? "active" : activeDays >= 1 || a.updated_at >= since ? "light" : "quiet";
    return {
      id: a.id, name: a.name, group: a.grp, system: a.system, label, activeDays,
      runs: act.get(a.id)?.runs ?? 0, reports: reps.get(a.id)?.n ?? 0,
      lastReport: d.lastReport?.t || reps.get(a.id)?.last || 0, lastSeen: a.updated_at, firstSeen,
    };
  }).sort((x, y) => REVIEW_ORDER[x.label] - REVIEW_ORDER[y.label] || x.group.localeCompare(y.group) || x.name.localeCompare(y.name));
  const counts = { active: 0, light: 0, quiet: 0, new: 0 };
  for (const b of bots) counts[b.label]++;
  return { days: REVIEW_DAYS, today, trackingSince, counts, bots };
}

// GET /api/done?since=<ms>: what the bots finished since then (at most DONE_DAYS back), newest first,
// with the reports they posted. Viewer only.
async function doneRoute(request, env, url) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to see the office." }, 401);
  const now = Date.now();
  const asked = Number(url.searchParams.get("since"));
  const since = Math.max(Number.isFinite(asked) && asked > 0 ? asked : now - 86400_000, now - DONE_DAYS * 86400_000);
  const [runs, reports] = await env.DB.batch([
    env.DB.prepare("SELECT id, agent_id, name, grp, system, status, message, note, ts FROM done WHERE ts >= ? ORDER BY id DESC LIMIT 2000").bind(since),
    env.DB.prepare(
      `SELECT r.id, r.agent_id, r.ts, r.title, a.name, a.grp FROM reports r LEFT JOIN agents a ON a.id = r.agent_id
       WHERE r.ts >= ? ORDER BY r.id DESC LIMIT 200`
    ).bind(since),
  ]);
  return json({
    since,
    keepDays: DONE_DAYS,
    runs: runs.results.map((x) => ({ id: x.id, agentId: x.agent_id, name: x.name, group: x.grp, system: x.system,
      status: x.status, message: x.message, note: x.note, ts: x.ts })),
    reports: reports.results.map((x) => ({ id: x.id, agentId: x.agent_id, name: x.name || x.agent_id, group: x.grp || "",
      title: x.title, ts: x.ts })),
  });
}

async function reviewRoute(request, env) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to see the office." }, 401);
  return json(await botReview(env));
}

// ---------- morning summary ----------
// What needs you, missed runs, what ran since yesterday evening, and new reports.
// GET /api/summary builds it now; the cron sends it to your phone at SUMMARY_HOUR (your time zone, HQ_TZ).

function localParts(ts, tz) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(ts);
  return Object.fromEntries(parts.map((p) => [p.type, p.value]));
}
const localTime = (ts, tz, opts) => new Intl.DateTimeFormat("en-US", { timeZone: tz, ...opts }).format(ts);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export async function buildSummary(env, now = Date.now()) {
  const tz = env.HQ_TZ || "America/New_York";
  const since = now - num(env.SUMMARY_LOOKBACK_HOURS, 16) * 3600_000;
  const [agentRows, eventRows, reportRows] = await env.DB.batch([
    env.DB.prepare("SELECT id, name, grp, system, status, message, updated_at, detail FROM agents ORDER BY grp, name"),
    env.DB.prepare("SELECT agent_id, status, message, ts FROM events WHERE ts >= ? ORDER BY id DESC LIMIT 500").bind(since),
    env.DB.prepare("SELECT id, agent_id, ts, title FROM reports WHERE ts >= ? ORDER BY id DESC LIMIT 100").bind(since),
  ]);
  const agents = agentRows.results
    .map((a) => ({ ...a, detail: parseDetail(a.detail), state: liveState(a, now, env) }))
    .filter((a) => a.detail.kind !== "subagent");
  const byId = new Map(agents.map((a) => [a.id, a]));
  const when = (ts) => localTime(ts, tz, { weekday: "short", hour: "numeric", minute: "2-digit" });
  const msg = (t) => (t ? `: ${clean(t, 160)}` : "");

  const needy = agents.filter((a) => a.state === "needs_approval" || a.state === "error");
  const needs = needy.map((a) => `- **${a.name}** ${a.state === "error" ? "stopped with an error" : "is waiting on you"}${msg(a.message)}`);

  // same rule as the page: the next run came and went (30 min grace) with no check-in
  // several bots missing a run at once is one event (the PC was off, usually): one line, not one a bot (Dec 24 2026)
  // your PC is off because you turned it off (offByYou): those bots are paused, which is not a missed run
  const lateBots = agents.filter((a) => missedRun(a, a.detail, now, env));
  const you = await pcOffByYou(env, now);
  const pausedBots = you ? lateBots : [];
  const missedBots = you ? [] : lateBots;
  const paused = !you ? [] : [pausedBots.length
    ? `- **${plural(pausedBots.length, "bot")} paused** since ${when(you.at)}: ${youDidPc(you)}. ${nameList(pausedBots.map((a) => a.name), 8)} ${pausedBots.length === 1 ? "catches" : "catch"} up when you sign in again.`
    : `- **Your PC is off** since ${when(you.at)}: ${youDid(you)}. Its bots run again when you sign in.`];
  const missed = missedBots.length > 2
    ? [`- **${missedBots.length} bots missed a run** since ${when(Math.min(...missedBots.map((a) => Number(a.detail.nextRun))))}: ${missedBots.map((a) => a.name).join(", ")}. They catch up the next time you log on.`]
    : missedBots.map((a) => `- **${a.name}** missed its ${when(Number(a.detail.nextRun))} run. It catches up the next time you log on.`);
  // same rule as the page: still running, nothing produced for its "days"
  const empty = agents.map((a) => ({ a, n: noOutput(a, a.detail, now) })).filter((m) => m.n)
    .map((m) => `- **${m.a.name}** has made no ${m.n.what} in ${m.n.days} days (last ${when(m.n.from)}). It keeps running, so something upstream is probably blocking it.`);

  const ran = new Map(); // agent -> { finished, errors, approvals }
  for (const e of eventRows.results) {
    const a = byId.get(e.agent_id);
    if (!a) continue;
    const r = ran.get(a.id) ?? { a, finished: 0, errors: 0, approvals: 0 };
    if (e.status === "answered") r.finished++;
    else if (e.status === "error") r.errors++;
    else if (e.status === "needs_approval") r.approvals++;
    ran.set(a.id, r);
  }
  const overnight = [...ran.values()].filter((r) => r.finished || r.errors || r.approvals).map((r) => {
    const bits = [];
    if (r.finished) bits.push(`finished ${r.finished === 1 ? "once" : `${r.finished} times`}`);
    if (r.errors) bits.push(plural(r.errors, "error"));
    if (r.approvals) bits.push(plural(r.approvals, "approval request"));
    return `- **${r.a.name}**: ${bits.join(", ")}. Latest${msg(r.a.message) || ": no message"}`;
  });

  zone = tz;
  const [today, yesterday] = lastDays(2, now);
  const overRows = (await env.DB.prepare("SELECT k, v FROM meta WHERE k LIKE 'limit:%' AND substr(k, -10) IN (?, ?) ORDER BY k")
    .bind(today, yesterday).all()).results;
  const overLimit = overRows.map((r) => {
    const v = parseDetail(r.v);
    const name = byId.get(r.k.slice(6, -11))?.name || clean(v.name, 64) || r.k.slice(6, -11);
    const when = v.ts ? localTime(v.ts, tz, { weekday: "short" }) : r.k.slice(-10);
    return `- **${name}** passed its ${usd(v.limit || 0)} daily limit ${when} (${usd(v.spent || 0)} at API prices).`;
  });

  const allReports = reportRows.results.filter((r) => byId.has(r.agent_id)).map((r) => ({
    id: r.id, agentId: r.agent_id, name: byId.get(r.agent_id).name, title: r.title, ts: r.ts,
  }));
  const reports = allReports.slice(0, 20); // the page lists these, each with its link

  const day = localTime(now, tz, { weekday: "long", month: "long", day: "numeric" });
  const sinceText = localTime(since, tz, { weekday: "short", hour: "numeric", minute: "2-digit" });
  const sections = [];
  if (needs.length) sections.push({ heading: "Needs you", lines: needs });
  if (missed.length) sections.push({ heading: "Missed runs", lines: missed });
  if (paused.length) sections.push({ heading: "Paused", lines: paused });
  if (empty.length) sections.push({ heading: "Running but producing nothing", lines: empty });
  if (overLimit.length) sections.push({ heading: "Spending limits", lines: overLimit });
  sections.push({ heading: `Since ${sinceText}`, lines: overnight.length ? overnight : ["- No bot finished a run."] });
  if (reports.length) {
    // one line a bot (Dec 24 2026: a scanner files ten a night): its newest report, and how many there were
    const per = new Map();
    for (const r of allReports) per.set(r.agentId, [...(per.get(r.agentId) || []), r]); // newest first
    sections.push({ heading: "New reports", lines: [...per.values()].map((rs) =>
      `- **${rs[0].name}**: ${rs.length > 1 ? `${rs.length} reports. Latest: ` : ""}${clean(rs[0].title, 120)} (${when(rs[0].ts)})`) });
  }
  // once a week (REVIEW_DAY, Friday by default): the 14-day bot review
  if (localTime(now, tz, { weekday: "long" }) === (env.REVIEW_DAY || "Friday")) {
    zone = tz;
    // the week from the Done page, room by room
    const week = (await env.DB.prepare("SELECT grp, status, COUNT(*) AS n FROM done WHERE ts >= ? GROUP BY grp, status")
      .bind(now - 7 * 86400_000).all()).results;
    if (week.length) {
      const rooms = new Map();
      for (const w of week) {
        const x = rooms.get(w.grp) ?? { answered: 0, needs_approval: 0, error: 0 };
        x[w.status] = (x[w.status] || 0) + w.n;
        rooms.set(w.grp, x);
      }
      const all = { answered: 0, needs_approval: 0, error: 0 };
      for (const x of rooms.values()) for (const k of Object.keys(all)) all[k] += x[k] || 0;
      const bits = (x) => [x.answered && plural(x.answered, "run finished", "runs finished"),
        x.needs_approval && `${x.needs_approval} ready for you`, x.error && plural(x.error, "error")].filter(Boolean).join(", ");
      sections.push({ heading: "This week", lines: [
        `- ${bits(all)} in the last 7 days. The Done page lists each one.`,
        ...[...rooms].sort((a, b) => a[0].localeCompare(b[0])).map(([g, x]) => `- **${g || "Other"}**: ${bits(x)}`),
      ] });
    }
    const rv = await botReview(env, now);
    const c = rv.counts;
    sections.push({ heading: "Weekly bot review", lines: [
      `- Last 14 days: ${c.active} active, ${c.light} light use, ${c.quiet} quiet, ${c.new} new.`,
      ...rv.bots.filter((b) => b.label === "quiet").map((b) => `- **${b.name}** hasn't done anything for two weeks. Still needed? Its card has Remove from office.`),
    ] });
  }
  const healthy = agents.length - needs.length;
  const headline = needs.length || missed.length || empty.length || pausedBots.length
    ? [needs.length ? `${needs.length} need${needs.length === 1 ? "s" : ""} you` : "", missed.length ? plural(missedBots.length, "missed run") : "",
      pausedBots.length ? `${plural(pausedBots.length, "bot")} paused` : "",
      empty.length ? `${empty.length} producing nothing` : ""].filter(Boolean).join(", ")
    : `All quiet: ${plural(healthy, "bot")} healthy`;
  const counts = { needs: needs.length, missed: missedBots.length, empty: empty.length, ran: overnight.length, reports: reports.length, agents: agents.length, overLimit: overLimit.length,
    ...(you ? { paused: pausedBots.length } : {}) };
  // names for the phone: who's waiting, who broke, who missed a run
  const names = {
    waiting: needy.filter((a) => a.state === "needs_approval").map((a) => a.name),
    errors: needy.filter((a) => a.state === "error").map((a) => a.name),
    missed: missedBots.map((a) => a.name),
    empty: empty.map((l) => (l.match(/\*\*(.+?)\*\*/) || [])[1]).filter(Boolean),
    ...(you ? { paused: pausedBots.map((a) => a.name) } : {}),
  };
  const markdown = [`# Morning summary, ${day}`, "", `${headline}.`, ""]
    .concat(...sections.map((x) => [`## ${x.heading}`, ...x.lines, ""])).join("\n");
  return { title: `Morning summary, ${day}`, headline, day, since, now, counts, names, sections, reports, markdown };
}

async function summaryRoute(request, env) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to read the summary." }, 401);
  return json(await buildSummary(env));
}

// "Ann, Bob and Cal", "Ann and 3 more"
const nameList = (xs, max = 3) => {
  if (xs.length <= max) return xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : xs[0] || "";
  return `${xs.slice(0, max).join(", ")} and ${xs.length - max} more`;
};

// The morning summary on the phone: who needs you by name first, then what happened overnight.
export function summaryPush(sum) {
  const n = sum.names || { waiting: [], errors: [], missed: [] };
  const todo = n.waiting.length + n.errors.length + n.missed.length;
  const lines = [];
  if (n.waiting.length) lines.push(`Waiting on you: ${nameList(n.waiting)}.`);
  if (n.errors.length) lines.push(`Stopped with an error: ${nameList(n.errors)}.`);
  if (n.missed.length) lines.push(`Missed a run: ${nameList(n.missed)}.`);
  // your PC is off because you turned it off: said, but it isn't one of the things that need you
  if (n.paused) lines.push(n.paused.length ? `Your PC is off, as you left it: ${plural(n.paused.length, "bot")} paused.` : "Your PC is off, as you left it.");
  const overnight = [sum.counts.ran ? `${plural(sum.counts.ran, "bot")} ran` : "", sum.counts.reports ? plural(sum.counts.reports, "new report") : ""]
    .filter(Boolean).join(", ");
  lines.push(overnight ? `Overnight: ${overnight}.` : todo ? "" : "Nothing ran overnight.");
  return {
    title: todo ? `Morning summary: ${plural(todo, "thing")} need${todo === 1 ? "s" : ""} you` : "Morning summary: all quiet",
    body: clip(lines.filter(Boolean).join(" "), 180),
    url: "/?summary=1",
  };
}

async function summarySend(request, env, url) {
  const denied = await personOnly(request, env, url);
  if (denied) return denied;
  if (!env.VAPID_PUBLIC || !env.VAPID_PRIVATE) return json({ error: "Phone alerts aren't set up yet: run scripts/new-push-keys.ps1." }, 503);
  const sent = await pushMessage(env, { ...summaryPush(await buildSummary(env)), tag: "summary" }, url.origin);
  return json({ ok: true, sent });
}

// Called every 15 minutes by the cron; sends once a day, at half past SUMMARY_HOUR in HQ_TZ.
export async function morningSummary(env, now = Date.now()) {
  if (String(env.SUMMARY_HOUR ?? "8").toLowerCase() === "off" || !env.DB) return "off";
  const tz = env.HQ_TZ || "America/New_York";
  zone = tz;
  const p = localParts(now, tz);
  if (Number(p.hour) !== num(env.SUMMARY_HOUR, 8) || Number(p.minute) < 30) return "not now";
  await ensureSchema(env.DB);
  const tag = `summary-${p.year}-${p.month}-${p.day}`;
  if (await env.DB.prepare("SELECT 1 FROM push_msgs WHERE tag = ? LIMIT 1").bind(tag).first()) return "already sent";
  const sum = await buildSummary(env, now);
  const sent = await pushMessage(env, { ...summaryPush(sum), tag }, env.HQ_URL || "https://agent-hq.example");
  return `sent to ${sent}`;
}

let vapidKey = null;
async function vapidHeaders(env, endpoint, origin) {
  const pub = String(env.VAPID_PUBLIC);
  if (!vapidKey || vapidKey.pub !== pub) {
    const raw = b64urlDecode(pub);
    const jwk = { kty: "EC", crv: "P-256", x: b64urlEncode(raw.slice(1, 33)), y: b64urlEncode(raw.slice(33, 65)), d: String(env.VAPID_PRIVATE), ext: true };
    vapidKey = { pub, key: await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]) };
  }
  const text = (o) => b64urlEncode(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = `${text({ typ: "JWT", alg: "ES256" })}.${text({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: env.VAPID_SUBJECT || origin,
  })}`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, vapidKey.key, new TextEncoder().encode(unsigned)));
  return { Authorization: `vapid t=${unsigned}.${b64urlEncode(sig)}, k=${pub}`, TTL: "86400", Urgency: "high" };
}

// RFC 8291 (Message Encryption for Web Push), one aes128gcm record. salt and senderKeys are for tests only.
export async function encryptPush(sub, payload, { salt, senderKeys } = {}) {
  const uaPublic = b64urlDecode(sub.p256dh);
  const authSecret = b64urlDecode(sub.auth);
  salt ??= crypto.getRandomValues(new Uint8Array(16));
  const sender = senderKeys ?? (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]));
  const senderPublic = new Uint8Array(await crypto.subtle.exportKey("raw", sender.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, sender.privateKey, 256));
  const text = (t) => new TextEncoder().encode(t);
  const ikm = await hkdf(authSecret, shared, joinBytes(text("WebPush: info\0"), uaPublic, senderPublic), 32);
  const cek = await hkdf(salt, ikm, text("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, text("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, joinBytes(payload, new Uint8Array([2]))));
  const header = new Uint8Array(21 + senderPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096); // record size
  header[20] = senderPublic.length;
  header.set(senderPublic, 21);
  return joinBytes(header, sealed);
}

async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

function joinBytes(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) out.set(p, at), (at += p.length);
  return out;
}

export function b64urlEncode(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function b64urlDecode(text) {
  const s = String(text).replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(s + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
}

// ---------- alerts ----------

function alertStates(env) {
  const list = env.ALERT_ON ?? "needs_approval,error";
  return new Set(String(list).split(",").map((x) => x.trim()).filter(Boolean));
}

// A status alert to Discord (src/discord.js): with a link to the desk, and buttons when it comes from the bot. In quiet
// hours it waits: alertPush keeps the list, and quietCatchup posts one message when they end.
export async function sendAlert(env, rec, origin, now = Date.now()) {
  if (!discordOn(env)) return false;
  if (env.DB) {
    await ensureSchema(env.DB);
    if (isQuiet(await quietSettings(env), now, env.HQ_TZ || "America/New_York")) return false;
  }
  const acts = [...(rec.ask?.items || []), ...(rec.list?.items || [])].some((it) => it?.a); // picks, applications
  const msg = alertPost(rec, `${env.HQ_URL || origin}${deskPath(rec)}`, { canSeen: !acts, ping: me(env) });
  const track = !!rec.id && !!env.DB;
  if (track) await settleAlert(env, rec.id, now, true).catch(() => "none"); // this desk's last alert gives way to this one
  const res = await discordSend(env, msg, { room: rec.grp, as: rec.name });
  if (track && res.ok && res.id) {
    await keepAlert(env, rec.id, { m: res.id, c: res.channel, h: res.hook || "", s: rec.status, x: msg.content, b: msg.components, t: now }).catch(() => {});
  }
  return res.ok;
}

// ---------- an alert that's been dealt with says so in Discord (Dec 24 2026) ----------
// The HQ keeps where each desk's latest alert is (meta, discord_alert:<desk>: {m: the message, c: its channel, h: the
// webhook that posted it, s: the status it told you of, x: its text, b: its buttons, t: when}). Once the desk is no
// longer in that state (you approved its last pick, marked it seen or snoozed it in the HQ, the bot moved on, it went
// idle after STICKY_HOURS, the desk left), the message gets a line saying so and keeps only its link buttons, as a
// button pressed in Discord does. Looked at when you act in the HQ, when a new alert goes out, and by the cron for
// the rest. Only for alerts from the bot or its webhooks: a plain webhook can't say which message it made.
const ALERT_KEPT_MS = 3 * 86400_000; // how long the cron keeps trying a message Discord won't let it change
const alertKey = (id) => `discord_alert:${id}`;
async function alertAt(env, id) {
  try {
    return JSON.parse((await env.DB.prepare("SELECT v FROM meta WHERE k = ?").bind(alertKey(id)).first())?.v || "null");
  } catch {
    return null;
  }
}
const keepAlert = (env, id, at) => env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").bind(alertKey(id), JSON.stringify(at)).run();
const forgetAlert = (env, id) => env.DB.prepare("DELETE FROM meta WHERE k = ?").bind(alertKey(id)).run();

// What the alert's message says now, or "" while the desk is still as the alert said.
function settledNote(a, at, now, env) {
  if (!a) return "That desk isn't in the office any more";
  if (liveState(a, now, env) === at.s) return "";
  const until = Number(parseDetail(a.detail).snooze?.until);
  if (at.s === "needs_approval" && until > now) {
    return `Snoozed: it comes back at ${localTime(until, env.HQ_TZ || "America/New_York", { hour: "numeric", minute: "2-digit" })}`;
  }
  return at.s === "needs_approval" ? "It isn't waiting on you any more" : at.s === "error" ? "It isn't stopped any more" : "It has moved on";
}

// "none" (no alert kept for this desk), "same" (the desk is still as it said), "changed", "gone" (the message can't
// be changed any more) or "later" (Discord didn't take it: the cron asks again). replaced: a new alert for this desk
// is about to go out, so this one steps back whatever the desk's state.
export async function settleAlert(env, id, now = Date.now(), replaced = false) {
  if (!env.DB || !botReady(env)) return "none";
  const at = await alertAt(env, id);
  if (!at) return "none";
  const a = await env.DB.prepare("SELECT status, updated_at, detail FROM agents WHERE id = ?").bind(id).first();
  const note = settledNote(a, at, now, env) || (replaced ? "A newer alert follows" : "");
  if (!note) return "same";
  const res = await editPost(env, await discordMap(env), at, doneUpdate({ content: at.x, components: at.b }, note).data);
  if (res === "later" && !replaced && now - Number(at.t) < ALERT_KEPT_MS) return "later";
  await forgetAlert(env, id);
  return res === "ok" ? "changed" : "gone";
}

// Called by the cron: the alerts nothing above got to (the bot itself moved on, the desk went idle or left).
export async function alertSweep(env, now = Date.now()) {
  if (!env.DB || !botReady(env)) return "off";
  await ensureSchema(env.DB);
  const rows = (await env.DB.prepare("SELECT k FROM meta WHERE k LIKE 'discord_alert:%' LIMIT 50").all()).results;
  let changed = 0;
  for (const r of rows) if ((await settleAlert(env, r.k.slice(alertKey("").length), now)) === "changed") changed++;
  return `${changed} of ${rows.length} changed`;
}

// ---------- Discord rooms ----------
const me = (env) => (/^\d{15,22}$/.test(String(env.DISCORD_USER_ID || "")) ? String(env.DISCORD_USER_ID) : ""); // who gets pinged
// Where things go in Discord (src/discord.js has the how): each room's channel, as the bot that wrote it.
async function discordMap(env) {
  if (!env.DB || !botReady(env)) return {};
  try {
    const m = JSON.parse((await env.DB.prepare("SELECT v FROM meta WHERE k = 'discord_map'").first())?.v || "{}");
    return m && typeof m === "object" ? m : {};
  } catch {
    return {};
  }
}
const saveDiscordMap = (env, m) => env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('discord_map', ?)").bind(JSON.stringify(m)).run();

export async function discordPost(env, msg, where = {}) {
  return (await discordSend(env, msg, where)).ok;
}
// The same, with where it landed: {ok, id: the message, channel, hook: the webhook that posted it}. For a message that's
// changed later (an alert) or gets a thread (a long report).
async function discordSend(env, msg, where = {}) {
  if (!discordOn(env)) return { ok: false };
  const m = await discordMap(env);
  const res = await postAs(env, m, msg, where);
  if (res.stale && m.t) await saveDiscordMap(env, { ...m, t: 0, hooks: {} }).catch(() => {}); // the cron looks again
  return res;
}

// GoodPicks's desks list picks before you've reviewed them, so only these of its reports go to Discord (a pick you
// approve goes there from Approve). Chief's question runs aren't news: its answers go where they were asked.
export const GOODPICKS_TO_DISCORD = new Set(["goodpicks-model", "team-models", "odds-budget"]);
export const reportToDiscord = (id, room) => id !== "chief-asks" && (String(room) !== "GoodPicks" || GOODPICKS_TO_DISCORD.has(id));

// once a day (half past SUMMARY_HOUR): these desks' own line in their room, as a result (Money's P&L)
export const DAILY_TO_DISCORD = ["money"];

// Every 15 minutes: a channel and a webhook for each room, the slash commands, and the daily lines.
export async function discordCron(env, now = Date.now()) {
  if (!env.DB || !botReady(env)) return "off";
  await ensureSchema(env.DB);
  const rooms = (await env.DB.prepare(
    "SELECT grp, MIN(id) AS id FROM agents WHERE json_extract(detail, '$.kind') IS NOT 'subagent' GROUP BY grp ORDER BY grp"
  ).all()).results.map((r) => r.grp);
  let m = await discordMap(env);
  const before = JSON.stringify(m);
  m = await provision(env, rooms, m, now);
  m = await registerCommands(env, m);
  if (JSON.stringify(m) !== before) await saveDiscordMap(env, m);
  // the daily lines
  const tz = env.HQ_TZ || "America/New_York";
  const p = localParts(now, tz);
  const day = `${p.year}-${p.month}-${p.day}`;
  if (Number(p.hour) % 24 === num(env.SUMMARY_HOUR, 8) && Number(p.minute) >= 30) {
    const done = (await env.DB.prepare("SELECT v FROM meta WHERE k = 'discord_daily'").first())?.v;
    if (done !== day) {
      await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('discord_daily', ?)").bind(day).run();
      const base = env.HQ_URL || "https://agent-hq.example";
      // the morning digest (the HQ's morning summary) in the main channel; it buzzes only when something waits on you
      const sum = await buildSummary(env, now).catch(() => null);
      if (sum) {
        await discordPost(env, digestPost(sum.title, briefText(sum.markdown), `${base}/?summary=1`, sum.counts?.needs ? me(env) : ""),
          { as: "Morning summary" });
      }
      for (const id of DAILY_TO_DISCORD) {
        const a = await env.DB.prepare("SELECT id, name, grp, message FROM agents WHERE id = ?").bind(id).first();
        if (!a?.message) continue;
        await discordPost(env, { content: `\u{1F4C8} **${plain(a.name, 60)}** today\n${plain(a.message, 300)}`, url: `${base}/?agent=${id}`, silent: true,
          components: [{ type: 1, components: [{ type: 2, style: 5, label: "Open", url: `${base}/?agent=${id}` }] }] }, { room: a.grp, as: a.name });
      }
    }
  }
  return `${Object.keys(m.channels || {}).length} room channels, ${Object.keys(m.hooks || {}).length} webhooks`;
}

// ---------- a video set to go public (My Channel's schedule command) ----------
// A check-in's "publish": {video, at, title} says YouTube will make that video public at `at`. From then, every 15
// minutes, the cron asks YouTube's oEmbed (it answers only for a video anyone can watch) and pings you in Discord when
// it's live, in the bot's room as the bot. Still not public 3 hours later: one ping to check YouTube Studio. After two
// days it stops watching. Nothing here changes anything on YouTube.
const PUBLISH_LATE_MS = 3 * 3600_000;
const PUBLISH_GIVE_UP_MS = 2 * 86400_000;
const studioLink = (video) => ({ type: 2, style: 5, label: "YouTube Studio", url: `https://studio.youtube.com/video/${video}/edit` });

export function cleanPublish(p, now = Date.now()) {
  if (!p || typeof p !== "object") return null;
  const video = String(p.video || "");
  const at = Number(p.at);
  if (!/^[A-Za-z0-9_-]{11}$/.test(video) || !Number.isFinite(at) || at < now - 86400_000 || at > now + 60 * 86400_000) return null;
  return { video, at: Math.round(at), title: clean(p.title, 120) || "A video" };
}

function publishScheduledPost(env, rec, pub) {
  const when = localTime(pub.at, env.HQ_TZ || "America/New_York",
    { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
  return discordPost(env, {
    content: `\u{1F4C5} **${plain(rec.name, 60)}** scheduled ${plain(pub.title, 150)}\nIt goes public ${when}. You'll get a ping here when it's live.`,
    silent: true, components: [{ type: 1, components: [studioLink(pub.video)] }],
  }, { room: rec.grp, as: rec.name });
}

export async function publishWatch(env, now = Date.now()) {
  if (!env.DB) return 0;
  await ensureSchema(env.DB);
  const rows = (await env.DB.prepare("SELECT k, v FROM meta WHERE k LIKE 'yt_publish:%'").all()).results;
  const drop = (k) => env.DB.prepare("DELETE FROM meta WHERE k = ?").bind(k).run();
  let live = 0;
  for (const r of rows) {
    let w = null;
    try { w = JSON.parse(r.v); } catch { /* a bad row goes */ }
    if (!w?.video || !Number.isFinite(w.at)) { await drop(r.k); continue; }
    if (now < w.at) continue;
    const watch = `https://www.youtube.com/watch?v=${w.video}`;
    const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watch)}`).catch(() => null);
    const ping = isQuiet(await quietSettings(env), now, env.HQ_TZ || "America/New_York") ? "" : me(env);
    const say = (content, button) => discordPost(env, {
      content: `${ping ? `<@${ping}> ` : ""}${content}`, ...(ping ? { ping } : { silent: true }),
      components: [{ type: 1, components: [button] }],
    }, { room: w.grp, as: w.name });
    if (res?.ok) {
      live++;
      await drop(r.k);
      await upsert(env.DB, { id: w.id, name: w.name, grp: w.grp, system: "Python", status: "answered",
        message: `Live on YouTube: ${w.title}`.slice(0, 140), info: {} }, now, false);
      await say(`\u{1F3AC} **${plain(w.name, 60)}**: ${plain(w.title, 150)} is live on YouTube\nhttps://youtu.be/${w.video}`,
        { type: 2, style: 5, label: "Watch on YouTube", url: `https://youtu.be/${w.video}` });
    } else if (now > w.at + PUBLISH_GIVE_UP_MS) {
      await drop(r.k);
    } else if (now > w.at + PUBLISH_LATE_MS && !w.late) {
      await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").bind(r.k, JSON.stringify({ ...w, late: true })).run();
      await say(`\u26A0\uFE0F **${plain(w.name, 60)}**: ${plain(w.title, 150)} was set to go public ${Math.round((now - w.at) / 3600_000)} hours ago, `
        + "but YouTube still doesn't show it to everyone. Check it in YouTube Studio.", studioLink(w.video));
    }
  }
  return live;
}

// ---------- Discord: what you can do from there ----------
// POST /api/checkin?type=discord: Discord's Interactions endpoint. Every request must carry Discord's signature for
// this application (DISCORD_PUBLIC_KEY) and come from DISCORD_USER_ID. What it can do: /status, /ask (Chief answers
// only: it doesn't run, restart or hand off anything for a Discord question), and an alert's Mark seen, Snooze 1 hr
// and Why did it fail?. Everything that approves, submits, runs or opens a shell stays behind the HQ login.
export const DISCORD_DEVICE = "Discord";
export const DISCORD_NOTE = "(Asked from Discord, so answer only: don't run, restart, stop or hand off anything. "
  + "If something should be done, say exactly what and I'll do it from the HQ.) ";

async function discordRoute(request, env, url, ctx) {
  if (!talkOn(env) || !env.DB) return json({ error: "Discord isn't set up here." }, 404);
  const raw = await request.text();
  if (raw.length > 50_000) return json({ error: "Too big." }, 413);
  const ok = await verifyDiscord(env.DISCORD_PUBLIC_KEY, request.headers.get("X-Signature-Ed25519"), request.headers.get("X-Signature-Timestamp"), raw);
  if (!ok) return new Response("Bad signature.", { status: 401 });
  let i;
  try { i = JSON.parse(raw); } catch { return json({ error: "Body must be JSON." }, 400); }
  if (i?.type === 1) return json({ type: 1 }); // Discord checking the endpoint
  if (userOf(i) !== String(env.DISCORD_USER_ID)) {
    return json(i?.type === 4 ? { type: 8, data: { choices: [] } } : reply("This bot only answers its owner."));
  }
  await ensureSchema(env.DB);
  const now = Date.now();
  const base = env.HQ_URL || url.origin;
  const where = /^\d{15,22}$/.test(String(i.channel_id || "")) ? String(i.channel_id) : "";
  // where the answer goes, and under whose name: {c: channel, as: the bot asked (else Chief), room, q: as you typed it}
  const remember = (askId, extra = {}) => env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)")
    .bind(`discord_ask:${askId}`, JSON.stringify({ c: where, ...extra })).run();
  // the answer goes in a thread under the question (or the alert), so the channel stays readable: made in the background,
  // since Discord wants a reply within 3 seconds; without Create Public Threads the answer just goes in the channel
  const threadFor = (askId, messageId, name) => background(ctx, (async () => {
    if (!where) return;
    let mid = /^\d{15,22}$/.test(String(messageId || "")) ? String(messageId) : "";
    for (let tries = 0; !mid && i.token && tries < 3; tries++) {
      await new Promise((r) => setTimeout(r, 1500)); // the reply is posted once this request has answered
      mid = await originalId(i.application_id, i.token);
    }
    const t = await startThread(env, where, mid, name);
    if (!t) return;
    const k = `discord_ask:${askId}`;
    const cur = (await env.DB.prepare("SELECT v FROM meta WHERE k = ?").bind(k).first())?.v;
    if (!cur) return; // already answered
    let o = {};
    try { o = JSON.parse(cur); } catch { o = { c: where }; }
    await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").bind(k, JSON.stringify({ ...o, t })).run();
  })());
  if (i.type === 4 && i.data?.name === "run") return json({ type: 8, data: { choices: taskChoices(env, String(option(i, "task") ?? "")) } });
  if (i.type === 4) return json({ type: 8, data: { choices: await botChoices(env, String(option(i, "bot") ?? "")) } }); // the bot names, as you type
  if (i.type === 2) {
    const cmd = String(i.data?.name || "");
    if (cmd === "status") return json(reply(await statusText(env, now, base)));
    if (cmd === "bots") return json(reply(await botsText(env, now, base)));
    if (cmd === "spend") return json(reply(await spendText(env, Math.min(30, Math.max(1, Math.round(Number(option(i, "days")) || 1))), now, base)));
    if (cmd === "run") return json(card(runCard(env, String(option(i, "task") ?? ""), option(i, "action") === "restart" ? "restart" : "run")));
    if (cmd === "next") return json(card(nextCard(await nextItems(env), 0, base)));
    if (cmd === "report" || cmd === "log") {
      const a = await findDesk(env, String(option(i, "bot") ?? ""));
      if (!a) return json(reply("No bot by that name. Start typing and pick one from the list."));
      if (cmd === "report") return json(reply(await reportText(env, a, base)));
      return json(reply(await logText(env, a, Math.min(40, Math.max(1, Number(option(i, "lines")) || 15)), base)));
    }
    if (cmd === "ask") {
      const q = hideSecrets(String(option(i, "question") ?? "").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "")).trim().slice(0, ASK_MAX);
      if (!q) return json(reply("Type a question after /ask."));
      // asked to a bot: Chief answers as that bot, from its desk, report, log and files; asked in a room's channel
      // without one: about that room's bots
      const typed = String(option(i, "bot") ?? "").trim();
      const bot = typed ? await findDesk(env, typed) : null;
      if (typed && !bot) return json(reply("No bot by that name. Start typing and pick one from the list, or leave bot empty to ask Chief."));
      // typed in a thread (under an earlier answer, say): the answer comes there too, and the room is the thread's parent
      const inThread = [10, 11, 12].includes(Number(i.channel?.type)) && /^\d{15,22}$/.test(String(i.channel?.parent_id || ""));
      const home = inThread ? String(i.channel.parent_id) : where;
      const room = bot ? "" : await roomOfChannel(env, home);
      const about = bot ? askToBot(bot) : room ? await askInRoom(env, room) : "";
      // soon after Chief's last answer in this channel or thread: it goes with that question and answer (lastAnswer)
      const before = await lastAnswer(env, home, inThread ? where : "", now);
      const queued = await queueAsk(env, DISCORD_NOTE + about + followUp(before, before ? Math.max(1, now - before.at) : 0) + q, DISCORD_DEVICE, "", now);
      if (queued.error) return json(reply(queued.error));
      await remember(queued.row.id, { ...(bot ? { as: bot.name, room: bot.grp, desk: bot.id } : {}), q, c: home, ...(inThread ? { t: where } : {}) });
      if (!inThread) threadFor(queued.row.id, "", bot ? `${bot.name}: ${q}` : q);
      background(ctx, startChief(env)); // Discord wants an answer within 3 seconds; the PC can take one or two
      const who = bot ? plainLine(bot.name, 60) : "Chief";
      const away = await pcAway(env, now);
      return json(reply(`\u{1F4AC} Asked ${who}: ${plainLine(q, 300)}\n-# ${before ? "Sent with your last question and Chief's answer, so it knows what this follows. " : ""}`
        + `${away ? pcAwayNote(away, "The answer") : "The answer comes here, usually within a few minutes while your PC is on."}`, { only: false }));
    }
    return json(reply("I don't know that command."));
  }
  if (i.type === 3) {
    const acted = await discordAct(i, env, ctx, base); // a press on a /run or /next card
    if (acted) return acted;
    // Ask a follow-up, under one of Chief's answers: a box to type it in (what's typed comes back as type 5, below)
    if (FOLLOW_UP.test(String(i.data?.custom_id || ""))) {
      return json(modal(String(i.data.custom_id), "Ask a follow-up", "Your follow-up question", "It goes to Chief with the question and answer above"));
    }
    const m = /^(seen|snooze|morning|why):([a-z0-9][a-z0-9-]{0,63})$/.exec(String(i.data?.custom_id || ""));
    if (!m) return json(reply("That button doesn't do anything any more."));
    const [, act, id] = m;
    const a = await env.DB.prepare("SELECT id, name, grp, system, status, message, updated_at, detail FROM agents WHERE id = ?").bind(id).first();
    if (!a) return json(reply("That desk isn't in the office any more."));
    const detail = parseDetail(a.detail);
    // the alert the HQ keeps for this desk, when this button is on it: the press changes that message itself (doneUpdate),
    // so settleAlert has nothing left to do; after Why did it fail? it has a new text to start from
    const kept = await alertAt(env, id);
    const onIt = !!kept && kept.m === String(i.message?.id || "");
    const said = async (upd) => {
      if (onIt) await keepAlert(env, id, { ...kept, x: upd.data.content, b: upd.data.components }).catch(() => {});
      return json(upd);
    };
    if (act === "seen") {
      if ([...(detail.ask?.items || []), ...(detail.list?.items || [])].some((it) => it?.a)) return json(reply("It lists things to approve or mark: open it in the HQ."));
      if (onIt) await forgetAlert(env, id).catch(() => {});
      const res = await seenDesk(env, id, now, "You marked this seen from Discord");
      if (res.error && onIt) await keepAlert(env, id, kept).catch(() => {});
      return json(res.error ? reply(res.error) : doneUpdate(i.message, res.status === "idle" ? "Marked seen" : "It isn't waiting on you any more"));
    }
    if (act === "snooze" || act === "morning") { // an hour, or until the next morning summary
      if (onIt) await forgetAlert(env, id).catch(() => {});
      const res = await snoozeDesk(env, { ...a, detail }, act === "morning" ? "morning" : "hour", now, "You snoozed this from Discord.");
      if (res.error && onIt) await keepAlert(env, id, kept).catch(() => {});
      return json(res.error ? reply(res.error) : doneUpdate(i.message, `${act === "morning" ? "Snoozed to morning" : "Snoozed for an hour"}: it comes back at ${localTime(res.snooze.until, env.HQ_TZ || zone, { hour: "numeric", minute: "2-digit" })}`));
    }
    // why: the same question as the card's "Why did it fail?" (the HQ writes it); one open question a bot
    const mine = await env.DB.prepare("SELECT id FROM chief_asks WHERE agent_id = ? AND status IN ('waiting', 'working')").bind(id).first();
    if (mine) return said(doneUpdate(i.message, "Chief is already looking into it"));
    const queued = await queueAsk(env, whyQuestion(a, "error", now), DISCORD_DEVICE, id, now);
    if (queued.error) return json(reply(queued.error));
    await remember(queued.row.id);
    threadFor(queued.row.id, i.message?.id, `Why did ${a.name} fail?`);
    background(ctx, startChief(env));
    const away = await pcAway(env, now);
    return said(doneUpdate(i.message, away ? `Asked Chief why. ${pcAwayNote(away, "Its answer")}` : "Asked Chief why. Its answer comes here."));
  }
  if (i.type === 5) { // typed into a box: a follow-up to one of Chief's answers (more:<the question it follows>[:<the bot asked>])
    // Ask for a change, typed under a cover letter: to the Career agent on your PC, which changes that one letter
    const fix = /^fix:([a-f0-9]{16})$/.exec(String(i.data?.custom_id || ""));
    if (fix) {
      const note = changeText(typed(i));
      if (note.length < 3) return json(reply("Say what to change first."));
      background(ctx, (async () => {
        const answer = reviseAnswer(await pcTask(env, { action: "revise", key: fix[1], note }));
        await editOriginal(i.application_id, i.token, { content: answer.ok ? `\u2713 ${plainLine(answer.note, 300)}\n-# You asked: ${plainLine(note, 300)}`
          : `\u2717 ${plainLine(answer.error, 300)}` });
      })());
      return json(reply("\u23F3 Asking the Career agent on your PC\u2026"));
    }
    const fu = FOLLOW_UP.exec(String(i.data?.custom_id || ""));
    const q = hideSecrets(typed(i).replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "")).trim().slice(0, ASK_MAX);
    if (!fu || !q) return json(reply("Type a question first."));
    const before = await env.DB.prepare("SELECT q, answer FROM chief_asks WHERE id = ? AND device = ?").bind(Number(fu[1]), DISCORD_DEVICE).first();
    const bot = fu[2] ? await findDesk(env, fu[2]) : null;
    // asked in the answer's thread: its answer comes there too (the room's channel is the thread's parent)
    const inThread = [10, 11, 12].includes(Number(i.channel?.type)) && /^\d{15,22}$/.test(String(i.channel?.parent_id || ""));
    const home = inThread ? String(i.channel.parent_id) : where;
    const room = bot ? "" : await roomOfChannel(env, home);
    const about = bot ? askToBot(bot) : room ? await askInRoom(env, room) : "";
    const queued = await queueAsk(env, DISCORD_NOTE + about + followUp(before) + q, DISCORD_DEVICE, "", now);
    if (queued.error) return json(reply(queued.error));
    await remember(queued.row.id, { ...(bot ? { as: bot.name, room: bot.grp, desk: bot.id } : {}), q, c: home, ...(inThread ? { t: where } : {}) });
    if (!inThread) threadFor(queued.row.id, "", bot ? `${bot.name}: ${q}` : q);
    background(ctx, startChief(env));
    const away = await pcAway(env, now);
    return json(reply(`\u{1F4AC} Asked ${bot ? plainLine(bot.name, 60) : "Chief"} a follow-up: ${plainLine(q, 300)}\n`
      + `-# ${away ? pcAwayNote(away, "The answer") : "The answer comes here, usually within a few minutes while your PC is on."}`, { only: false }));
  }
  return json(reply("Nothing to do."));
}

// ---------- acting from Discord, within limits (Dec 24 2026) ----------
// Discord could read, mark seen, snooze and ask. Now also, each for DISCORD_USER_ID only, each after a Confirm press,
// and each checked here in code (never left to a prompt):
//   /run   Run now or Restart, for the scheduled tasks in DISCORD_TASKS only (a short default list; "off" for none)
//   /next  the next listed thing you can finish with one press: Mark applied (an application you submitted) or
//          Draft application (a match). One at a time, with Skip.
// Still only in the HQ: approving or declining picks, bets, Stop, PowerShell, and every task not on that list.
// The Price scanner joined the list Dec 26 2026: it only reads public prices and forecasts (no credits, no
// orders), and a restart is how its desks (the scanner, the Kalshi paper desk) pick up a change.
export const DISCORD_TASKS_DEFAULT = ["AgentHQ - Job Hunter", "AgentHQ - Job deadlines", "AgentHQ - Inbox", "AgentHQ - Money", "AgentHQ - Boards",
  "AgentHQ - Price scanner"];
export function discordTasks(env) {
  const v = String(env.DISCORD_TASKS ?? "").trim();
  if (v.toLowerCase() === "off") return [];
  return (v ? v.split(",").map((x) => x.trim()) : DISCORD_TASKS_DEFAULT)
    .filter((n) => /^AgentHQ - [\w .&()'-]{1,70}$/.test(n) && n !== ASK_TASK).slice(0, 25);
}
const taskLabel = (name) => name.replace(/^AgentHQ - /, "");
const taskChoices = (env, typed) => discordTasks(env).filter((n) => taskLabel(n).toLowerCase().includes(typed.toLowerCase().trim()))
  .map((n) => ({ name: taskLabel(n), value: n }));
// a card only you see (type 4), or the same card changed in place after a press (type 7). A changed card keeps the
// way it was posted: one only you see stays so, and the card under Chief's brief, which anyone in the room sees, isn't
// asked to turn into one
const card = (c, type = 4) => ({ type, data: { ...reply(c.content, { only: type !== 7 }).data, components: c.components || [] } });
const pressable = (label, id, style = 2) => ({ type: 2, style, label, custom_id: id });

function runCard(env, name, action) {
  const can = discordTasks(env);
  if (!can.includes(name)) {
    return { content: `That one can't be started from Discord. ${can.length ? `These can: ${can.map(taskLabel).join(", ")}.` : "None can: DISCORD_TASKS is off."} The rest stay in the HQ.` };
  }
  const verb = action === "restart" ? "Restart" : "Run";
  return { content: `${verb} **${plainLine(taskLabel(name), 70)}** on your PC now?`,
    components: [{ type: 1, components: [pressable(`Yes, ${verb.toLowerCase()} it`, `go:${action}:${name}`, 3), pressable("Cancel", "cancel")] }] };
}

// What's listed on desks that one press can finish: applications to submit (Mark applied) first, then matches to
// draft (Draft application). Picks are never here: approving stays in the HQ.
export async function nextItems(env) {
  const rows = (await env.DB.prepare("SELECT id, name, detail FROM agents ORDER BY name").all()).results;
  const out = [];
  for (const a of rows) {
    const d = parseDetail(a.detail);
    if (d.kind === "subagent") continue;
    for (const list of [d.list, d.ask, d.side]) {
      for (const it of Array.isArray(list?.items) ? list.items : []) {
        if ((it?.a === "applied" || it?.a === "draft") && /^[a-f0-9]{16}$/.test(String(it.k || "")) && !out.some((x) => x.k === it.k)) {
          out.push({ k: it.k, a: it.a, t: it.t, s: it.s || "", u: it.u || "", desk: a.name, deskId: a.id });
        }
      }
    }
  }
  return out.sort((x, y) => (x.a === y.a ? 0 : x.a === "applied" ? -1 : 1));
}
function nextCard(items, n, base, done = "") {
  const it = items[n];
  if (!it) return { content: `${done ? `${done}\n` : ""}Nothing left on your lists.` };
  const lines = done ? [done] : [];
  lines.push(`**Next (${n + 1} of ${items.length}):** ${plainLine(it.t, 140)}${it.s ? ` (${plainLine(it.s, 120)})` : ""}`);
  lines.push(`-# ${plainLine(it.desk, 40)} \u00b7 ${it.a === "applied" ? "submit it, then mark it applied" : "have its application drafted"}`);
  const row = [{ type: 2, style: 5, label: "Open", url: /^https:\/\//.test(it.u) ? it.u : `${base}/?agent=${encodeURIComponent(it.deskId)}` },
    pressable(it.a === "applied" ? "Mark applied" : "Draft application", `item:${it.a}:${it.k}`, 3)];
  if (it.a === "applied") row.splice(1, 0, pressable("Read it", `read:${it.k}`)); // its cover letter, before you submit
  if (items.length > 1) row.push(pressable("Skip", `next:${(n + 1) % items.length}`));
  return { content: lines.join("\n"), components: [{ type: 1, components: row }] };
}

// Asks the PC, through the relay and as "Discord", to do one of those things. {ok, note?, error?}; never throws.
async function pcTask(env, task) {
  if (!shellOn(env)) return { ok: false, error: "The link to your PC is off, so Discord can't reach it." };
  try {
    const res = await relayStub(env).fetch("https://relay/task", { method: "POST", body: JSON.stringify({ ...task, email: "Discord" }) });
    return (await res.json()) || { ok: false };
  } catch {
    return { ok: false, error: "Your PC isn't reachable right now, so nothing changed." };
  }
}

// After Chief's brief (Dec 24 2026): the first thing on your lists that one press can finish, on a card under the brief
// with /next's buttons, so you don't have to ask for it. The buttons work as they do there (Mark applied asks first).
// The card from the brief before gives way to the new one, so only the newest is live. Nothing on your lists: no card.
const NEXT_CARD = "discord_next";
export async function nextAfterBrief(env, base, where) {
  try {
    const items = await nextItems(env);
    if (!items.length) return "nothing";
    const c = nextCard(items, 0, base);
    const res = await discordSend(env, { content: c.content, components: c.components, silent: true }, where);
    if (!res.ok || !res.id) return "failed";
    const old = parseDetail((await env.DB.prepare("SELECT v FROM meta WHERE k = ?").bind(NEXT_CARD).first())?.v);
    if (old.m) await editPost(env, await discordMap(env), old, { content: "-# A newer card is under the latest brief." });
    await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)")
      .bind(NEXT_CARD, JSON.stringify({ m: res.id, c: res.channel, h: res.hook || "" })).run();
    return "posted";
  } catch (err) {
    console.error("next after brief", err);
    return "failed";
  }
}

// A press on one of those cards: the answer, or null when the button is something else's (an alert's, an answer's).
// The PC can take longer than Discord's 3 seconds, so a press that acts answers "asking your PC" at once and the
// card is changed again when the PC has answered.
async function discordAct(i, env, ctx, base) {
  const id = String(i.data?.custom_id || "");
  if (id === "cancel") return json(card({ content: "Cancelled. Nothing was done." }, 7));
  let m = /^next:(\d{1,3})$/.exec(id);
  if (m) {
    const items = await nextItems(env);
    return json(card(nextCard(items, items.length ? Number(m[1]) % items.length : 0, base), 7));
  }
  m = /^(item|yes):(applied|draft):([a-f0-9]{16})$/.exec(id);
  if (m) {
    const [, step, act, key] = m;
    const items = await nextItems(env);
    const n = items.findIndex((x) => x.k === key && x.a === act);
    if (n < 0) return json(card(nextCard(items, 0, base, "That one is no longer on your lists."), 7));
    const it = items[n];
    if (step === "item") { // first press: ask
      return json(card({ content: act === "applied" ? `Mark **${plainLine(it.t, 140)}** applied? Do this once you've submitted it.`
        : `Have an application drafted for **${plainLine(it.t, 140)}**?`,
      components: [{ type: 1, components: [pressable(act === "applied" ? "Yes, mark it applied" : "Yes, draft it", `yes:${act}:${key}`, 3), pressable("Back", `next:${n}`)] }] }, 7));
    }
    background(ctx, (async () => {
      const answer = await pcTask(env, { action: act, key });
      let done = `\u2717 ${plainLine(answer.error || "Your PC didn't answer, so nothing changed.", 200)}`;
      if (answer.ok) {
        await dropItem(env, key, answer.note || (act === "applied" ? "Marked applied from Discord" : "Draft started from Discord"),
          act === "applied" ? "Nothing left to mark" : "Nothing left to draft");
        done = `\u2713 ${act === "applied" ? "Marked applied" : "Draft started"}: ${plainLine(it.t, 140)}`;
      }
      const left = await nextItems(env);
      await editOriginal(i.application_id, i.token, nextCard(left, left.length ? Math.min(n, left.length - 1) : 0, base, done));
    })());
    return json(card({ content: `\u23F3 Asking your PC to ${act === "applied" ? "mark it applied" : "start the draft"}: ${plainLine(it.t, 140)}` }, 7));
  }
  // Read it: the cover letter drafted for that application, read from the PC, on a card only you see (the card it was
  // pressed on stays as it is). A letter longer than one message goes on in the next, also only for you.
  m = /^read:([a-f0-9]{16})$/.exec(id);
  if (m) {
    background(ctx, (async () => {
      const answer = letterAnswer(await pcTask(env, { action: "letter", key: m[1] }));
      const all = answer.ok ? pieces(`**Cover letter: ${plainLine(answer.title, 140)}**\n\n${defang(answer.text)}`, 1900)
        : [`\u2717 ${plainLine(answer.error, 300)}`];
      const parts = all.slice(0, 3);
      if (all.length > 3) parts.push("-# It's longer than this. The rest is in the HQ, under Read it.");
      // under the letter: Ask for a change (a box to type it in; what's typed comes back as a modal, below)
      await editOriginal(i.application_id, i.token, { content: parts[0],
        components: answer.ok ? [{ type: 1, components: [pressable("Ask for a change", `fix:${m[1]}`)] }] : [] });
      for (const part of parts.slice(1)) await followCard(i.application_id, i.token, part);
    })());
    return json(card({ content: "\u23F3 Getting the cover letter from your PC\u2026" }));
  }
  m = /^fix:([a-f0-9]{16})$/.exec(id);
  if (m) return json(modal(id, "Ask for a change", "What should change in this letter?", "One change, in your words. The Career agent edits it; you still submit."));
  // Restart on a "missed its run" alert: the question /run asks, on a card only you see (the alert stays as it is)
  m = /^ask:(run|restart):(AgentHQ - [\w .&()'-]{1,70})$/.exec(id);
  if (m) return json(card(runCard(env, m[2], m[1])));
  m = /^go:(run|restart):(AgentHQ - [\w .&()'-]{1,70})$/.exec(id);
  if (m) {
    if (!discordTasks(env).includes(m[2])) return json(card({ content: "That one can't be started from Discord." }, 7));
    background(ctx, (async () => {
      const answer = await pcTask(env, { action: m[1], name: m[2] });
      // Run on a task that's already running (one that never stops, like Boards): Restart is offered, not a dead end.
      // Told by the PC helper's own words (scripts/hq_shell.py; test/hq_shell_tasks.py holds it to them).
      const again = !answer.ok && m[1] === "run" && /already running\.?$/.test(String(answer.error || ""));
      await editOriginal(i.application_id, i.token, { content: answer.ok ? `\u2713 ${m[1] === "restart" ? "Restarted" : "Started"} ${plainLine(taskLabel(m[2]), 70)}.`
        : `\u2717 ${plainLine(answer.error || "Your PC didn't answer, so nothing was started.", 200)}${again ? " Restart it instead?" : ""}`,
      components: again ? [{ type: 1, components: [pressable("Yes, restart it", `go:restart:${m[2]}`, 3), pressable("Cancel", "cancel")] }] : [] });
    })());
    return json(card({ content: `\u23F3 Asking your PC to ${m[1]} ${plainLine(taskLabel(m[2]), 70)}\u2026` }, 7));
  }
  return null;
}

// Follow-up questions (Dec 24 2026): each /ask used to start from nothing. An answer in Discord has an "Ask a follow-up"
// button; the follow-up goes to Chief with the question and the answer it follows (the question as you typed it,
// without the notes the HQ put in front of it for Chief).
//
// A quick /ask (Dec 25 2026): "OK, do it then." typed as a new /ask 19 minutes after an answer reached Chief with nothing
// before it, because only the button carried the earlier question. Now an /ask in the same channel, or in the answer's
// thread, within ASK_THREAD_MS of Chief's last answer there goes with that question and answer too (lastAnswer), and
// the note tells Chief the HQ attached them, so a question that stands on its own is still answered on its own.
export const ASK_THREAD_MS = 30 * 60_000;
const LAST_ANSWER = "discord_answered"; // meta: Chief's last answer in Discord, {id, c: channel, t: thread, at}
// {q, answer, at} of that answer if it went to this channel (or this thread) less than ASK_THREAD_MS ago, else null
async function lastAnswer(env, channel, thread, now) {
  const last = parseDetail((await env.DB.prepare("SELECT v FROM meta WHERE k = ?").bind(LAST_ANSWER).first())?.v);
  const at = Number(last.at);
  if (!(Number(last.id) > 0) || !(at > 0) || now < at || now - at >= ASK_THREAD_MS) return null;
  if (!channel || (thread ? last.t !== thread : last.c !== channel)) return null;
  const row = await env.DB.prepare("SELECT q, answer FROM chief_asks WHERE id = ? AND device = ? AND status = 'answered'")
    .bind(Number(last.id), DISCORD_DEVICE).first();
  return row ? { q: row.q, answer: row.answer, at } : null;
}
// A Restart button under one of Chief's answers (Dec 25 2026). For a question from Discord Chief only answers, so when
// the fix was a restart you got steps back and had to go do them. Now Chief can say so with its answer (chief.py answer
// --restart "<bot>": the task from its roster), and the answer gets the button a missed-run alert has: it asks first,
// then the PC does it. Checked here, never left to Chief: only a task on DISCORD_TASKS gets a button, and the name
// beside it is plain characters. {button} or null.
export function restartOffer(env, raw) {
  const task = raw && typeof raw === "object" && typeof raw.task === "string" ? raw.task : "";
  if (!/^AgentHQ - [\w .&()'-]{1,70}$/.test(task) || !discordTasks(env).includes(task)) return null;
  const label = taskLabel(task);
  const bot = typeof raw.bot === "string" ? raw.bot : "";
  const runs = /^[\w .&()'-]{1,40}$/.test(bot) && bot.toLowerCase() !== label.toLowerCase() ? ` (runs ${bot})` : "";
  return { button: pressable(`Restart ${label}${runs}`.slice(0, 80), `ask:restart:${task}`) };
}

const FOLLOW_UP = /^more:(\d{1,12})(?::([a-z0-9][a-z0-9-]{0,63}))?$/;
export function followUp(before, soon = 0) {
  if (!before) return "";
  let q0 = String(before.q || "");
  if (q0.startsWith(DISCORD_NOTE)) q0 = q0.slice(DISCORD_NOTE.length);
  for (let k = 0; k < 3 && q0.startsWith("("); k++) { // (Asked to a bot, or in a room ….) (A follow-up … ".)
    const end = q0.startsWith("(A follow-up.") ? q0.lastIndexOf('".) ') + 1 : q0.indexOf(".) ");
    if (end < 1) break;
    q0 = q0.slice(end + 3);
  }
  // soon: how long after that answer a plain /ask came (ms). The HQ attached it then, not the owner, and says so.
  const how = soon > 0 ? `It was sent ${plural(Math.max(1, Math.round(soon / 60_000)), "minute")} after your last answer in the same place, `
    + "so the HQ attached that exchange: it most likely continues it, and if it plainly stands on its own, answer it on its own. " : "";
  return `(A follow-up. ${how}Before this you were asked: "${clean(q0, 300)}" and you answered: "${clean(before.answer, 1500)}".) `;
}

// Start Chief's question run on the PC now (a fixed task; nothing else can be run from Discord). False if the PC is off.
async function startChief(env) {
  if (!shellOn(env)) return false;
  try {
    const res = await relayStub(env).fetch("https://relay/task", { method: "POST", body: JSON.stringify({ action: "run", name: ASK_TASK, email: "Discord" }) });
    return !!(await res.json())?.ok;
  } catch {
    return false;
  }
}

// What Chief is told about a question asked to one bot (part of the question, so the HQ's Chief tab shows it too).
export const askToBot = (a) => `(Asked to ${clean(a.name, 60)}, in the ${clean(a.grp, 40)} room: answer as ${clean(a.name, 60)} would, `
  + `in the first person, from its desk, its latest report, its log (chief.py log "${clean(a.name, 60)}") and its project's `
  + "files. Say so if they don't show the answer; don't guess.) ";

async function askInRoom(env, room) {
  const names = (await env.DB.prepare("SELECT name FROM agents WHERE grp = ? ORDER BY name LIMIT 15").bind(room).all()).results.map((r) => r.name);
  return `(Asked in the ${clean(room, 40)} room's channel, so it's about that room's bots: ${names.map((n) => clean(n, 60)).join(", ")}.) `;
}

// the room a Discord channel belongs to (the cron made it), or "" for the main channel and any other
async function roomOfChannel(env, channel) {
  if (!channel || channel === String(env.DISCORD_CHANNEL_ID)) return ""; // the main channel: plain Chief
  const m = await discordMap(env);
  const slugName = Object.entries(m.channels || {}).find(([, id]) => id === channel)?.[0];
  if (!slugName) return "";
  const rooms = (await env.DB.prepare("SELECT DISTINCT grp FROM agents").all()).results.map((r) => r.grp);
  return rooms.find((g) => roomChannel(g) === slugName) || "";
}

// ---------- /bots, /report, /log (only you see the replies) ----------
const deskRows = async (env) => (await env.DB.prepare("SELECT id, name, grp, system, status, message, updated_at, detail FROM agents ORDER BY grp, name").all())
  .results.filter((a) => parseDetail(a.detail).kind !== "subagent");

async function botChoices(env, typed) {
  const t = typed.toLowerCase().trim();
  return (await deskRows(env)).filter((a) => !t || a.name.toLowerCase().includes(t)).slice(0, 25)
    .map((a) => ({ name: clean(`${a.name} (${a.grp})`, 100), value: a.id.slice(0, 100) }));
}

async function findDesk(env, v) {
  const id = clean(v, 100);
  if (!id) return null;
  return (await env.DB.prepare("SELECT id, name, grp, status, message, updated_at, detail FROM agents WHERE id = ? OR lower(name) = lower(?) LIMIT 1")
    .bind(id, id).first()) || null;
}

const STATE_ICON = { needs_approval: "\u{1F7E0}", error: "\u{1F534}", working: "\u{1F535}", answered: "\u{1F7E2}", idle: "\u26AA", no_update: "\u26AB" };

async function botsText(env, now, base) {
  const rooms = new Map();
  for (const a of await deskRows(env)) {
    if (!rooms.has(a.grp)) rooms.set(a.grp, []);
    rooms.get(a.grp).push(a);
  }
  const out = [];
  for (const [room, desks] of rooms) {
    out.push(`**${plainLine(room, 40)}**`);
    for (const a of desks.slice(0, 15)) {
      const st = liveState(a, now, env);
      out.push(`${STATE_ICON[st] || "\u2022"} ${plainLine(a.name, 50)}${a.message ? ` \u00b7 ${plainLine(a.message, 90)}` : ""}`);
    }
  }
  out.push(`[Open the HQ](<${base}/>)`);
  let text = out.join("\n");
  if (text.length > 1950) text = `${text.slice(0, 1900).replace(/\n[^\n]*$/, "")}\n\u2026 [the rest in the HQ](<${base}/>)`;
  return text || "No bots yet.";
}

async function reportText(env, a, base) {
  const r = await env.DB.prepare("SELECT ts, title, body FROM reports WHERE agent_id = ? ORDER BY id DESC LIMIT 1").bind(a.id).first();
  if (!r) return `${plainLine(a.name, 60)} has no report yet.`;
  const head = `\u{1F4C4} **${plainLine(r.title, 120)}** \u00b7 <t:${Math.floor(r.ts / 1000)}:R>\n`;
  const tail = `\n[Read it all in the HQ](<${base}/?agent=${encodeURIComponent(a.id)}>)`;
  let body = briefText(r.body).replace(/\[([^\]\n]{0,300})\]\(\s*<?([^)\s>]{1,500})>?\s*\)/g, (_, t, u) => `${t} (<${u}>)`);
  const room = 1990 - head.length - tail.length;
  if (body.length > room) body = `${body.slice(0, room - 2).replace(/\n[^\n]*$/, "")}\n\u2026`;
  return head + body + tail;
}

async function logText(env, a, n, base) {
  const rows = (await env.DB.prepare("SELECT ts, kind, text FROM log WHERE agent_id = ? ORDER BY id DESC LIMIT ?").bind(a.id, n).all()).results.reverse();
  if (!rows.length) return `${plainLine(a.name, 60)} has no terminal lines yet.`;
  const tz = env.HQ_TZ || zone;
  const lines = rows.map((r) => `${localTime(r.ts, tz, { hour: "numeric", minute: "2-digit" })}  ${clean(r.text, 160).replace(/`/g, "\u02CB")}`);
  let body = lines.join("\n");
  const head = `\u{1F5A5}\uFE0F **${plainLine(a.name, 60)}**, last ${rows.length} lines\n\`\`\`\n`;
  const tail = `\n\`\`\`[The whole terminal in the HQ](<${base}/?agent=${encodeURIComponent(a.id)}>)`;
  while (head.length + body.length + tail.length > 1990 && body.includes("\n")) body = body.slice(body.indexOf("\n") + 1);
  return head + body.slice(-(1990 - head.length - tail.length)) + tail;
}

// /spend (Dec 24 2026): what each bot used today (or over the last `days`), most first: the Usage tab's cost column.
async function spendText(env, days, now, base) {
  const u = await usageReport(env, days, now);
  const span = days === 1 ? "today" : `the last ${days} days`;
  const link = `[Usage in the HQ](<${base}/?tab=usage>)`;
  if (!u.tokensOn) return `**Spend** \u00b7 Token counts aren't coming in yet, so there's nothing to add up. \`python scripts\\enable_usage.py\` turns them on.\n${link}`;
  const rows = u.rows.filter((r) => r.cost > 0).sort((a, b) => b.cost - a.cost);
  const out = [`**Spend ${span}** \u00b7 ${usd(u.total.cost)} at API prices`];
  for (const r of rows.slice(0, 15)) {
    out.push(`\u2022 ${plainLine(r.name, 50)}: ${usd(r.cost)}${r.runs ? ` (${plural(r.runs, "run")})` : ""}${r.over ? ` \u00b7 past its ${usd(r.limit)} daily limit` : ""}`);
  }
  if (rows.length > 15) out.push(`\u2026and ${rows.length - 15} more`);
  if (!rows.length) out.push(`Nothing spent ${span}.`);
  out.push("-# What the tokens would cost at API prices. A Claude plan charges its plan price instead.", link);
  return out.join("\n");
}

// /status: what's waiting on you, what stopped with an error, what's working.
async function statusText(env, now, base) {
  const rows = (await env.DB.prepare("SELECT id, name, system, status, message, updated_at, detail FROM agents ORDER BY name").all()).results;
  const by = { needs_approval: [], error: [], working: [] };
  for (const a of rows) {
    if (parseDetail(a.detail).kind === "subagent") continue;
    const st = liveState(a, now, env);
    if (by[st]) by[st].push(a);
  }
  // what the lists below can't show (Dec 24 2026): a PC that's off, bots that missed a run or produce nothing
  const away = await pcAway(env, now);
  const desks = rows.map((a) => ({ a, d: parseDetail(a.detail) })).filter((x) => x.d.kind !== "subagent");
  const late = desks.filter((x) => missedRun(x.a, x.d, now, env)).map((x) => plainLine(x.a.name, 40));
  const missed = away?.you ? [] : late; // off because you turned it off: its bots are paused, not missing runs
  const empty = desks.map((x) => ({ x, n: noOutput(x.a, x.d, now) })).filter((m) => m.n)
    .map((m) => `${plainLine(m.x.a.name, 40)} (no ${plainLine(m.n.what, 30)} in ${m.n.days} days)`);
  const trouble = [];
  if (away?.you) {
    trouble.push(`\u{1F5A5}\uFE0F **Your PC is off** since ${away.since}: ${youDid(away.you)}. ${late.length ? `${plural(late.length, "bot")} paused` : "Its bots are paused"} until you sign in again.`);
  } else if (away) {
    trouble.push(away.helper ? `\u{1F5A5}\uFE0F **The HQ can't reach your PC** since ${away.since}, though its bots are checking in: Run now and PowerShell won't work.`
      : `\u{1F5A5}\uFE0F **Your PC has been offline** since ${away.since}, so the bots on it aren't running.`);
  }
  if (missed.length) trouble.push(`\u23F0 **Missed a run:** ${missed.slice(0, 10).join(", ")}${missed.length > 10 ? ` and ${missed.length - 10} more` : ""}`);
  if (empty.length) trouble.push(`\u{1F4ED} **Running but producing nothing:** ${empty.slice(0, 5).join(", ")}`);
  // a long message stops at a word, with "…", not mid-word (Dec 24 2026: "Cyberdyne - Softwar")
  const short = (s, n) => {
    const t = clean(s, 4 * n);
    return t.length <= n ? t : `${t.slice(0, n).replace(/\s+\S*$/, "").replace(/[\s,;:-]+$/, "")}\u2026`;
  };
  const line = (a) => `\u2022 ${plainLine(a.name, 60)}${a.message ? `: ${plainLine(short(a.message, 120), 130)}` : ""}`;
  const out = [`**Agent HQ** \u00b7 ${by.needs_approval.length} waiting on you \u00b7 ${by.error.length} stopped \u00b7 ${by.working.length} working`];
  out.push(...trouble);
  if (by.needs_approval.length) out.push("\u{1F7E0} **Waiting on you**", ...by.needs_approval.slice(0, 10).map(line));
  if (by.error.length) out.push("\u{1F534} **Stopped with an error**", ...by.error.slice(0, 10).map(line));
  if (by.working.length) out.push(`\u{1F535} **Working:** ${by.working.slice(0, 15).map((a) => plainLine(a.name, 40)).join(", ")}`);
  if (!by.needs_approval.length && !by.error.length && !trouble.length) out.push("Nothing needs you right now.");
  const fail = await lastFail(env, now); // a post Discord didn't take, even after its retry (src/discord.js)
  if (fail) {
    const why = fail.status === 429 ? "Discord's rate limit" : Number(fail.status) ? `Discord answered ${Number(fail.status)}` : "no answer from Discord";
    const at = localTime(Number(fail.t), env.HQ_TZ || "America/New_York", { hour: "numeric", minute: "2-digit" });
    out.push(`-# \u26A0\uFE0F ${fail.n > 1 ? `${Number(fail.n)} Discord posts` : "A Discord post"} didn't go through in the last day (the latest at ${at}: ${why}). `
      + `${fail.n > 1 ? "They're" : "It's"} still in the HQ.`);
  }
  out.push(`[Open the HQ](<${base}/>)`);
  return out.join("\n");
}
const plainLine = (s, n) => clean(s, n).replace(/[\\`*_~|[\]<>@#]/g, "\\$&");

function background(ctx, promise) {
  const p = promise.catch((err) => console.error("alert failed", err));
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p);
}

// Take the oldest recent task the parent handed out (matching the subagent's type if possible).
async function claimTask(db, parentId, type, now) {
  const row = await db.prepare("SELECT detail FROM agents WHERE id = ?").bind(parentId).first();
  if (!row) return "";
  const detail = parseDetail(row.detail);
  const tasks = (Array.isArray(detail.tasks) ? detail.tasks : []).filter((t) => now - t.t < 5 * 60_000);
  if (!tasks.length) return "";
  let i = tasks.findIndex((t) => t.type && t.type === type);
  if (i < 0) i = tasks.findIndex((t) => !t.type);
  if (i < 0) i = 0;
  const [task] = tasks.splice(i, 1);
  detail.tasks = tasks;
  await db.prepare("UPDATE agents SET detail = ? WHERE id = ?").bind(JSON.stringify(detail), parentId).run();
  return task.desc || "";
}

async function cleanupSubagents(db, now) {
  await db
    .prepare(
      `DELETE FROM agents WHERE json_extract(detail, '$.kind') = 'subagent'
       AND ((status IN ('answered', 'idle', 'error') AND updated_at < ?) OR updated_at < ?)`
    )
    .bind(now - SUB_DONE_TTL_MS, now - SUB_MAX_AGE_MS)
    .run();
}

// ---------- closed sessions ----------

function sessionGoneMs(env) {
  const v = String(env.SESSION_GONE_HOURS ?? "3").toLowerCase();
  return v === "off" ? 0 : num(v, 3) * 3600_000;
}

// a session desk (it came from hooks: it has a session id) that has been quiet past SESSION_GONE_HOURS
function isGoneSession(a, now, env) {
  const ms = sessionGoneMs(env);
  if (!ms || now - a.updated_at < ms) return false;
  const d = parseDetail(a.detail);
  return d.kind !== "subagent" && !!d.session;
}

// Remove desks with their subagents and terminal lines. Events (Activity) stay; so do reports.
async function removeDesks(db, ids) {
  for (const id of ids) {
    const subs = (await db.prepare("SELECT id FROM agents WHERE json_extract(detail, '$.parent') = ?").bind(id).all()).results.map((r) => r.id);
    const all = [id, ...subs];
    const marks = all.map(() => "?").join(",");
    await db.batch([
      db.prepare(`DELETE FROM agents WHERE id IN (${marks})`).bind(...all),
      db.prepare(`DELETE FROM log WHERE agent_id IN (${marks})`).bind(...all),
    ]);
  }
}

// The sweep: sessions that ended without a SessionEnd, and subagents whose session is gone.
export async function cleanupSessions(db, now, env = {}) {
  const ms = sessionGoneMs(env);
  if (ms) {
    const stale = (await db.prepare(
      `SELECT id FROM agents WHERE json_extract(detail, '$.session') IS NOT NULL
       AND COALESCE(json_extract(detail, '$.kind'), '') != 'subagent' AND updated_at < ?`
    ).bind(now - ms).all()).results.map((r) => r.id);
    if (stale.length) await removeDesks(db, stale);
  }
  await db.prepare(
    `DELETE FROM agents WHERE json_extract(detail, '$.kind') = 'subagent'
     AND json_extract(detail, '$.parent') NOT IN (SELECT id FROM agents)`
  ).run();
  await cleanupSubagents(db, now);
}

// Which app a session runs in, from the X-HQ-App hook header: "<CLAUDE_CODE_ENTRYPOINT>;<TERM_PROGRAM>;<VSCODE_PID>"
export function appLabel(value) {
  const [entry = "", term = "", vscodePid = ""] = String(value || "").toLowerCase().split(";").map((x) => x.trim());
  if (!entry && !term && !vscodePid) return "";
  if (/cursor/.test(entry + term)) return "Cursor";
  if (/windsurf/.test(entry + term)) return "Windsurf";
  if (/jetbrains|intellij|pycharm|webstorm/.test(entry + term)) return "JetBrains";
  if (/vscode|vs-code/.test(entry)) return "VS Code";
  if (/desktop/.test(entry)) return "Desktop app";
  if (/remote|web|cloud/.test(entry)) return "Cloud";
  if (/sdk/.test(entry)) return "SDK";
  if (!entry || entry === "cli") {
    if (term === "vscode") return "VS Code terminal";
    if (vscodePid) return "VS Code";
    return "Terminal";
  }
  return clean(entry, 30);
}

function isFinishedSubagent(a, now) {
  const d = parseDetail(a.detail);
  if (d.kind !== "subagent") return false;
  const age = now - a.updated_at;
  return age > SUB_MAX_AGE_MS || (["answered", "idle", "error"].includes(a.status) && age > SUB_DONE_TTL_MS);
}

function parseDetail(text) {
  try {
    const d = JSON.parse(text || "{}");
    return d && typeof d === "object" && !Array.isArray(d) ? d : {};
  } catch {
    return {};
  }
}

const held = (a) => !!(typeof a.detail === "string" ? parseDetail(a.detail) : a.detail || {}).hold;

// What the office shows: stored status, adjusted for how long it has been quiet.
export function liveState(a, now, env = {}) {
  const min = 60_000;
  const age = now - a.updated_at;
  const workingStale = num(env.WORKING_STALE_MIN, 15) * min;
  const answeredIdle = num(env.ANSWERED_IDLE_MIN, 30) * min;
  const sticky = num(env.STICKY_HOURS, 12) * 60 * min;
  if (a.status === "working" && age > workingStale) return "no_update";
  if (a.status === "answered" && age > answeredIdle) return "idle";
  if (a.status === "needs_approval" && held(a)) return a.status; // waits until you mark it seen
  if ((a.status === "needs_approval" || a.status === "error") && age > sticky) return "idle";
  return a.status;
}

// ---------- PowerShell relay ----------

const isUpgrade = (r) => (r.headers.get("Upgrade") || "").toLowerCase() === "websocket";
const shellOn = (env) => env.SHELL === "on" && !!env.SHELL_RELAY;
const SHELL_OFF = 'PowerShell is off. Set "SHELL": "on" in wrangler.jsonc and deploy.';
const relayStub = (env) => env.SHELL_RELAY.get(env.SHELL_RELAY.idFromName("pc"));

async function shellPc(request, env) {
  if (!shellOn(env)) return json({ error: SHELL_OFF }, 404);
  if (!env.SHELL_TOKEN) return json({ error: "Set the SHELL_TOKEN secret first (scripts/new-shell-token.ps1)." }, 503);
  if (!safeEqual(bearer(request), env.SHELL_TOKEN)) return json({ error: "Bad or missing shell token." }, 401);
  return relay(env, request, { "X-HQ-Role": "pc" });
}

// A shell needs a person: the viewer cookie (not the agent token) AND a verified Cloudflare Access login.
async function shellGate(request, env, url) {
  if (!shellOn(env)) return { status: 404, why: SHELL_OFF };
  if (!(await isPerson(request, env))) return { status: 401, why: "Log in to the HQ first." };
  const origin = request.headers.get("Origin");
  if (origin && origin !== url.origin) return { status: 403, why: "That page isn't the HQ." };
  const login = await accessLogin(request, env);
  if (!login.email) return { status: 403, why: login.why };
  return { email: login.email, aud: login.aud || "" };
}

// Security review, Dec 19 2026: with SHELL_EMAILS and ACCESS_AUD empty, PowerShell opens for anyone Cloudflare
// Access lets in, with a login for any application on the same Access team. Say so on the shell, with the values
// to pin it to (read from the caller's own verified Access login).
export function shellWarning(env, gate) {
  const add = [];
  if (!String(env.SHELL_EMAILS || "").trim()) add.push(`"SHELL_EMAILS": "${gate.email}"`);
  if (!String(env.ACCESS_AUD || "").trim() && /^[A-Za-z0-9]{16,128}$/.test(gate.aud || "")) add.push(`"ACCESS_AUD": "${gate.aud}"`);
  if (!add.length) return "";
  return `Lock PowerShell to you: add ${add.join(" and ")} to "vars" in wrangler.jsonc, then npm run ship. Until then, `
    + "anyone your Cloudflare Access lets in, for any app on your Access team, can open it. The same two lines let you "
    + "open the office with your Cloudflare Access login, without the viewer password.";
}

async function shellStatus(request, env, url) {
  const gate = await shellGate(request, env, url);
  if (!gate.email) return json({ ok: false, why: gate.why }, gate.status === 401 ? 401 : 200);
  let pc = false;
  try {
    pc = !!(await (await relayStub(env).fetch("https://relay/status")).json()).pc;
  } catch {
    /* relay not reachable: report the PC as offline */
  }
  const warn = shellWarning(env, gate);
  return json({ ok: true, email: gate.email, pc, ...(warn ? { warn } : {}) });
}

async function shellPage(request, env, url) {
  if (!isUpgrade(request)) return json({ error: "Connect with a WebSocket." }, 426);
  if (request.headers.get("Origin") !== url.origin) return json({ error: "That page isn't the HQ." }, 403);
  const gate = await shellGate(request, env, url);
  if (!gate.email) return json({ error: gate.why }, gate.status);
  return relay(env, request, { "X-HQ-Role": "page", "X-HQ-Email": gate.email });
}

// Stop all (Dec 24 2026): one press in the HQ's Menu ends every bot running on your PC right now, each with the same
// Stop its card has (Task Scheduler's End), through the same login checks. Nothing is turned off: each one starts
// again at its next scheduled time, or with Run now. The PowerShell helper is left alone (it is the HQ's link to the
// PC). From the HQ only, never from Discord.
const listNames = (names) => (names.length <= 2 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
export async function stopAll(env, email) {
  const ask = async (body) => (await relayStub(env).fetch("https://relay/task", { method: "POST", body: JSON.stringify({ ...body, email }) })).json();
  let listed;
  try {
    listed = await ask({ action: "list" });
  } catch {
    return { ok: false, pc: false, error: "The relay isn't reachable right now, so nothing was stopped." };
  }
  if (!listed?.ok || !Array.isArray(listed.tasks)) {
    return { ok: false, ...(listed?.pc === false ? { pc: false } : {}), error: clean(listed?.error, 300) || "Your PC didn't answer, so nothing was stopped." };
  }
  const running = listed.tasks.filter((t) => t && t.state === "Running" && t.control === true && /^AgentHQ - [\w .&()'-]{1,80}$/.test(String(t.name))).slice(0, 40);
  const label = (t) => clean(t.name.slice("AgentHQ - ".length), 80);
  const stopped = [];
  const failed = [];
  let tasks = listed.tasks;
  for (const t of running) {
    let res = null;
    try {
      res = await ask({ action: "stop", name: t.name });
    } catch { /* counted as not stopped */ }
    if (res?.ok) stopped.push(label(t));
    else failed.push({ name: label(t), error: clean(res?.error, 200) || "Your PC didn't answer." });
    if (Array.isArray(res?.tasks)) tasks = res.tasks;
  }
  const note = [
    !running.length ? "Nothing was running, so nothing was stopped."
      : stopped.length ? `Stopped ${listNames(stopped)}. Each starts again at its next scheduled time, or with Run now on its card.` : "",
    ...failed.map((f) => `Couldn't stop ${f.name}: ${f.error}`),
  ].filter(Boolean).join(" ");
  return { ok: failed.length === 0, stopped, failed, note, tasks };
}

// Run now / Stop for scheduled bots, through the same relay and login checks as PowerShell.
async function pcTasks(request, env, url) {
  const gate = await shellGate(request, env, url);
  if (!gate.email) return json({ ok: false, error: gate.why }, gate.status === 401 ? 401 : gate.status === 404 ? 404 : 403);
  let action = "list";
  let name = "";
  if (request.method === "POST") {
    if (request.headers.get("Origin") !== url.origin) return json({ ok: false, error: "That page isn't the HQ." }, 403);
    const body = await request.json().catch(() => ({}));
    action = body.action;
    name = String(body.name || "");
    if (action === "stopall") return json(await stopAll(env, gate.email));
    if (!["run", "restart", "stop", "log"].includes(action) || !/^AgentHQ - [\w .&()'-]{1,80}$/.test(name)) {
      return json({ ok: false, error: "Send {action: run|restart|stop|log, name: 'AgentHQ - ...'}, or {action: 'stopall'}." }, 400);
    }
  }
  try {
    const res = await relayStub(env).fetch("https://relay/task", {
      method: "POST",
      body: JSON.stringify({ action, name, email: gate.email }),
    });
    return json(await res.json());
  } catch {
    return json({ ok: false, pc: false, error: "The relay isn't reachable right now." }, 502);
  }
}

export const WIN_PATH = /^[A-Za-z]:\\[^\u0000-\u001f<>"|?*]{1,397}$/;

// POST /api/open  from an Open or Show in folder button next to a file a bot listed
async function pcOpen(request, env, url) {
  const gate = await shellGate(request, env, url);
  if (!gate.email) return json({ ok: false, error: gate.why }, gate.status === 401 ? 401 : gate.status === 404 ? 404 : 403);
  if (request.headers.get("Origin") !== url.origin) return json({ ok: false, error: "That page isn't the HQ." }, 403);
  const body = await request.json().catch(() => ({}));
  const path = String(body.path || "");
  const how = body.how === "reveal" ? "reveal" : body.how === "open" ? "open" : "";
  if (!how || !WIN_PATH.test(path) || /(^|\\)\.\.(\\|$)/.test(path)) return json({ ok: false, error: "Send {path: 'C:\\...', how: open|reveal}." }, 400);
  try {
    const res = await relayStub(env).fetch("https://relay/task", {
      method: "POST",
      body: JSON.stringify({ action: how, path, email: gate.email }),
    });
    return json(await res.json());
  } catch {
    return json({ ok: false, pc: false, error: "The relay isn't reachable right now." }, 502);
  }
}

// POST /api/bet  from the Money tab's "Log a Kalshi bet"
// Log my bet (Dec 26 2026): a pick a desk lists can say which Kalshi market, side and price (in cents) it is, as
// "b" on its item (the paper desk's picks do). The card then has "Log my bet" beside it, which opens the Money tab's
// bet form with the market, side and name filled in, so a bet you placed is logged without copying a ticker. It only
// fills in a form: what you log is checked like any other bet (cleanBet), and nothing here places a bet.
export function betHint(b) {
  if (!b || typeof b !== "object") return null;
  const ticker = String(b.ticker || "").toUpperCase();
  const side = String(b.side || "").toLowerCase();
  if (!KALSHI_TICKER.test(ticker) || !["yes", "no"].includes(side)) return null;
  const price = Number(b.price);
  return { ticker, side, ...(Number.isInteger(price) && price >= 1 && price <= 99 ? { price } : {}) };
}

export function cleanBet(b) {
  if (!b || typeof b !== "object") return null;
  const ticker = String(b.ticker || "").toUpperCase().match(/\b(KX[A-Z0-9]+-[A-Z0-9]+(?:-[A-Z0-9.]+)?)\b/)?.[1];
  const side = String(b.side || "").toLowerCase();
  const int = (v) => (Number.isInteger(Number(v)) ? Number(v) : NaN);
  const price = int(b.price), contracts = int(b.contracts), fee = int(b.fee ?? 0);
  const rid = String(b.rid || "");
  if (!ticker || !["yes", "no"].includes(side) || !(price >= 1 && price <= 99) || !(contracts >= 1 && contracts <= 100_000)
      || !(fee >= 0 && fee <= 100_000) || !/^[a-f0-9]{8,16}$/.test(rid)) return null;
  return { ticker, side, price, contracts, fee, label: clean(b.label, 100), note: clean(b.note, 100), rid };
}

async function pcBet(request, env, url) {
  const gate = await shellGate(request, env, url);
  if (!gate.email) return json({ ok: false, error: gate.why }, gate.status === 401 ? 401 : gate.status === 404 ? 404 : 403);
  if (request.headers.get("Origin") !== url.origin) return json({ ok: false, error: "That page isn't the HQ." }, 403);
  const bet = cleanBet(await request.json().catch(() => ({})));
  if (!bet) return json({ ok: false, error: "Check the ticker, side, price (1 to 99 cents) and contracts." }, 400);
  try {
    const res = await relayStub(env).fetch("https://relay/task", { method: "POST", body: JSON.stringify({ action: "bet", bet, email: gate.email }) });
    return json(await res.json());
  } catch {
    return json({ ok: false, pc: false, error: "The relay isn't reachable right now." }, 502);
  }
}

// POST /api/item  from a button next to a listed item (Mark applied)
async function pcItem(request, env, url) {
  const gate = await shellGate(request, env, url);
  if (!gate.email) return json({ ok: false, error: gate.why }, gate.status === 401 ? 401 : gate.status === 404 ? 404 : 403);
  if (request.headers.get("Origin") !== url.origin) return json({ ok: false, error: "That page isn't the HQ." }, 403);
  const body = await request.json().catch(() => ({}));
  const action = String(body.action || "");
  const key = String(body.key || "");
  if (!ITEM_ACTIONS.includes(action) || !/^[a-f0-9]{16}$/.test(key)) return json({ ok: false, error: "Send {action: applied or draft, key}." }, 400);
  const decision = String(body.decision || "");
  if (action === "pick" && decision !== "approve" && decision !== "decline") {
    return json({ ok: false, error: "Send {action: pick, key, decision: approve or decline}." }, 400);
  }
  try {
    const task = action === "pick" ? { action, key, decision, email: gate.email } : { action, key, email: gate.email };
    const res = await relayStub(env).fetch("https://relay/task", { method: "POST", body: JSON.stringify(task) });
    const answer = await res.json();
    if (answer?.ok && env.DB) {
      await ensureSchema(env.DB);
      if (action === "pick" && decision === "approve") await approvedToDiscord(env, key, answer.note, url).catch(() => false);
      if (action === "pick") await dropItem(env, key, answer.note || (decision === "approve" ? "Approved from the HQ" : "Declined from the HQ"));
      else if (action === "draft") await dropItem(env, key, answer.note || "Draft started from the HQ", "Nothing left to draft");
      else await dropItem(env, key, answer.note || "Marked applied from the HQ", "Nothing left to mark");
    }
    return json(answer);
  } catch {
    return json({ ok: false, pc: false, error: "The relay isn't reachable right now." }, 502);
  }
}

// POST /api/letter {key}: Read it, next to an application waiting for you to submit (Dec 24 2026). The PC reads the
// cover letter drafted for it (scripts/job_deadlines.py read_letter: the one .tex file its tracker row names, inside
// the job search folder) and sends its text. Same login checks as Mark applied. Nothing is kept in the HQ.
export const LETTER_MAX = 12_000;
function letterAnswer(answer) {
  if (answer?.ok && typeof answer.text === "string" && answer.text.trim()) {
    return { ok: true, title: clean(answer.title, 160) || "Cover letter", text: answer.text.slice(0, LETTER_MAX) };
  }
  // a helper from before this button hands the request to its task list, which doesn't know it
  if (answer?.error === "Unknown request.") {
    return { ok: false, error: "The helper on your PC is older than the HQ and can't read letters yet. Restart \"AgentHQ - PowerShell helper\" (npm run ship does)." };
  }
  return { ok: false, ...(answer?.pc === false ? { pc: false } : {}), error: clean(answer?.error, 300) || "Your PC didn't answer." };
}
async function pcLetter(request, env, url) {
  const gate = await shellGate(request, env, url);
  if (!gate.email) return json({ ok: false, error: gate.why }, gate.status === 401 ? 401 : gate.status === 404 ? 404 : 403);
  if (request.headers.get("Origin") !== url.origin) return json({ ok: false, error: "That page isn't the HQ." }, 403);
  const body = await request.json().catch(() => ({}));
  const key = String(body.key || "");
  if (!/^[a-f0-9]{16}$/.test(key)) return json({ ok: false, error: "Send {key}." }, 400);
  try {
    const res = await relayStub(env).fetch("https://relay/task", { method: "POST", body: JSON.stringify({ action: "letter", key, email: gate.email }) });
    return json(letterAnswer(await res.json()));
  } catch {
    return json({ ok: false, pc: false, error: "The relay isn't reachable right now." }, 502);
  }
}

// POST /api/revise {key, note}: Ask for a change, under a cover letter you've just read (Dec 24 2026). What you typed
// goes to the Career agent on your PC, which makes that one change to that one letter and rebuilds its PDF
// (scripts/job_drafts.py revise: for the run it may edit that file and build it, nothing else). It never submits.
// Same login checks as Mark applied.
export const CHANGE_MAX = 500;
export const changeText = (note) => hideSecrets(String(note ?? "").replace(/[\u0000-\u001f\u007f]/g, " ")).replace(/\s+/g, " ").trim().slice(0, CHANGE_MAX);
function reviseAnswer(answer) {
  if (answer?.ok) return { ok: true, note: clean(answer.note, 300) || "The Career agent is on it." };
  if (answer?.error === "Unknown request.") {
    return { ok: false, error: "The helper on your PC is older than the HQ and can't pass on changes yet. Restart \"AgentHQ - PowerShell helper\" (npm run ship does)." };
  }
  return { ok: false, ...(answer?.pc === false ? { pc: false } : {}), error: clean(answer?.error, 300) || "Your PC didn't answer." };
}
async function pcRevise(request, env, url) {
  const gate = await shellGate(request, env, url);
  if (!gate.email) return json({ ok: false, error: gate.why }, gate.status === 401 ? 401 : gate.status === 404 ? 404 : 403);
  if (request.headers.get("Origin") !== url.origin) return json({ ok: false, error: "That page isn't the HQ." }, 403);
  const body = await request.json().catch(() => ({}));
  const key = String(body.key || "");
  const note = changeText(body.note);
  if (!/^[a-f0-9]{16}$/.test(key) || note.length < 3) return json({ ok: false, error: "Send {key, note}: what to change, in a few words." }, 400);
  try {
    const res = await relayStub(env).fetch("https://relay/task", { method: "POST", body: JSON.stringify({ action: "revise", key, note, email: gate.email }) });
    return json(reviseAnswer(await res.json()));
  } catch {
    return json({ ok: false, pc: false, error: "The relay isn't reachable right now." }, 502);
  }
}

// A pick you approved goes to Discord, in its desk's room as that desk (picks you haven't reviewed never do).
async function approvedToDiscord(env, key, note, url) {
  if (!discordOn(env)) return false;
  const desk = await env.DB.prepare("SELECT id, name, grp, detail FROM agents WHERE detail LIKE ?").bind(`%"k":"${key}"%`).first();
  if (!desk) return false;
  const d = parseDetail(desk.detail);
  const it = [...(d.ask?.items || []), ...(d.list?.items || [])].find((x) => x?.k === key);
  if (!it) return false;
  const base = env.HQ_URL || url.origin;
  const lines = [`\u2705 **Approved:** ${plain(it.t, 160)}${it.s ? ` (${plain(it.s, 100)})` : ""}`];
  if (note) lines.push(`-# ${plain(note, 200)}`);
  return discordPost(env, { content: lines.join("\n"), url: `${base}/?agent=${encodeURIComponent(desk.id)}`, silent: true,
    components: [{ type: 1, components: [{ type: 2, style: 5, label: "Open", url: `${base}/?agent=${encodeURIComponent(desk.id)}` }] }] },
  { room: desk.grp, as: desk.name });
}

function relay(env, request, extra) {
  const headers = new Headers(request.headers);
  headers.delete("X-HQ-Role"); // only the Worker sets these
  headers.delete("X-HQ-Email");
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return relayStub(env).fetch(new Request(request.url, { method: "GET", headers }));
}

// ---------- auth ----------

function bearer(request) {
  const h = request.headers.get("Authorization") || "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() : "";
}

async function isViewer(request, env) {
  if (env.HQ_TOKEN && safeEqual(bearer(request), env.HQ_TOKEN)) return true; // scripts may read too
  return isPerson(request, env);
}

// logged in with the viewer password (the agent token doesn't count)
async function isPerson(request, env) {
  if (!env.VIEW_PASSWORD) return false;
  const cookie = readCookie(request, COOKIE);
  if (!cookie) return false;
  if (cookie.startsWith("v2.")) return !!(await deviceFor(request, env)); // a device session (see devices)
  if (await oldLoginsOff(env)) return false;
  return safeEqual(cookie, await viewerToken(env.VIEW_PASSWORD)); // a login from before device sessions
}

async function viewerToken(password) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(password), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode("agent-hq-viewer:v1")));
  let bin = "";
  for (const b of sig) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function readCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
}

// Constant-time string compare.
export function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a));
  const y = new TextEncoder().encode(String(b));
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

// ---------- helpers ----------

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extra,
    },
  });
}

export function clean(value, max = 140) {
  if (value === undefined || value === null) return "";
  return String(value)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function slug(value) {
  const s = String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return s || "agent";
}

export function folderName(cwd) {
  const parts = String(cwd || "").split(/[\\/]+/).filter(Boolean);
  return clean(parts[parts.length - 1] || "session", 40);
}

// "Bash: npm test", "Edit: src/index.js", or just the tool name
function describeTool(p) {
  const tool = clean(p.tool_name, 40) || "a tool";
  const target = p.tool_input ? toolTarget(p.tool_name, p.tool_input) : "";
  return clean(target ? `${tool}: ${target}` : tool, 130);
}

export function toolTarget(tool, input, max = 160) {
  if (!input || typeof input !== "object") return "";
  const pick = (...keys) => {
    for (const k of keys) if (typeof input[k] === "string" && input[k].trim()) return input[k];
    return "";
  };
  // Codex edits files with a patch: show the file names, not the patch
  const texts = Object.values(input).flatMap((v) => (Array.isArray(v) ? v : [v])).filter((v) => typeof v === "string");
  const files = texts.flatMap((v) => [...v.matchAll(/\*\*\* (?:Update|Add|Delete) File: ([^\r\n]+)/g)].map((m) => shortPath(m[1].trim())));
  if (files.length) return redact(clean([...new Set(files)].join(", "), max), max);
  // Codex may send a shell command as a list, like ["bash", "-lc", "npm test"]
  const command = () => pick("command", "cmd") || (Array.isArray(input.command)
    ? input.command.map(String).join(" ").replace(/^(?:\S*[\\/])?(?:bash|sh|zsh|pwsh|powershell)(?:\.exe)?\s+(?:-NoProfile\s+)?-(?:l?c|Command)\s+/i, "")
    : "");
  let t = "";
  switch (tool) {
    case "Bash": case "shell": case "exec_command": case "local_shell": case "run_shell_command": t = command(); break;
    case "Read": case "Edit": case "Write": case "MultiEdit": case "NotebookEdit": t = shortPath(pick("file_path", "notebook_path")); break;
    case "Glob": t = pick("pattern"); break;
    case "Grep": t = pick("pattern") + (input.path ? ` in ${shortPath(input.path)}` : ""); break;
    case "WebFetch": t = pick("url"); break;
    case "WebSearch": t = pick("query"); break;
    case "Task": case "Agent": t = pick("description"); break;
    default: t = pick("description", "file_path", "absolute_path", "path", "dir_path", "url", "query", "pattern") || command();
  }
  return redact(clean(t, max), max);
}

// Remote Control session ID -> the ID in its claude.ai/code URL ("cse_..." becomes "session_...")
export function remoteId(value) {
  const id = String(value || "").trim();
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(id)) return "";
  return id.replace(/^cse_/, "session_");
}

function shortPath(p) {
  const parts = String(p || "").split(/[\\/]+/).filter(Boolean);
  return parts.slice(-3).join("/");
}

// Hide things that look like secrets before they are stored.
function hideSecrets(text) {
  return String(text ?? "")
    .replace(/(bearer\s+)[A-Za-z0-9._~+\/=-]{6,}/gi, "$1[hidden]")
    .replace(/\b(setx|export|set)[ \t]+([A-Za-z0-9_]*(token|key|secret|password|passwd|pwd)[A-Za-z0-9_]*)([ \t]*=?[ \t]*)("[^"\n]*"|'[^'\n]*'|\S+)/gi, "$1 $2$4[hidden]")
    .replace(/((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)["']?[ \t]*[=:][ \t]*)("[^"\n]*"|'[^'\n]*'|\S+)/gi, "$1[hidden]")
    .replace(/\b(sk|ghp|gho|ghs|xai|xox[abp]|AKIA)[-_A-Za-z0-9]{10,}/g, "[hidden]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[hidden]");
}

export function redact(text, max = 160) {
  return clean(hideSecrets(text), max);
}

// Multi-line text for the terminal: keeps line breaks, drops colour codes and other control
// characters, hides secrets, and caps the length and number of lines.
export function block(value, max = 2000, maxLines = 60) {
  if (value === undefined || value === null) return "";
  const text = hideSecrets(
    String(value)
      .replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, "")
      .replace(/\r\n?/g, "\n")
      .replace(/\t/g, "  ")
      .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "")
  );
  let lines = text.split("\n").map((l) => l.replace(/\s+$/, ""));
  if (lines.length > maxLines) lines = [...lines.slice(0, maxLines), `... ${lines.length - maxLines} more lines`];
  const out = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return out.length > max ? `${out.slice(0, max)}...` : out;
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
