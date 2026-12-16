// Closed sessions leave the office; vanished ones are swept; the app (VS Code etc.) shows on the card.
// Run:  node test/sessions.mjs   (Node 22.13+)
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, appLabel, cleanupSessions } from "../src/index.js";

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

_resetSchemaForTests();
const env = { DB: new D1(), HQ_TOKEN: "agent-secret", VIEW_PASSWORD: "view-secret" };
const base = "https://hq.example.workers.dev";
const call = (path, init = {}) => worker.fetch(new Request(base + path, init), env);
const auth = { Authorization: "Bearer agent-secret", "Content-Type": "application/json" };
const db = env.DB.db;
const hook = (event, extra = {}, app = "") => call("/api/checkin", {
  method: "POST", headers: { ...auth, "X-HQ-App": app },
  body: JSON.stringify({ session_id: "vs1", cwd: "C:\\Users\\drew\\my-app", hook_event_name: event, ...extra }),
});
const office = async () => (await (await call("/api/status", { headers: auth })).json()).agents;
const desk = async (id) => (await office()).find((a) => a.id === id);

// which app
assert.equal(appLabel("claude-vscode;;"), "VS Code");
assert.equal(appLabel("cli;vscode;"), "VS Code terminal");
assert.equal(appLabel("cli;;"), "Terminal");
assert.equal(appLabel(";;4321"), "VS Code");
assert.equal(appLabel("claude-desktop;;"), "Desktop app");
assert.equal(appLabel("cli;cursor;"), "Cursor");
assert.equal(appLabel(""), "");
assert.equal(appLabel(";;"), "", "unfilled variables say nothing");

// a VS Code session with a subagent
await hook("SessionStart", { source: "startup" }, "claude-vscode;;9876");
await hook("UserPromptSubmit", {}, "claude-vscode;;9876");
await hook("PreToolUse", { tool_name: "Agent", tool_input: { description: "Find the hooks", subagent_type: "Explore" } }, "claude-vscode;;9876");
await hook("SubagentStart", { agent_id: "a1", agent_type: "Explore" });
assert.equal((await desk("cc-my-app")).detail.app, "VS Code");
assert.ok(await desk("sub-a1"), "subagent at its desk");
assert.ok(db.prepare("SELECT COUNT(*) AS n FROM log WHERE agent_id IN ('cc-my-app', 'sub-a1')").get().n > 0);

// /clear starts a new session in the same folder: the desk stays
await hook("SessionEnd", { reason: "clear" });
assert.ok(await desk("cc-my-app"), "kept on /clear");

// closing VS Code (or quitting) removes the desk, its subagents and their terminal lines
await hook("UserPromptSubmit", {}, "claude-vscode;;9876");
await hook("SessionEnd", { reason: "other" });
assert.equal(await desk("cc-my-app"), undefined);
assert.equal(await desk("sub-a1"), undefined);
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM agents WHERE id IN ('cc-my-app', 'sub-a1')").get().n, 0);
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM log WHERE agent_id IN ('cc-my-app', 'sub-a1')").get().n, 0);
const events = (await (await call("/api/status", { headers: auth })).json()).events;
assert.ok(events.some((e) => e.agentId === "cc-my-app" && e.message === "Session ended"), "Activity keeps the history");

// two sessions in one folder: ending one keeps the desk for the other
const two = (sid, event, extra = {}) => call("/api/checkin", { method: "POST", headers: auth,
  body: JSON.stringify({ session_id: sid, cwd: "/home/drew/edgelab", hook_event_name: event, ...extra }) });
await two("cli-1", "UserPromptSubmit");
await two("vs-2", "UserPromptSubmit");
await two("cli-1", "SessionEnd", { reason: "prompt_input_exit" });
assert.ok(await desk("cc-edgelab"), "the other session is still in use");
await two("vs-2", "SessionEnd", { reason: "prompt_input_exit" });
assert.equal(await desk("cc-edgelab"), undefined);

// a session that vanished (VS Code killed, PC off) is hidden, then swept, after SESSION_GONE_HOURS
const hoursAgo = (h) => Date.now() - h * 3600_000;
const addAgent = (id, detail, updated) => db.prepare(
  "INSERT INTO agents (id, name, grp, system, status, message, updated_at, detail) VALUES (?, ?, 'Dev sessions', 'Claude Code', 'idle', '', ?, ?)"
).run(id, id, updated, JSON.stringify(detail));
addAgent("cc-old", { session: "x1", folder: "C:\\old" }, hoursAgo(5));
addAgent("sub-old", { kind: "subagent", parent: "cc-old" }, hoursAgo(1));
addAgent("cc-recent", { session: "x2", folder: "C:\\recent" }, hoursAgo(1));
addAgent("nightly-bot", { note: "plain bot" }, hoursAgo(48));
addAgent("sub-orphan", { kind: "subagent", parent: "cc-gone-already" }, Date.now());
assert.equal(await desk("cc-old"), undefined, "hidden at once");
assert.ok(await desk("cc-recent"));
await cleanupSessions(env.DB, Date.now(), env);
const left = db.prepare("SELECT id FROM agents").all().map((r) => r.id).sort();
assert.deepEqual(left, ["cc-recent", "nightly-bot"], "bots without a session are never swept");
// "off" keeps them
addAgent("cc-older", { session: "x3" }, hoursAgo(30));
await cleanupSessions(env.DB, Date.now(), { SESSION_GONE_HOURS: "off" });
assert.ok(db.prepare("SELECT 1 FROM agents WHERE id = 'cc-older'").get());

// the hourly cron runs the sweep too
let done;
await worker.scheduled({ scheduledTime: Date.now() }, { ...env, SUMMARY_HOUR: "off" }, { waitUntil: (p) => (done = p) });
await done;
assert.equal(db.prepare("SELECT 1 FROM agents WHERE id = 'cc-older'").get(), undefined);

console.log("sessions test passed");
