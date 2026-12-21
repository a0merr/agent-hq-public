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
//                            Viewer login only: the agent token can't change a limit. Passing one never stops a bot.
//   POST   /api/checkin?type=money  your P&L ledger's summary, from scripts/money.py (Bearer HQ_TOKEN)
//   POST   /api/checkin?type=read&what=status|waiting|summary|review|done|reports&id=..|report&n=..
//                            the same read-only views for scripts on the PC (scripts/chief.py, Bearer HQ_TOKEN):
//                            /api/checkin is the one path Cloudflare Access lets through. Nothing here writes.
//   GET    /api/money        that summary plus this month's API spending per bot (viewer cookie)
//   GET    /api/review       each bot's last 14 days: active days, runs, reports; Active / Light use / Quiet / New
//   GET    /api/summary      the morning summary: what needs you, missed runs, what ran overnight, new reports
//   POST   /api/summary/send sends it to your phone now (it also goes out by itself at SUMMARY_HOUR, see wrangler.jsonc)
//   GET    /api/tasks        your PC's "AgentHQ - ..." scheduled tasks; POST {action: run|restart|stop|log, name}
//                            runs, restarts or stops one, or reads the end of its log (secrets hidden on the PC)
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
import { alertPost, answerPost, briefPost, discordOn, doneUpdate, option, postDiscord, reply, talkOn, userOf, verifyDiscord } from "./discord.js";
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
      await missedWatch(env, Math.max(Date.now(), event.scheduledTime || 0)).catch((err) => console.error("missed runs", err));
      await outputWatch(env, Math.max(Date.now(), event.scheduledTime || 0)).catch((err) => console.error("empty output", err));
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
  const state = String(body.status ?? "").toLowerCase().trim();
  if (!STATUSES.includes(state)) return json({ error: `status must be one of: ${STATUSES.join(", ")}` }, 400);
  const name = clean(body.name ?? body.agent, 60);
  if (!name) return json({ error: "name is required." }, 400);

  const rec = {
    id: slug(body.id || name),
    name,
    grp: clean(body.group, 40) || "General",
    system: clean(body.system, 24) || "Bot",
    status: state,
    message: clean(body.message, 140),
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
  const res = await upsert(env.DB, rec, now, false, alertStates(env));
  if (res.alert) background(ctx, Promise.all([sendAlert(env, rec, url.origin), alertPush(env, rec, url.origin, now)]));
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
  return json({ error: "what= status, waiting, summary, review, done, reports (with id=) or report (with n=)" }, 400);
}

async function status(request, env) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to see the office." }, 401);
  const now = Date.now();
  if (Math.random() < 0.05) await cleanupSessions(env.DB, now, env);
  const [agents, events, limRows, overRows, boardRows] = await env.DB.batch([
    env.DB.prepare("SELECT id, name, grp, system, status, message, updated_at, detail FROM agents ORDER BY grp, name"),
    env.DB.prepare("SELECT agent_id, name, status, message, ts FROM events ORDER BY id DESC LIMIT 60"),
    env.DB.prepare("SELECT agent_id, daily_usd FROM limits"),
    env.DB.prepare("SELECT k, v FROM meta WHERE k LIKE ?").bind(limitKey("%", dayKey(now))),
    env.DB.prepare("SELECT k, v FROM meta WHERE k LIKE 'board:%'"),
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
  return json({ waiting, missed, empty, now });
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
  return { result: changed ? "changed" : "updated", alert, same };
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
const moneyBet = (b) => ({ system: clean(b?.system, 40), market: clean(b?.market, 120), side: clean(b?.side, 12),
  price: numOrNull(b?.price), stake: cents(b?.stake), status: clean(b?.status, 10), pnl: numOrNull(b?.pnl) === null ? null : cents(b.pnl),
  date: clean(b?.date, 10) });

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

// POST /api/checkin?type=report  {name or id, title, body}  a run's full report (Markdown)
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
  const row = await env.DB.prepare("INSERT INTO reports (agent_id, ts, title, body) VALUES (?, ?, ?, ?) RETURNING id")
    .bind(a, now, title, text).first();
  await env.DB.batch([
    // the card's Report button links to the newest report
    env.DB.prepare("UPDATE agents SET detail = json_set(detail, '$.lastReport', json(?)) WHERE id = ?")
      .bind(JSON.stringify({ id: row.id, t: now, title }), a),
    env.DB.prepare("DELETE FROM reports WHERE agent_id = ? AND id < (SELECT id FROM reports WHERE agent_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)")
      .bind(a, a, REPORTS_KEPT - 1),
  ]);
  // Chief's briefs (and its weekly review) go to Discord too
  if (a === "chief" && discordOn(env)) {
    background(ctx, postDiscord(env, briefPost(title, briefText(text), `${env.HQ_URL || url.origin}/?tab=chief`)));
  }
  return json({ ok: true, id: row.id });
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
    if (row.device === DISCORD_DEVICE) { // asked from Discord: the answer goes back there
      background(ctx, postDiscord(env, answerPost(row.q.replace(DISCORD_NOTE, ""), text, `${env.HQ_URL || url.origin}/?tab=chief`)));
    }
    if (!isQuiet(await quietSettings(env), now, zone)) {
      const first = text.split("\n").find((l) => l.trim()) || "";
      background(ctx, pushMessage(env, { title: "Chief answered", body: clip(`${clean(row.q, 80)}: ${clean(first, 120)}`, 180),
        url: "/?tab=chief", tag: `chief-${id}` }, url.origin));
    }
    return json({ ok: true });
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
    await postDiscord(env, { content: `\u{1F319} **While alerts were quiet: ${plural(n, "thing")} ${n === 1 ? "needs" : "need"} you**\n${body}`,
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
  return { online: !!p.pc, seen: Number(p.seen) || null };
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

// GET /api/pc: {on, online, seen} for the page's "PC offline" warning
async function pcRoute(request, env) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to see the office." }, 401);
  if (!shellOn(env)) return json({ on: false });
  try {
    return json({ on: true, ...(await pcPresence(env)), bots: await pcBots(env) });
  } catch {
    return json({ on: true, online: false, seen: null, bots: null, error: "The relay isn't reachable right now." });
  }
}

// Called by the cron: one phone alert when your PC has been offline for PC_OFFLINE_HOURS (3 by default,
// "off" for none), once per time it goes offline, and not in quiet hours (it comes after them instead).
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
  if (now - p.seen < hours * 3600_000) return "not long";
  const told = await env.DB.prepare("SELECT v FROM meta WHERE k = 'pc_alerted'").first();
  if (Number(told?.v) === p.seen) return "already told";
  const tz = env.HQ_TZ || "America/New_York";
  if (isQuiet(await quietSettings(env), now, tz)) return "quiet";
  const day = (t) => localTime(t, tz, { year: "numeric", month: "numeric", day: "numeric" });
  const since = localTime(p.seen, tz, day(p.seen) === day(now)
    ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", hour: "numeric", minute: "2-digit" });
  const gone = Math.floor((now - p.seen) / 3600_000);
  const bots = await pcBots(env);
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
  await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('pc_alerted', ?)").bind(String(p.seen)).run();
  return `sent to ${sent}`;
}

// The run a scheduled bot said was next (its check-in's next_run), if it came and went with no
// check-in: 30 minutes' grace, and never while the bot is working. The page uses the same rule.
const MISSED_GRACE_MS = 30 * 60_000;
export function missedRun(a, detail, now, env = {}) {
  const next = Number(detail?.nextRun);
  return next > 0 && now > next + MISSED_GRACE_MS && a.updated_at < next && liveState(a, now, env) !== "working" ? next : 0;
}

// A scheduled bot missed a run while your PC is on, so the bot itself probably stopped (pcWatch covers
// a PC that's off or asleep). One phone alert per missed run, held through quiet hours, and only once
// the PC has been back 30 minutes, so bots catching up after it wakes aren't flagged.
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
  const missed = agentRows.results.map((a) => ({ a, next: missedRun(a, parseDetail(a.detail), now, env) }))
    .filter((m) => m.next && parseDetail(m.a.detail).kind !== "subagent" && told.get(m.a.id) !== m.next);
  if (!missed.length) return "none";
  const tz = env.HQ_TZ || "America/New_York";
  if (isQuiet(await quietSettings(env), now, tz)) return "quiet";
  const at = (t) => localTime(t, tz, { hour: "numeric", minute: "2-digit" });
  const one = missed.length === 1 ? missed[0] : null;
  const sent = await pushMessage(env, {
    title: one ? `${one.a.name} missed its ${at(one.next)} run` : `${missed.length} bots missed a run`,
    body: (one ? "" : `${missed.map((m) => m.a.name).join(", ")}. `)
      + "Your PC is on, so it has probably stopped. Tap to restart it from your phone.",
    url: one ? `/approve.html?agent=${encodeURIComponent(one.a.id)}` : "/approve.html", // Restart from the approval page
    tag: "missed",
  }, env.HQ_URL || "https://agent-hq.example");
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
// It is kept by desk id, so it outlives the desk. Passing it never stops a bot: you get one phone alert
// per bot per day, a line in its terminal, an Inbox item and a line in the next morning summary.
// DAILY_LIMIT_USD (off unless set) is the limit for desks that have none of their own.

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
  if (raw === null || raw === "" || raw === undefined) {
    await env.DB.batch([env.DB.prepare("DELETE FROM limits WHERE agent_id = ?").bind(id), clearToday]);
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
  ]);
  return json({ ok: true, limit: value });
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
    passed.push({ id: r.id, name, spent, limit });
    await addLog(env.DB, [{ a: r.id, k: "note", t: `Passed today's ${usd(limit)} limit: ${usd(spent)} at API prices. It keeps running.` }], now);
    await pushMessage(env, {
      title: clean(`${name} passed its daily limit`, 80),
      body: clean(`${usd(spent)} today at API prices (limit ${usd(limit)}). It keeps running: stop it from its session if you want.`, 180),
      url: `/?agent=${encodeURIComponent(r.id)}`,
      tag: `limit-${r.id}`,
    }, origin).catch((err) => console.error("limit push", err));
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
    env.DB.prepare("SELECT id, agent_id, ts, title FROM reports WHERE ts >= ? ORDER BY id DESC LIMIT 20").bind(since),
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
  const missed = agents.filter((a) => missedRun(a, a.detail, now, env)).map((a) => `- **${a.name}** missed its ${when(Number(a.detail.nextRun))} run. It catches up the next time you log on.`);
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

  const reports = reportRows.results.filter((r) => byId.has(r.agent_id)).map((r) => ({
    id: r.id, agentId: r.agent_id, name: byId.get(r.agent_id).name, title: r.title, ts: r.ts,
  }));

  const day = localTime(now, tz, { weekday: "long", month: "long", day: "numeric" });
  const sinceText = localTime(since, tz, { weekday: "short", hour: "numeric", minute: "2-digit" });
  const sections = [];
  if (needs.length) sections.push({ heading: "Needs you", lines: needs });
  if (missed.length) sections.push({ heading: "Missed runs", lines: missed });
  if (empty.length) sections.push({ heading: "Running but producing nothing", lines: empty });
  if (overLimit.length) sections.push({ heading: "Spending limits", lines: overLimit });
  sections.push({ heading: `Since ${sinceText}`, lines: overnight.length ? overnight : ["- No bot finished a run."] });
  if (reports.length) {
    sections.push({ heading: "New reports", lines: reports.map((r) => `- **${r.name}**: ${clean(r.title, 120)} (${when(r.ts)})`) });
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
  const headline = needs.length || missed.length || empty.length
    ? [needs.length ? `${needs.length} need${needs.length === 1 ? "s" : ""} you` : "", missed.length ? plural(missed.length, "missed run") : "",
      empty.length ? `${empty.length} producing nothing` : ""].filter(Boolean).join(", ")
    : `All quiet: ${plural(healthy, "bot")} healthy`;
  const counts = { needs: needs.length, missed: missed.length, empty: empty.length, ran: overnight.length, reports: reports.length, agents: agents.length, overLimit: overLimit.length };
  // names for the phone: who's waiting, who broke, who missed a run
  const names = {
    waiting: needy.filter((a) => a.state === "needs_approval").map((a) => a.name),
    errors: needy.filter((a) => a.state === "error").map((a) => a.name),
    missed: missed.map((l) => (l.match(/\*\*(.+?)\*\*/) || [])[1]).filter(Boolean),
    empty: empty.map((l) => (l.match(/\*\*(.+?)\*\*/) || [])[1]).filter(Boolean),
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
  return postDiscord(env, alertPost(rec, `${env.HQ_URL || origin}${deskPath(rec)}`, { canSeen: !acts }));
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
  if (userOf(i) !== String(env.DISCORD_USER_ID)) return json(reply("This bot only answers its owner."));
  await ensureSchema(env.DB);
  const now = Date.now();
  const base = env.HQ_URL || url.origin;
  if (i.type === 2) {
    const cmd = String(i.data?.name || "");
    if (cmd === "status") return json(reply(await statusText(env, now, base)));
    if (cmd === "ask") {
      const q = hideSecrets(String(option(i, "question") ?? "").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "")).trim().slice(0, ASK_MAX);
      if (!q) return json(reply("Type a question after /ask."));
      const queued = await queueAsk(env, DISCORD_NOTE + q, DISCORD_DEVICE, "", now);
      if (queued.error) return json(reply(queued.error));
      background(ctx, startChief(env)); // Discord wants an answer within 3 seconds; the PC can take one or two
      return json(reply(`\u{1F4AC} Asked Chief: ${q.slice(0, 300)}\n-# Its answer comes here, usually within a few minutes while your PC is on.`, { only: false }));
    }
    return json(reply("I don't know that command."));
  }
  if (i.type === 3) {
    const m = /^(seen|snooze|why):([a-z0-9][a-z0-9-]{0,63})$/.exec(String(i.data?.custom_id || ""));
    if (!m) return json(reply("That button doesn't do anything any more."));
    const [, act, id] = m;
    const a = await env.DB.prepare("SELECT id, name, grp, system, status, message, updated_at, detail FROM agents WHERE id = ?").bind(id).first();
    if (!a) return json(reply("That desk isn't in the office any more."));
    const detail = parseDetail(a.detail);
    if (act === "seen") {
      if ([...(detail.ask?.items || []), ...(detail.list?.items || [])].some((it) => it?.a)) return json(reply("It lists things to approve or mark: open it in the HQ."));
      const res = await seenDesk(env, id, now, "You marked this seen from Discord");
      return json(res.error ? reply(res.error) : doneUpdate(i.message, res.status === "idle" ? "Marked seen" : "It isn't waiting on you any more"));
    }
    if (act === "snooze") {
      const res = await snoozeDesk(env, { ...a, detail }, "hour", now, "You snoozed this from Discord.");
      return json(res.error ? reply(res.error) : doneUpdate(i.message, `Snoozed for an hour: it comes back at ${localTime(res.snooze.until, env.HQ_TZ || zone, { hour: "numeric", minute: "2-digit" })}`));
    }
    // why: the same question as the card's "Why did it fail?" (the HQ writes it); one open question a bot
    const mine = await env.DB.prepare("SELECT id FROM chief_asks WHERE agent_id = ? AND status IN ('waiting', 'working')").bind(id).first();
    if (mine) return json(doneUpdate(i.message, "Chief is already looking into it"));
    const queued = await queueAsk(env, whyQuestion(a, "error", now), DISCORD_DEVICE, id, now);
    if (queued.error) return json(reply(queued.error));
    background(ctx, startChief(env));
    return json(doneUpdate(i.message, "Asked Chief why. Its answer comes here."));
  }
  return json(reply("Nothing to do."));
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

// /status: what's waiting on you, what stopped with an error, what's working.
async function statusText(env, now, base) {
  const rows = (await env.DB.prepare("SELECT id, name, system, status, message, updated_at, detail FROM agents ORDER BY name").all()).results;
  const by = { needs_approval: [], error: [], working: [] };
  for (const a of rows) {
    if (parseDetail(a.detail).kind === "subagent") continue;
    const st = liveState(a, now, env);
    if (by[st]) by[st].push(a);
  }
  const line = (a) => `\u2022 ${plainLine(a.name, 60)}${a.message ? `: ${plainLine(a.message, 120)}` : ""}`;
  const out = [`**Agent HQ** \u00b7 ${by.needs_approval.length} waiting on you \u00b7 ${by.error.length} stopped \u00b7 ${by.working.length} working`];
  if (by.needs_approval.length) out.push("\u{1F7E0} **Waiting on you**", ...by.needs_approval.slice(0, 10).map(line));
  if (by.error.length) out.push("\u{1F534} **Stopped with an error**", ...by.error.slice(0, 10).map(line));
  if (by.working.length) out.push(`\u{1F535} **Working:** ${by.working.slice(0, 15).map((a) => plainLine(a.name, 40)).join(", ")}`);
  if (!by.needs_approval.length && !by.error.length) out.push("Nothing needs you right now.");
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
    if (!["run", "restart", "stop", "log"].includes(action) || !/^AgentHQ - [\w .&()'-]{1,80}$/.test(name)) {
      return json({ ok: false, error: "Send {action: run|restart|stop|log, name: 'AgentHQ - ...'}." }, 400);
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
      if (action === "pick") await dropItem(env, key, answer.note || (decision === "approve" ? "Approved from the HQ" : "Declined from the HQ"));
      else if (action === "draft") await dropItem(env, key, answer.note || "Draft started from the HQ", "Nothing left to draft");
      else await dropItem(env, key, answer.note || "Marked applied from the HQ", "Nothing left to mark");
    }
    return json(answer);
  } catch {
    return json({ ok: false, pc: false, error: "The relay isn't reachable right now." }, 502);
  }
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
