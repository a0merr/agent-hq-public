// Smoke test for the Worker without Cloudflare: runs src/index.js against an
// in-memory SQLite database that mimics the D1 API.
// Run:  node test/smoke.mjs   (Node 22.13+; uses the built-in node:sqlite)
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { liveState, slug, folderName, safeEqual, redact, toolTarget, sendAlert, _resetSchemaForTests } from "../src/index.js";

class Stmt {
  constructor(db, sql) { this.db = db; this.sql = sql; this.args = []; }
  bind(...args) { this.args = args; return this; }
  async first() { return this.db.prepare(this.sql).get(...this.args) ?? null; }
  async all() { return { results: this.db.prepare(this.sql).all(...this.args) }; }
  async run() { const r = this.db.prepare(this.sql).run(...this.args); return { meta: { changes: Number(r.changes) } }; }
  async exec() { return /^\s*(SELECT|WITH)/i.test(this.sql) ? this.all() : this.run(); }
}
class D1 {
  constructor() { this.db = new DatabaseSync(":memory:"); }
  prepare(sql) { return new Stmt(this.db, sql); }
  async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.exec()); return out; }
}

const env = { DB: new D1(), HQ_TOKEN: "agent-secret", VIEW_PASSWORD: "view-secret", HQ_TITLE: "Test HQ" };
const base = "https://hq.example.workers.dev";
const call = (path, init = {}) => worker.fetch(new Request(base + path, init), env);
const auth = { Authorization: "Bearer agent-secret", "Content-Type": "application/json" };

// health
assert.equal((await call("/api/health")).status, 200);

// check-in needs the token
let r = await call("/api/checkin", { method: "POST", body: "{}" });
assert.equal(r.status, 401);
r = await call("/api/checkin", { method: "POST", headers: { ...auth, Authorization: "Bearer nope" }, body: "{}" });
assert.equal(r.status, 401);

// generic check-ins: validation
r = await call("/api/checkin", { method: "POST", headers: auth, body: "not json" });
assert.equal(r.status, 400);
r = await call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ name: "X", status: "sleeping" }) });
assert.equal(r.status, 400);
r = await call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ status: "idle" }) });
assert.equal(r.status, 400);

// generic check-in
r = await call("/api/checkin", {
  method: "POST", headers: auth,
  body: JSON.stringify({ name: "Kalshi Scanner", group: "Ops", system: "Python", status: "answered", message: "Picked\nNYC high 41-42" }),
});
assert.equal(r.status, 200);
assert.deepEqual(await r.json(), { ok: true, id: "kalshi-scanner" });

// Claude Code hook payloads (Windows path, prompt text must not be stored)
const hook = (event, extra = {}, qs = "") =>
  call("/api/checkin" + qs, {
    method: "POST", headers: auth,
    body: JSON.stringify({ session_id: "s1", cwd: "C:\\Users\\you\\agent-hq", hook_event_name: event, prompt: "SECRET PROMPT TEXT", ...extra }),
  });
r = await hook("UserPromptSubmit");
assert.equal(r.status, 204);
assert.equal(await r.text(), "");
const leaky = 'curl -H "Authorization: Bearer abcdef1234567890" https://example.com';
r = await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: leaky } });
assert.equal(r.status, 204);
r = await hook("PreToolUse", { tool_name: "Bash", tool_input: { command: leaky } }); // identical within 3 s: throttled
assert.equal(r.status, 204);
r = await hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: leaky } });
assert.equal(r.status, 204);
r = await hook("Notification", { message: "x" }); // untracked event: ignored
assert.equal(r.status, 204);
r = await hook("Stop", {}, "?name=School%20Director&group=School");
assert.equal(r.status, 204);

// status needs login
r = await call("/api/status");
assert.equal(r.status, 401);
r = await call("/api/login", { method: "POST", body: JSON.stringify({ password: "wrong" }) });
assert.equal(r.status, 401);
r = await call("/api/login", { method: "POST", body: JSON.stringify({ password: "view-secret" }) });
assert.equal(r.status, 200);
const setCookie = r.headers.get("Set-Cookie");
// security review, Dec 19 2026: 10 wrong passwords from one address in 15 minutes and it waits, even with the right one
{
  const ip = (a) => ({ "CF-Connecting-IP": a });
  for (let i = 0; i < 10; i++) env.DB.db.prepare("INSERT INTO login_fails (ip, ts) VALUES (?, ?)").run("203.0.113.9", Date.now());
  env.DB.db.prepare("INSERT INTO login_fails (ip, ts) VALUES (?, ?)").run("198.51.100.7", Date.now() - 16 * 60_000);
  let lr = await call("/api/login", { method: "POST", headers: ip("203.0.113.9"), body: JSON.stringify({ password: "view-secret" }) });
  assert.equal(lr.status, 429);
  assert.equal(lr.headers.get("Retry-After"), "900");
  lr = await call("/api/login", { method: "POST", headers: ip("198.51.100.7"), body: JSON.stringify({ password: "wrong" }) });
  assert.equal(lr.status, 401, "another address, and old failures don't count");
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM login_fails WHERE ip = '198.51.100.7'").get().n, 1, "old rows are swept");
  lr = await call("/api/login", { method: "POST", headers: ip("198.51.100.7"), body: JSON.stringify({ password: "view-secret" }) });
  assert.equal(lr.status, 200);
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM login_fails WHERE ip = '198.51.100.7'").get().n, 0, "a right password clears them");
}
assert.match(setCookie, /HttpOnly; Secure; SameSite=Strict/);
const cookie = setCookie.split(";")[0];

r = await call("/api/status", { headers: { Cookie: cookie } });
assert.equal(r.status, 200);
let data = await r.json();
assert.equal(data.title, "Test HQ");
const byId = Object.fromEntries(data.agents.map((a) => [a.id, a]));
assert.equal(byId["kalshi-scanner"].message, "Picked NYC high 41-42");
assert.equal(byId["kalshi-scanner"].group, "Ops");
assert.equal(byId["cc-agent-hq"].name, "Claude Code: agent-hq");
assert.equal(byId["cc-agent-hq"].group, "Dev sessions");
assert.equal(byId["cc-agent-hq"].state, "needs_approval");
assert.equal(byId["cc-agent-hq"].message, 'Wants to use Bash: curl -H "Authorization: Bearer [hidden]" https://example.com');
const det = byId["cc-agent-hq"].detail;
assert.equal(det.folder, "C:\\Users\\you\\agent-hq");
assert.equal(det.session, "s1");
assert.equal(det.tool, "Bash");
assert.deepEqual(det.steps.map((x) => x.s), ["needs_approval", "working", "working"]);
assert.equal(byId["kalshi-scanner"].detail.steps.length, 1);

// boards (Dec 19 2026): a project's numbers for the screen in its room, sent with the status
r = await call("/api/checkin?type=board", { method: "POST", headers: auth, body: JSON.stringify({ key: "goodpicks", data: {
  title: "GoodPicks model", headline: "Model v1.6.0 3-1-0", tiles: [{ label: "CLV", value: "+1.2% on 4", tone: "good" }],
  lines: ["Tonight: Jaylen Brown out", { t: "Paper: Tatum Over 27.5", tone: "warn" }], progress: { label: "Go-live checks", done: 2, of: 4 } } }) });
assert.equal(r.status, 200);
assert.equal((await call("/api/checkin?type=board", { method: "POST", headers: auth, body: JSON.stringify({ key: "Bad Key!", data: {} }) })).status, 400);
assert.equal((await call("/api/checkin?type=board", { method: "POST", body: JSON.stringify({ key: "x", data: {} }) })).status, 401);
{
  const board = (await (await call("/api/status", { headers: { Cookie: cookie } })).json()).boards.goodpicks;
  assert.equal(board.headline, "Model v1.6.0 3-1-0");
  assert.deepEqual(board.progress, { label: "Go-live checks", done: 2, of: 4 });
  assert.deepEqual(board.lines.map((l) => [l.t, l.tone]), [["Tonight: Jaylen Brown out", "plain"], ["Paper: Tatum Over 27.5", "warn"]]);
  assert.equal(board.room, "", "no room: the room named like its key");
  r = await call("/api/checkin?type=board", { method: "POST", headers: auth, body: JSON.stringify({ key: "plot", data: {
    title: "My Channel", room: "Acme Media", desk: "My Channel", headline: "Ep 1 voiced" } }) });
  assert.equal(r.status, 200);
  const plot = (await (await call("/api/status", { headers: { Cookie: cookie } })).json()).boards.plot;
  assert.deepEqual([plot.room, plot.desk], ["Acme Media", "My Channel"]);
}

// a check-in without a detail note clears the previous note
await call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ name: "Noted", status: "error", message: "x", detail: "Failed: step one" }) });
await call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ name: "Noted", status: "answered", message: "fine" }) });
const noted = (await (await call("/api/status", { headers: auth })).json()).agents.find((a) => a.id === "noted");
assert.equal(noted.detail.note, undefined);
await call("/api/agents/noted", { method: "DELETE", headers: auth });
assert.equal(byId["cc-school-director"].state, "answered");
assert.equal(byId["cc-school-director"].group, "School");
assert.ok(!JSON.stringify(data).includes("SECRET PROMPT"), "prompt leaked");
assert.ok(!JSON.stringify(data).includes("abcdef1234567890"), "secret leaked");
// events: kalshi answered, cc working, cc needs_approval, director answered
assert.equal(data.events.length, 4);

// agent token can read status too; a bad cookie cannot
assert.equal((await call("/api/status", { headers: auth })).status, 200);
assert.equal((await call("/api/status", { headers: { Cookie: "hq_session=forged" } })).status, 401);

// delete
r = await call("/api/agents/kalshi-scanner", { method: "DELETE" });
assert.equal(r.status, 401);
r = await call("/api/agents/kalshi-scanner", { method: "DELETE", headers: auth });
assert.deepEqual(await r.json(), { ok: true, removed: 1 });
r = await call("/api/agents/cc-school-director", { method: "DELETE", headers: { Cookie: cookie } }); // viewer can remove
assert.deepEqual(await r.json(), { ok: true, removed: 1 });

// logout clears the cookie
r = await call("/api/logout", { method: "POST" });
assert.match(r.headers.get("Set-Cookie"), /Max-Age=0/);

// unknown route
assert.equal((await call("/api/nope")).status, 404);

// missing secrets
const bare = { DB: new D1() };
assert.equal((await worker.fetch(new Request(base + "/api/checkin", { method: "POST", body: "{}" }), bare)).status, 500);

// helpers
const now = Date.now();
const m = 60_000;
assert.equal(liveState({ status: "working", updated_at: now - 16 * m }, now), "no_update");
assert.equal(liveState({ status: "working", updated_at: now - 5 * m }, now), "working");
assert.equal(liveState({ status: "answered", updated_at: now - 31 * m }, now), "idle");
assert.equal(liveState({ status: "error", updated_at: now - 13 * 60 * m }, now), "idle");
assert.equal(liveState({ status: "needs_approval", updated_at: now - 60 * m }, now), "needs_approval");
assert.equal(slug("  Claude Code: My Repo!! "), "claude-code-my-repo");
assert.equal(slug("!!!"), "agent");
assert.equal(folderName("/home/drew/proj/"), "proj");
assert.equal(folderName(undefined), "session");
assert.ok(safeEqual("abc", "abc") && !safeEqual("abc", "abd") && !safeEqual("abc", "abcd"));

// redaction and tool targets
assert.equal(redact('setx HQ_TOKEN "abc def"'), "setx HQ_TOKEN [hidden]");
assert.equal(redact("$env:HQ_TOKEN = xyz123"), "$env:HQ_TOKEN = [hidden]");
assert.equal(redact("python -c x BZzOQwvkwiOEsNcLWDtV12nOMmP1zhX6UvDKohLXJ8M"), "python -c x [hidden]");
assert.equal(redact("npm test"), "npm test");
assert.equal(toolTarget("Edit", { file_path: "C:\\Users\\a\\proj\\src\\index.js" }), "proj/src/index.js");
assert.equal(toolTarget("Grep", { pattern: "TODO", path: "/home/a/proj/src" }), "TODO in a/proj/src");
assert.equal(toolTarget("mcp__x__y", {}), "");

// prompts are kept only when STORE_PROMPTS is "true"
const env2 = { ...env, DB: new D1(), STORE_PROMPTS: "true" };
_resetSchemaForTests();
await worker.fetch(new Request(base + "/api/checkin", { method: "POST", headers: auth,
  body: JSON.stringify({ cwd: "/x/proj", hook_event_name: "UserPromptSubmit", prompt: "Fix the login bug" }) }), env2);
let d2 = await (await worker.fetch(new Request(base + "/api/status", { headers: auth }), env2)).json();
assert.equal(d2.agents[0].message, "Prompt: Fix the login bug");

// a database made by v1 (no detail column) is upgraded in place
const old = new D1();
old.db.exec("CREATE TABLE agents (id TEXT PRIMARY KEY, name TEXT NOT NULL, grp TEXT NOT NULL, system TEXT NOT NULL, status TEXT NOT NULL, message TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL)");
old.db.exec("INSERT INTO agents VALUES ('a','A','G','Bot','idle','',1)");
_resetSchemaForTests();
const env3 = { ...env, DB: old };
r = await worker.fetch(new Request(base + "/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ name: "A", status: "working" }) }), env3);
assert.equal(r.status, 200);
d2 = await (await worker.fetch(new Request(base + "/api/status", { headers: auth }), env3)).json();
assert.equal(d2.agents[0].state, "working");
assert.equal(d2.agents[0].detail.steps.length, 1);

// Discord alerts: only on a change into needs_approval or error, once a minute per agent, no pings
{
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u, init) => { sent.push({ u: String(u), body: JSON.parse(init.body) }); return new Response(null, { status: 204 }); };
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  const env4 = { ...env, DB: new D1(), DISCORD_WEBHOOK: "https://discord.com/api/webhooks/1/abc" };
  _resetSchemaForTests();
  const send = async (status, message = "") => {
    await worker.fetch(new Request(base + "/api/checkin", { method: "POST", headers: auth,
      body: JSON.stringify({ name: "Bot @everyone", group: "Ops", status, message }) }), env4, ctx);
    await Promise.all(waits.splice(0));
  };
  await send("working", "go");
  assert.equal(sent.length, 0);
  // quiet hours off, so this test doesn't depend on the time of day (test/discord.mjs covers quiet hours)
  env4.DB.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: false, from: 23, to: 7 }));
  await send("needs_approval", "Wants to send 3 emails");
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.content, /is waiting on you/);
  assert.match(sent[0].body.content, /Wants to send 3 emails/);
  assert.deepEqual(sent[0].body.allowed_mentions, { parse: [] });
  await send("needs_approval", "again"); // no change: no alert
  await send("working", "go");
  await send("needs_approval", "within a minute"); // cooldown
  assert.equal(sent.length, 1);
  await send("error", "boom");
  assert.equal(sent.length, 2);
  // a webhook that isn't Discord is ignored
  assert.equal(await sendAlert({ DISCORD_WEBHOOK: "https://evil.example.com/x" }, { name: "x", status: "error", grp: "g", system: "s" }, base), false);
  globalThis.fetch = realFetch;
}

// subagents: start, tool use inside, finish, cleanup
{
  const env6 = { ...env, DB: new D1() };
  _resetSchemaForTests();
  const hookAt = (event, extra = {}) => worker.fetch(new Request(base + "/api/checkin", { method: "POST", headers: auth,
    body: JSON.stringify({ session_id: "s9", cwd: "C:\\Users\\you\\school", hook_event_name: event, ...extra }) }), env6);
  const statusOf = async () => (await (await worker.fetch(new Request(base + "/api/status", { headers: auth }), env6)).json()).agents;

  await hookAt("UserPromptSubmit");
  await hookAt("PreToolUse", { tool_name: "Agent", tool_input: { description: "Find TODOs in src", subagent_type: "Explore" } });
  await hookAt("SubagentStart", { agent_id: "agent-a1", agent_type: "Explore" });
  let ag = await statusOf();
  let sub = ag.find((a) => a.id === "sub-agent-a1");
  assert.equal(sub.name, "Explore (subagent)");
  assert.equal(sub.state, "working");
  assert.equal(sub.message, "Task: Find TODOs in src");
  assert.equal(sub.detail.kind, "subagent");
  assert.equal(sub.detail.parent, "cc-school");
  assert.equal(sub.group, "Dev sessions");
  assert.equal(ag.find((a) => a.id === "cc-school").detail.tasks.length, 0, "task was claimed");

  // a tool call inside the subagent updates the subagent, not the parent
  await hookAt("PreToolUse", { agent_id: "agent-a1", agent_type: "Explore", tool_name: "Read", tool_input: { file_path: "/x/school/src/a.py" } });
  ag = await statusOf();
  assert.equal(ag.find((a) => a.id === "sub-agent-a1").message, "Using Read: school/src/a.py");
  assert.match(ag.find((a) => a.id === "cc-school").message, /^Using Agent/);

  // an agent_id with no SubagentStart (a session run with --agent) reports as the main desk
  await hookAt("PreToolUse", { agent_id: "main-agent", agent_type: "director", tool_name: "Bash", tool_input: { command: "ls" } });
  ag = await statusOf();
  assert.equal(ag.find((a) => a.id === "cc-school").message, "Using Bash: ls");
  assert.ok(!ag.some((a) => a.id === "sub-main-agent"));

  // finishing keeps the report
  await hookAt("SubagentStop", { agent_id: "agent-a1", agent_type: "Explore", last_assistant_message: "Found 3 TODOs" });
  sub = (await statusOf()).find((a) => a.id === "sub-agent-a1");
  assert.equal(sub.detail.task, "Find TODOs in src", "the task stays on the card after tool steps and the finish");
  assert.equal(sub.state, "answered");
  assert.equal(sub.message, "Finished: Found 3 TODOs");
  assert.equal(sub.detail.report, "Found 3 TODOs");

  // 11 minutes later it's gone from the office
  env6.DB.db.prepare("UPDATE agents SET updated_at = ? WHERE id = ?").run(Date.now() - 11 * 60_000, "sub-agent-a1");
  assert.ok(!(await statusOf()).some((a) => a.id === "sub-agent-a1"));
  // and the cleanup deletes the row (forced to run here)
  const rnd = Math.random;
  Math.random = () => 0;
  await hookAt("SubagentStart", { agent_id: "agent-a2", agent_type: "Plan" });
  Math.random = rnd;
  assert.equal(env6.DB.db.prepare("SELECT count(*) AS c FROM agents WHERE id = 'sub-agent-a1'").get().c, 0);
  assert.equal((await statusOf()).find((a) => a.id === "sub-agent-a2").message, "Started by Claude Code: school");

  // plugin subagents get a short name; the full type stays on the card
  await hookAt("PreToolUse", { tool_name: "Agent", tool_input: { description: "Search the repo", subagent_type: "caveman:cavecrew-investigator" } });
  await hookAt("SubagentStart", { agent_id: "agent-a3", agent_type: "caveman:cavecrew-investigator" });
  const plug = (await statusOf()).find((a) => a.id === "sub-agent-a3");
  assert.equal(plug.name, "cavecrew-investigator (subagent)");
  assert.equal(plug.detail.type, "caveman:cavecrew-investigator");
  assert.equal(plug.detail.task, "Search the repo");
}

// Codex: its own desks, patch file names, command lists, out-of-order events
{
  const env7 = { ...env, DB: new D1() };
  _resetSchemaForTests();
  const cx = (event, extra = {}) => worker.fetch(new Request(base + "/api/checkin?system=Codex", { method: "POST", headers: auth,
    body: JSON.stringify({ session_id: "c1", cwd: "C:\\Users\\you\\edgelab", hook_event_name: event, model: "gpt-5", ...extra }) }), env7);
  const agentsNow = async () => (await (await worker.fetch(new Request(base + "/api/status", { headers: auth }), env7)).json()).agents;
  const t0 = Date.now();

  let r = await cx("UserPromptSubmit", { prompt: "fix it", hq_ts: t0 });
  assert.equal(r.status, 204);
  let a = (await agentsNow()).find((x) => x.id === "codex-edgelab");
  assert.equal(a.name, "Codex: edgelab");
  assert.equal(a.system, "Codex");
  assert.equal(a.group, "Dev sessions");

  await cx("PreToolUse", { tool_name: "apply_patch", tool_input: { input: "*** Begin Patch\n*** Update File: src/scan/odds.py\n@@\n-x\n+y\n*** Add File: tests/test_odds.py\n+z\n*** End Patch" }, hq_ts: t0 + 1 });
  a = (await agentsNow()).find((x) => x.id === "codex-edgelab");
  assert.equal(a.message, "Using apply_patch: src/scan/odds.py, tests/test_odds.py");

  await cx("PreToolUse", { tool_name: "Bash", tool_input: { command: ["bash", "-lc", "pytest -q"] }, hq_ts: t0 + 2 });
  a = (await agentsNow()).find((x) => x.id === "codex-edgelab");
  assert.equal(a.message, "Using Bash: pytest -q");

  // Stop arrives, then a late PostToolUse that happened before it: ignored
  await cx("Stop", { last_assistant_message: "done", hq_ts: t0 + 10 });
  await cx("PostToolUse", { tool_name: "Bash", tool_input: { command: "pytest -q" }, hq_ts: t0 + 3 });
  a = (await agentsNow()).find((x) => x.id === "codex-edgelab");
  assert.equal(a.state, "answered", "a late, older event doesn't undo Stop");

  await cx("UserPromptSubmit", { hq_ts: t0 + 20 });
  await cx("Interrupt", { hq_ts: t0 + 21 });
  a = (await agentsNow()).find((x) => x.id === "codex-edgelab");
  assert.equal(a.state, "answered");
  assert.equal(a.message, "Stopped, waiting for you");

  // Codex subagents work the same way
  await cx("SubagentStart", { agent_id: "cx-a1", agent_type: "explorer", hq_ts: t0 + 30 });
  a = (await agentsNow()).find((x) => x.id === "sub-cx-a1");
  assert.equal(a.system, "Codex");
  assert.equal(a.detail.parent, "codex-edgelab");

  // Claude Code desks keep their old ids
  await worker.fetch(new Request(base + "/api/checkin", { method: "POST", headers: auth,
    body: JSON.stringify({ session_id: "s1", cwd: "/x/edgelab", hook_event_name: "UserPromptSubmit" }) }), env7);
  assert.ok((await agentsNow()).some((x) => x.id === "cc-edgelab" && x.system === "Claude Code"));
}

// Gemini CLI desks (events renamed by scripts/gemini_hook.py)
{
  const env8 = { ...env, DB: new D1() };
  _resetSchemaForTests();
  const gm = (event, extra = {}) => worker.fetch(new Request(base + "/api/checkin?system=Gemini", { method: "POST", headers: auth,
    body: JSON.stringify({ session_id: "g1", cwd: "C:\\Users\\you\\goodpicks", hook_event_name: event, ...extra }) }), env8);
  const now = async () => (await (await worker.fetch(new Request(base + "/api/status", { headers: auth }), env8)).json()).agents.find((x) => x.id === "gemini-goodpicks");
  await gm("UserPromptSubmit", { hq_ts: Date.now() });
  let a = await now();
  assert.equal(a.name, "Gemini: goodpicks");
  assert.equal(a.system, "Gemini");
  await gm("PreToolUse", { tool_name: "run_shell_command", tool_input: { command: "python scheduler.py --run" }, hq_ts: Date.now() + 1 });
  assert.equal((await now()).message, "Using run_shell_command: python scheduler.py --run");
  await gm("PreToolUse", { tool_name: "read_file", tool_input: { absolute_path: "C:\\Users\\you\\goodpicks\\src\\odds.py" }, hq_ts: Date.now() + 2 });
  assert.match((await now()).message, /^Using read_file: .*odds\.py$/);
  await gm("PermissionRequest", { tool_name: "run_shell_command", hq_ts: Date.now() + 3 });
  assert.equal((await now()).state, "needs_approval");
  await gm("Stop", { hq_ts: Date.now() + 4 });
  assert.equal((await now()).state, "answered");
}

// Terminal: hook events become terminal lines; bots post their own
{
  const env9 = { ...env, DB: new D1() };
  _resetSchemaForTests();
  const go = (path, init = {}) => worker.fetch(new Request(base + path, init), env9);
  const cc = (event, extra = {}) => go("/api/checkin", { method: "POST", headers: auth,
    body: JSON.stringify({ session_id: "s9", cwd: "C:\\Users\\you\\agent-hq", hook_event_name: event, prompt: "PRIVATE PROMPT", ...extra }) });
  // a login belongs to its own database (each device's session is a row), so log in to this one
  const cookie9 = (await go("/api/login", { method: "POST", body: JSON.stringify({ password: "view-secret" }) }))
    .headers.get("Set-Cookie").split(";")[0];
  const lines = async (id, after = 0) => {
    const res = await go(`/api/log/${id}${after ? `?after=${after}` : ""}`, { headers: { Cookie: cookie9 } });
    assert.equal(res.status, 200);
    return (await res.json()).lines;
  };

  assert.equal((await go("/api/log/cc-agent-hq")).status, 401, "terminal needs the viewer login");

  await cc("UserPromptSubmit");
  await cc("MessageDisplay", { message_id: "m1", index: 0, final: false, delta: "I'll run the tests.\n\x1b[31mthen\x1b[0m fix them\n" });
  await cc("PreToolUse", { tool_name: "Bash", tool_use_id: "t1", tool_input: { command: 'curl -H "Authorization: Bearer abcdef1234567890" x.com' } });
  await cc("PostToolUse", { tool_name: "Bash", tool_use_id: "t1", tool_input: {}, tool_response: { stdout: "SECRET OUTPUT" }, duration_ms: 1234 });
  await cc("PreToolUse", { tool_name: "Edit", tool_use_id: "t2", tool_input: { file_path: "C:\\x\\agent-hq\\src\\index.js", old_string: "a", new_string: "a\nb\nc" } });
  await cc("PostToolUseFailure", { tool_name: "Edit", tool_use_id: "t2", tool_input: {}, error: "Exit code 1\nNo match found" });
  await cc("PreToolUse", { tool_name: "TodoWrite", tool_use_id: "t3", tool_input: { todos: [{ content: "Write tests", status: "completed" }, { content: "Ship it", status: "in_progress" }] } });
  await cc("Stop", { last_assistant_message: "I'll run the tests. then fix them" });

  let got = await lines("cc-agent-hq");
  assert.deepEqual(got.map((l) => l.k), ["prompt", "say", "tool", "ok", "tool", "fail", "todo", "stop"]);
  assert.equal(got[0].t, "", "prompt text isn't stored unless STORE_PROMPTS is on");
  assert.equal(got[1].t, "I'll run the tests.\nthen fix them", "line breaks kept, colour codes dropped");
  assert.equal(got[2].t, 'Bash: curl -H "Authorization: Bearer [hidden]" x.com');
  assert.equal(got[2].ref, "t1");
  assert.deepEqual([got[3].k, got[3].t, got[3].ref], ["ok", "1.2s", "t1"]);
  assert.ok(!JSON.stringify(got).includes("SECRET OUTPUT"), "tool output is never stored");
  assert.equal(got[4].t, "Edit: agent-hq/src/index.js (+3 -1)");
  assert.equal(got[5].t, "Exit code 1\nNo match found");
  assert.equal(got[6].t, "[x] Write tests\n[>] Ship it");
  assert.equal(got.filter((l) => l.k === "say").length, 1, "Stop doesn't repeat text MessageDisplay already sent");

  // ?after returns only newer lines; without MessageDisplay, Stop adds Claude's last message
  const last = got.at(-1).id;
  await cc("UserPromptSubmit");
  await cc("Stop", { last_assistant_message: "All 12 tests pass." });
  got = await lines("cc-agent-hq", last);
  assert.deepEqual(got.map((l) => [l.k, l.t]), [["prompt", ""], ["say", "All 12 tests pass."], ["stop", ""]]);

  // subagents: a line in the parent's terminal (linking to the robot) and their own terminal
  const parentBefore = (await lines("cc-agent-hq")).at(-1).id;
  await cc("PreToolUse", { tool_name: "Agent", tool_use_id: "t9", tool_input: { description: "Find the bug", subagent_type: "Explore" } });
  await cc("SubagentStart", { agent_id: "x1", agent_type: "Explore" });
  await cc("PreToolUse", { agent_id: "x1", agent_type: "Explore", tool_name: "Grep", tool_use_id: "t10", tool_input: { pattern: "TODO" } });
  await cc("SubagentStop", { agent_id: "x1", agent_type: "Explore", last_assistant_message: "Found it in app.js" });
  got = await lines("cc-agent-hq", parentBefore);
  assert.deepEqual(got.map((l) => [l.k, l.t, l.ref ?? ""]), [
    ["tool", "Agent: Find the bug", "t9"],
    ["sub", "Explore started: Find the bug", "sub-x1"],
    ["sub", "Explore finished: Found it in app.js", "sub-x1"],
  ]);
  got = await lines("sub-x1");
  assert.deepEqual(got.map((l) => [l.k, l.t]), [["start", "Task: Find the bug"], ["tool", "Grep: TODO"], ["say", "Found it in app.js"], ["stop", "Finished"]]);

  // bots post lines with the agent token
  assert.equal((await go("/api/log", { method: "POST", body: "{}" })).status, 401);
  assert.equal((await go("/api/log", { method: "POST", headers: auth, body: JSON.stringify({ name: "Job Hunter" }) })).status, 400);
  r = await go("/api/log", { method: "POST", headers: auth, body: JSON.stringify({ name: "Job Hunter", lines: [
    "Starting", { k: "say", t: "Searching LinkedIn\nand Simplify" }, { k: "tool", t: "WebFetch: https://x.com?api_key=abc123", ref: "u1" }, { k: "weird", t: "x" },
  ] }) });
  assert.deepEqual(await r.json(), { ok: true, added: 4 });
  got = await lines("job-hunter");
  assert.deepEqual(got.map((l) => [l.k, l.t]), [
    ["note", "Starting"], ["say", "Searching LinkedIn\nand Simplify"], ["tool", "WebFetch: https://x.com?api_key=[hidden]"], ["note", "x"],
  ]);

  // plain check-ins show in the terminal too (repeats and "log": false don't)
  const ci = (b) => go("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ name: "Edge scanner", group: "Trading", system: "Python", ...b }) });
  await ci({ status: "working", message: "Scanned 17:18: 0 opportunities" });
  await ci({ status: "working", message: "Scanned 17:18: 0 opportunities" });
  await ci({ status: "working", message: "still going", log: false });
  await ci({ status: "needs_approval", message: "3 new picks", detail: "3 new picks\nFull report: runs\\x.md" });
  await ci({ status: "idle" });
  got = await lines("edge-scanner");
  assert.deepEqual(got.map((l) => [l.k, l.t]), [
    ["say", "Scanned 17:18: 0 opportunities"], ["ask", "3 new picks"], ["note", "Full report: runs\\x.md"], ["end", "Idle"],
  ]);

  // removing a desk removes its terminal
  await go("/api/agents/job-hunter", { method: "DELETE", headers: auth });
  assert.equal((await lines("job-hunter")).length, 0);

  // trimming keeps the newest lines per agent and drops old ones
  const db = env9.DB;
  const now = Date.now();
  for (let i = 0; i < 620; i++) db.db.prepare("INSERT INTO log (agent_id, ts, kind, text) VALUES ('busy', ?, 'note', ?)").run(now, `line ${i}`);
  db.db.prepare("INSERT INTO log (agent_id, ts, kind, text) VALUES ('old', ?, 'note', 'stale')").run(now - 3 * 86400_000);
  const { trimLog } = await import("../src/index.js");
  await trimLog(db, ["busy"], now);
  const busy = db.db.prepare("SELECT COUNT(*) AS n, MIN(text) AS first FROM log WHERE agent_id = 'busy'").get();
  assert.equal(busy.n, 600);
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM log WHERE agent_id = 'old'").get().n, 0);
  assert.equal(db.db.prepare("SELECT text FROM log WHERE agent_id = 'busy' ORDER BY id LIMIT 1").get().text, "line 20");

  // Remote Control: the session's live link comes in a header and goes away when the session ends
  const rcHook = (event, remote) => go("/api/checkin", { method: "POST", headers: { ...auth, "X-HQ-Remote": remote },
    body: JSON.stringify({ session_id: "s5", cwd: "C:\\Users\\you\\goodpicks", hook_event_name: event }) });
  const rcNow = async () => (await (await go("/api/status", { headers: auth })).json()).agents.find((x) => x.id === "cc-goodpicks").detail.rc;
  await rcHook("UserPromptSubmit", "$CLAUDE_CODE_BRIDGE_SESSION_ID");
  assert.equal(await rcNow(), undefined, "an unfilled variable isn't a link");
  await rcHook("UserPromptSubmit", "cse_01ABCdefGHI");
  assert.equal(await rcNow(), "session_01ABCdefGHI");
  await rcHook("Stop", "");
  assert.equal(await rcNow(), "session_01ABCdefGHI", "kept between events");
  await rcHook("SessionEnd", "");
  assert.ok(!(await (await go("/api/status", { headers: auth })).json()).agents.some((x) => x.id === "cc-goodpicks"), "a closed session leaves the office");
  assert.equal((await import("../src/index.js")).remoteId("bad id; rm -rf"), "");

  // TERMINAL=false stores nothing
  const env10 = { ...env, DB: new D1(), TERMINAL: "false" };
  _resetSchemaForTests();
  await worker.fetch(new Request(base + "/api/checkin", { method: "POST", headers: auth,
    body: JSON.stringify({ session_id: "s", cwd: "/x/quiet", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } }) }), env10);
  assert.equal(env10.DB.db.prepare("SELECT COUNT(*) AS n FROM log").get().n, 0);
}

console.log("smoke test passed");
