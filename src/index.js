// Agent HQ — Cloudflare Worker
// Agents POST check-ins here; the 3D office page reads them back.
//
//   POST   /api/checkin      agent check-in (Bearer HQ_TOKEN). Accepts a Claude Code
//                            hook payload or a plain {name, group, status, message}.
//   GET    /api/status       all agents + recent activity (viewer cookie or Bearer HQ_TOKEN)
//   DELETE /api/agents/:id   remove a desk (Bearer HQ_TOKEN or viewer cookie)
//   POST   /api/log          terminal lines from a bot (Bearer HQ_TOKEN): {name or id, lines: [{k, t}]}
//   GET    /api/log/:id      one agent's terminal lines (viewer cookie); ?after=<line id> for new ones only
//   POST   /api/checkin?type=log|report  the same terminal lines, or a run's full report (Bearer HQ_TOKEN).
//                            Bots on your PC use these: /api/checkin is the one path Cloudflare Access lets through.
//   GET    /api/reports/:id  an agent's last 10 reports (titles); GET /api/report/:n one report (viewer cookie)
//   GET    /api/push/key | POST /api/push/subscribe | /unsubscribe | /test   phone alerts (viewer cookie)
//   GET    /api/push/latest  what the newest phone alert says (the service worker shows it)
//   POST   /api/login        {password} -> sets the viewer cookie
//   POST   /api/logout       clears the viewer cookie
//   GET    /api/health       {ok: true}
//   GET    /api/checkin      WebSocket from scripts/hq_shell.py on your PC (Bearer SHELL_TOKEN)
//   GET    /api/shell/status can this browser open PowerShell, and is the PC connected?
//   GET    /api/shell/connect WebSocket from the page's PowerShell panel (Access login + viewer cookie)
//   POST   /api/checkin?type=otlp  Claude Code's (or Gemini CLI's) OpenTelemetry metrics as OTLP/JSON:
//                            only token and cost counters are kept, by session (scripts/enable-usage.ps1)
//   GET    /api/usage?days=1 runs, tokens and estimated cost per bot (today in HQ_TZ, or the last N days)
//   GET    /api/review       each bot's last 14 days: active days, runs, reports; Active / Light use / Quiet / New
//   GET    /api/summary      the morning summary: what needs you, missed runs, what ran overnight, new reports
//   POST   /api/summary/send sends it to your phone now (it also goes out by itself at SUMMARY_HOUR, see wrangler.jsonc)
//   GET    /api/tasks        your PC's "AgentHQ - ..." scheduled tasks; POST {action: run|stop, name}
//                            runs or stops one (same login checks as PowerShell; the PC only touches its own tasks)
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
// Alerts: set the DISCORD_WEBHOOK secret and the Worker posts to that Discord channel whenever an
// agent changes to one of ALERT_ON (default: needs_approval, error), at most once a minute per agent.

import { accessLogin } from "./shell.js";
export { ShellRelay } from "./shell.js";

export const STATUSES = ["working", "needs_approval", "answered", "error", "idle"];

const COOKIE = "hq_session";
const HOOK_THROTTLE_MS = 3_000; // identical hook updates are written at most every 3 s
const KEEP_STEPS = 15; // recent steps kept per agent
const KEEP_EVENTS = 500;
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

      // PowerShell relay (src/shell.js). The PC dials in on /api/checkin, which skips Access.
      if (pathname === "/api/checkin" && isUpgrade(request)) return await shellPc(request, env);
      if (pathname === "/api/shell/connect") return await shellPage(request, env, url);
      if (pathname === "/api/shell/status" && method === "GET") return await shellStatus(request, env, url);
      if (pathname === "/api/tasks" && (method === "GET" || method === "POST")) return await pcTasks(request, env, url);
      if (!pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
      if (!env.DB) return json({ error: "D1 binding DB is missing. Check wrangler.jsonc." }, 500);
      zone = env.HQ_TZ || zone;
      await ensureSchema(env.DB);

      if (pathname === "/api/checkin" && method === "POST") return await checkin(request, env, url, ctx);
      if (pathname === "/api/status" && method === "GET") return await status(request, env);
      if (pathname === "/api/login" && method === "POST") return await login(request, env);
      if (pathname === "/api/logout" && method === "POST") return logout();

      const del = pathname.match(/^\/api\/agents\/([a-z0-9-]{1,64})$/);
      if (del && method === "DELETE") return await removeAgent(request, env, del[1]);

      if (pathname === "/api/log" && method === "POST") return await writeLog(request, env);
      const rlist = pathname.match(/^\/api\/reports\/([a-z0-9-]{1,64})$/);
      if (rlist && method === "GET") return await listReports(request, env, rlist[1]);
      const rone = pathname.match(/^\/api\/report\/(\d{1,12})$/);
      if (rone && method === "GET") return await readReport(request, env, Number(rone[1]));
      if (pathname === "/api/push/key" && method === "GET") return await pushKey(request, env);
      if (pathname === "/api/push/latest" && method === "GET") return await pushLatest(request, env);
      if (pathname === "/api/push/subscribe" && method === "POST") return await pushSubscribe(request, env, url);
      if (pathname === "/api/push/unsubscribe" && method === "POST") return await pushUnsubscribe(request, env, url);
      if (pathname === "/api/push/test" && method === "POST") return await pushTest(request, env, url, ctx);
      if (pathname === "/api/summary" && method === "GET") return await summaryRoute(request, env);
      if (pathname === "/api/usage" && method === "GET") return await usageRoute(request, env, url);
      if (pathname === "/api/review" && method === "GET") return await reviewRoute(request, env);
      if (pathname === "/api/summary/send" && method === "POST") return await summarySend(request, env, url);
      const log = pathname.match(/^\/api\/log\/([a-z0-9-]{1,64})$/);
      if (log && method === "GET") return await readLog(request, env, log[1], url);

      return json({ error: "Not found" }, 404);
    } catch (err) {
      console.error(err);
      return json({ error: "Server error" }, 500);
    }
  },

  // the cron in wrangler.jsonc: sends the morning summary to your phone once a day
  // and, every hour, sweeps away sessions that closed without saying so
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      if (env.DB) {
        await ensureSchema(env.DB).then(() => cleanupSessions(env.DB, Date.now(), env)).catch((err) => console.error("session sweep", err));
      }
      return morningSummary(env, event.scheduledTime).catch((err) => console.error("morning summary", err));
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
  await backfillActivity(db);
  schemaReady = true;
}

// Daily activity starts now, but the events table already holds recent status changes: count those once.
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
  if (!env.HQ_TOKEN) return json({ error: "Set the HQ_TOKEN secret first." }, 500);
  if (!safeEqual(bearer(request), env.HQ_TOKEN)) return json({ error: "Bad or missing token." }, 401);
  const type = url.searchParams.get("type");
  if (type === "log") return writeLog(request, env);
  if (type === "report") return writeReport(request, env);
  if (type === "otlp") return writeOtlp(request, env);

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
    if (res.alert) background(ctx, Promise.all([sendAlert(env, rec, url.origin), sendPush(env, rec, url.origin)]));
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
  };
  // scheduled bots say when they run next; Check-up flags the bot if that run doesn't happen
  const next = Number(body.next_run);
  if (Number.isFinite(next) && next > now - 3600_000 && next < now + 40 * 86400_000) {
    rec.info.nextRun = Math.round(next);
    rec.info.schedule = clean(body.schedule, 60) || undefined;
  }
  const res = await upsert(env.DB, rec, now, false, alertStates(env));
  if (res.alert) background(ctx, Promise.all([sendAlert(env, rec, url.origin), sendPush(env, rec, url.origin)]));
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
const STATUS_TEXT = { working: "Working", needs_approval: "Needs approval", answered: "Done", error: "Error", idle: "Idle" };

async function status(request, env) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to see the office." }, 401);
  const now = Date.now();
  if (Math.random() < 0.05) await cleanupSessions(env.DB, now, env);
  const [agents, events] = await env.DB.batch([
    env.DB.prepare("SELECT id, name, grp, system, status, message, updated_at, detail FROM agents ORDER BY grp, name"),
    env.DB.prepare("SELECT agent_id, name, status, message, ts FROM events ORDER BY id DESC LIMIT 60"),
  ]);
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

async function login(request, env) {
  if (!env.VIEW_PASSWORD) return json({ error: "Set the VIEW_PASSWORD secret first." }, 500);
  let password = "";
  try {
    password = String((await request.json()).password ?? "");
  } catch {
    /* fall through to the mismatch below */
  }
  if (!safeEqual(password, env.VIEW_PASSWORD)) {
    await new Promise((r) => setTimeout(r, 600)); // slow down guessing
    return json({ error: "That password doesn't match." }, 401);
  }
  const token = await viewerToken(env.VIEW_PASSWORD);
  return json({ ok: true }, 200, {
    "Set-Cookie": `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000`,
  });
}

function logout() {
  return json({ ok: true }, 200, {
    "Set-Cookie": `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`,
  });
}

// ---------- data ----------

async function upsert(db, r, now, throttle, alertOn = new Set()) {
  const prev = await db.prepare("SELECT status, message, updated_at, detail FROM agents WHERE id = ?").bind(r.id).first();
  const changed = !prev || prev.status !== r.status;
  const same = !!prev && !changed && prev.message === r.message;
  // detail: newest facts win, earlier ones (folder, session) are kept; steps is a short history
  const old = parseDetail(prev?.detail);
  const newFact = Object.entries(r.info || {}).some(([k, v]) => v && typeof v === "string" && old[k] !== v);
  if (throttle && same && !newFact && now - prev.updated_at < HOOK_THROTTLE_MS) return { result: "throttled", alert: false, same };

  if (r.clientTs && old.clientTs && r.clientTs < old.clientTs) return { result: "stale", alert: false };
  const detail = { ...old };
  if (r.clientTs) detail.clientTs = r.clientTs;
  for (const [k, v] of Object.entries(r.info || {})) if (v) detail[k] = v;
  if (r.info && "target" in r.info && !r.info.target) delete detail.target;
  if (r.info && "note" in r.info && !r.info.note) delete detail.note; // a check-in without a note clears the old one
  for (const k of r.clear || []) delete detail[k];
  const steps = Array.isArray(old.steps) ? old.steps : [];
  if (changed || !steps.length || steps[0].m !== r.message) steps.unshift({ t: now, s: r.status, m: r.message });
  detail.steps = steps.slice(0, KEEP_STEPS);
  if (r.addTask && r.addTask.desc) {
    const recent = (Array.isArray(old.tasks) ? old.tasks : []).filter((t) => now - t.t < 5 * 60_000);
    detail.tasks = [...recent, r.addTask].slice(-5);
  }
  const last = old.alert;
  const alert = changed && alertOn.has(r.status) && !(last && last.s === r.status && now - last.t < ALERT_COOLDOWN_MS);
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
  await db.batch(stmts);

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

const REPORTS_KEPT = 10;

// POST /api/checkin?type=report  {name or id, title, body}  a run's full report (Markdown)
async function writeReport(request, env) {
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
  return json({ ok: true, id: row.id });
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

// Sends one alert to every subscribed phone or browser. Returns how many push services accepted it.
export async function sendPush(env, rec, origin) {
  const [, verb] = ALERT_TEXT[rec.status] ?? ["", rec.status === "test" ? "says hi" : rec.status];
  return pushMessage(env, {
    title: clean(`${rec.name} ${verb}`, 80),
    body: clean(rec.message, 180),
    url: rec.id ? `/?agent=${encodeURIComponent(rec.id)}` : "/",
    tag: rec.id || "hq",
  }, origin);
}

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
async function writeOtlp(request, env) {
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
  if (Math.random() < 0.02) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM otel_last WHERE ts < ?").bind(now - 7 * 86_400_000),
      env.DB.prepare("DELETE FROM sessions WHERE ts < ?").bind(now - 90 * 86_400_000),
    ]);
  }
  return json({}); // an empty ExportMetricsServiceResponse = accepted
}

const TOKEN_KINDS = ["input", "output", "cacheRead", "cacheCreation"];

export async function usageReport(env, days = 1, now = Date.now()) {
  const keys = lastDays(days, now);
  const marks = keys.map(() => "?").join(",");
  const [agentRows, actRows, tokRows] = await env.DB.batch([
    env.DB.prepare("SELECT id, name, grp, system, detail FROM agents"),
    env.DB.prepare(`SELECT agent_id, SUM(runs) AS runs FROM activity WHERE day IN (${marks}) GROUP BY agent_id`).bind(...keys),
    env.DB.prepare(
      `SELECT COALESCE(s.agent_id, '') AS agent_id, t.kind, SUM(t.amount) AS amount
       FROM token_usage t LEFT JOIN sessions s ON s.session_id = t.session_id
       WHERE t.day IN (${marks}) GROUP BY COALESCE(s.agent_id, ''), t.kind`
    ).bind(...keys),
  ]);
  const agents = new Map(agentRows.results.map((a) => [a.id, a]));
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
    .map(({ sub, ...r }) => ({ ...r, cost: Math.round(r.cost * 10000) / 10000 }))
    .sort((a, b) => b.total - a.total || b.runs - a.runs || a.name.localeCompare(b.name));
  const total = list.reduce((t, r) => ({ runs: t.runs + r.runs, total: t.total + r.total, cost: t.cost + r.cost }), { runs: 0, total: 0, cost: 0 });
  total.cost = Math.round(total.cost * 10000) / 10000;
  const tracking = await env.DB.prepare("SELECT COUNT(*) AS n FROM token_usage").first();
  return { days, from: keys.at(-1), to: keys[0], tz: zone, rows: list, total, kinds: TOKEN_KINDS, tokensOn: (tracking?.n ?? 0) > 0 };
}

async function usageRoute(request, env, url) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to see the office." }, 401);
  const days = Math.min(30, Math.max(1, Math.floor(Number(url.searchParams.get("days")) || 1)));
  return json(await usageReport(env, days));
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

async function reviewRoute(request, env) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to see the office." }, 401);
  return json(await botReview(env));
}

// ---------- morning summary ----------
// What needs you, missed runs, what ran since yesterday evening, and new reports.
// GET /api/summary builds it now; the cron sends it to your phone at SUMMARY_HOUR (your time zone, HQ_TZ).

function localParts(ts, tz) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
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

  const needs = agents.filter((a) => a.state === "needs_approval" || a.state === "error")
    .map((a) => `- **${a.name}** ${a.state === "error" ? "hit an error" : "is waiting for your approval"}${msg(a.message)}`);

  // same rule as the page: the next run came and went (30 min grace) with no check-in
  const missed = agents.filter((a) => {
    const next = Number(a.detail.nextRun);
    return next > 0 && now > next + 30 * 60_000 && a.updated_at < next && a.state !== "working";
  }).map((a) => `- **${a.name}** missed its ${when(Number(a.detail.nextRun))} run. It catches up the next time you log on.`);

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

  const reports = reportRows.results.filter((r) => byId.has(r.agent_id)).map((r) => ({
    id: r.id, agentId: r.agent_id, name: byId.get(r.agent_id).name, title: r.title, ts: r.ts,
  }));

  const day = localTime(now, tz, { weekday: "long", month: "long", day: "numeric" });
  const sinceText = localTime(since, tz, { weekday: "short", hour: "numeric", minute: "2-digit" });
  const sections = [];
  if (needs.length) sections.push({ heading: "Needs you", lines: needs });
  if (missed.length) sections.push({ heading: "Missed runs", lines: missed });
  sections.push({ heading: `Since ${sinceText}`, lines: overnight.length ? overnight : ["- No bot finished a run."] });
  if (reports.length) {
    sections.push({ heading: "New reports", lines: reports.map((r) => `- **${r.name}**: ${clean(r.title, 120)} (${when(r.ts)})`) });
  }
  // once a week (REVIEW_DAY, Friday by default): the 14-day bot review
  if (localTime(now, tz, { weekday: "long" }) === (env.REVIEW_DAY || "Friday")) {
    zone = tz;
    const rv = await botReview(env, now);
    const c = rv.counts;
    sections.push({ heading: "Weekly bot review", lines: [
      `- Last 14 days: ${c.active} active, ${c.light} light use, ${c.quiet} quiet, ${c.new} new.`,
      ...rv.bots.filter((b) => b.label === "quiet").map((b) => `- **${b.name}** hasn't done anything for two weeks. Still needed? Its card has Remove from office.`),
    ] });
  }
  const healthy = agents.length - needs.length;
  const headline = needs.length || missed.length
    ? [needs.length ? `${needs.length} need${needs.length === 1 ? "s" : ""} you` : "", missed.length ? plural(missed.length, "missed run") : ""].filter(Boolean).join(", ")
    : `All quiet: ${plural(healthy, "bot")} healthy`;
  const counts = { needs: needs.length, missed: missed.length, ran: overnight.length, reports: reports.length, agents: agents.length };
  const markdown = [`# Morning summary, ${day}`, "", `${headline}.`, ""]
    .concat(...sections.map((x) => [`## ${x.heading}`, ...x.lines, ""])).join("\n");
  return { title: `Morning summary, ${day}`, headline, day, since, now, counts, sections, reports, markdown };
}

async function summaryRoute(request, env) {
  if (!(await isViewer(request, env))) return json({ error: "Log in to read the summary." }, 401);
  return json(await buildSummary(env));
}

const summaryPush = (sum) => ({
  title: "Morning summary",
  body: clean([`${sum.headline}.`, sum.counts.ran ? `${plural(sum.counts.ran, "bot")} ran overnight.` : "",
    sum.counts.reports ? `${plural(sum.counts.reports, "new report")}.` : ""].filter(Boolean).join(" "), 180),
  url: "/?summary=1",
});

async function summarySend(request, env, url) {
  const denied = await personOnly(request, env, url);
  if (denied) return denied;
  if (!env.VAPID_PUBLIC || !env.VAPID_PRIVATE) return json({ error: "Phone alerts aren't set up yet: run scripts/new-push-keys.ps1." }, 503);
  const sent = await pushMessage(env, { ...summaryPush(await buildSummary(env)), tag: "summary" }, url.origin);
  return json({ ok: true, sent });
}

// Called every hour by the cron; sends once a day, in the hour SUMMARY_HOUR of HQ_TZ.
export async function morningSummary(env, now = Date.now()) {
  if (String(env.SUMMARY_HOUR ?? "8").toLowerCase() === "off" || !env.DB) return "off";
  const tz = env.HQ_TZ || "America/New_York";
  zone = tz;
  const p = localParts(now, tz);
  if (Number(p.hour) !== num(env.SUMMARY_HOUR, 8)) return "not now";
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

const ALERT_TEXT = {
  needs_approval: ["\u{1F7E0}", "needs your approval"],
  error: ["\u{1F534}", "hit an error"],
  answered: ["\u{1F7E2}", "finished"],
  working: ["\u{1F535}", "started working"],
  idle: ["\u26AA", "went idle"],
};

export async function sendAlert(env, rec, origin) {
  const hook = String(env.DISCORD_WEBHOOK || "");
  if (!/^https:\/\/(discord\.com|discordapp\.com|canary\.discord\.com|ptb\.discord\.com)\/api\/webhooks\//.test(hook)) return false;
  const [icon, verb] = ALERT_TEXT[rec.status] ?? ["\u2022", rec.status];
  const lines = [`${icon} **${rec.name}** ${verb}`];
  if (rec.message) lines.push(rec.message);
  lines.push(`${rec.grp} \u00b7 ${rec.system} \u00b7 ${origin}`);
  const res = await fetch(hook, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // allowed_mentions: none, so an agent name can never ping @everyone
    body: JSON.stringify({ username: "Agent HQ", content: lines.join("\n").slice(0, 1900), allowed_mentions: { parse: [] } }),
  });
  return res.ok;
}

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

// What the office shows: stored status, adjusted for how long it has been quiet.
export function liveState(a, now, env = {}) {
  const min = 60_000;
  const age = now - a.updated_at;
  const workingStale = num(env.WORKING_STALE_MIN, 15) * min;
  const answeredIdle = num(env.ANSWERED_IDLE_MIN, 30) * min;
  const sticky = num(env.STICKY_HOURS, 12) * 60 * min;
  if (a.status === "working" && age > workingStale) return "no_update";
  if (a.status === "answered" && age > answeredIdle) return "idle";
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
  return { email: login.email };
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
  return json({ ok: true, email: gate.email, pc });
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
    if (!["run", "stop"].includes(action) || !/^AgentHQ - [\w .&()'-]{1,80}$/.test(name)) {
      return json({ ok: false, error: "Send {action: run|stop, name: 'AgentHQ - ...'}." }, 400);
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
  return !!cookie && safeEqual(cookie, await viewerToken(env.VIEW_PASSWORD));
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
