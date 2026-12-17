// Daily spending limits: set by a logged-in viewer, checked on each OTLP export, reported once a day.
// Run:  node test/limits.mjs   (Node 22.13+)
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, buildSummary, usageReport } from "../src/index.js";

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
const env = { DB: new D1(), HQ_TOKEN: "agent-secret", VIEW_PASSWORD: "view-secret", HQ_TZ: "America/New_York" };
const base = "https://hq.example.workers.dev";
const call = (path, init = {}) => worker.fetch(new Request(base + path, init), env);
const auth = { Authorization: "Bearer agent-secret", "Content-Type": "application/json" };
const db = env.DB.db;

let r = await call("/api/login", { method: "POST", body: JSON.stringify({ password: "view-secret" }) });
const viewer = { Cookie: r.headers.get("Set-Cookie").split(";")[0], "Content-Type": "application/json" };
const setLimit = (id, daily_usd, headers = viewer) => call(`/api/limits/${id}`, { method: "POST", headers, body: JSON.stringify({ daily_usd }) });

// two Claude Code sessions in two folders: desks cc-my-app and cc-notes
for (const [session, folder] of [["s-app", "my-app"], ["s-notes", "notes"]]) {
  await call("/api/checkin", { method: "POST", headers: auth,
    body: JSON.stringify({ session_id: session, cwd: `C:\\Users\\me\\${folder}`, hook_event_name: "UserPromptSubmit" }) });
}
const cost = (session, value) => call("/api/checkin?type=otlp", { method: "POST", headers: auth,
  body: JSON.stringify({ resourceMetrics: [{ resource: { attributes: [] }, scopeMetrics: [{ metrics: [
    { name: "claude_code.cost.usage", sum: { aggregationTemporality: 1, dataPoints: [
      { attributes: [{ key: "session.id", value: { stringValue: session } }], asDouble: value }] } },
  ] }] }] }) });
const notes = (id) => db.prepare("SELECT text FROM log WHERE agent_id = ? AND kind = 'note' AND text LIKE 'Passed%'").all(id);

// only a logged-in person can set one; the agent token can't
assert.equal((await setLimit("cc-my-app", 100, auth)).status, 401);
assert.equal((await setLimit("cc-my-app", 100, {})).status, 401);
assert.equal((await setLimit("cc-my-app", 100, { ...viewer, Origin: "https://evil.example.com" })).status, 403);
for (const bad of [-1, 0, "lots", 20000]) assert.equal((await setLimit("cc-my-app", bad)).status, 400, `rejects ${bad}`);
r = await setLimit("cc-my-app", 0.4);
assert.deepEqual(await r.json(), { ok: true, limit: 0.4 });

// under the limit: nothing happens
await cost("s-app", 0.3);
assert.equal(notes("cc-my-app").length, 0);
let st = await (await call("/api/status", { headers: viewer })).json();
assert.deepEqual(st.limits, { "cc-my-app": 0.4 });
assert.deepEqual(st.overLimit, {});
assert.equal(st.defaultLimit, null);

// passing it: one terminal line and one flag for today
await cost("s-app", 0.15);
assert.equal(notes("cc-my-app").length, 1);
assert.match(notes("cc-my-app")[0].text, /\$0\.40 limit: \$0\.45 at API prices/);
st = await (await call("/api/status", { headers: viewer })).json();
assert.deepEqual(st.overLimit["cc-my-app"], { spent: 0.45, limit: 0.4 });
// spending more the same day doesn't report it again
await cost("s-app", 0.5);
assert.equal(notes("cc-my-app").length, 1, "once a day");
// the other desk has no limit
assert.equal(notes("cc-notes").length, 0);
await cost("s-notes", 3);
assert.equal(notes("cc-notes").length, 0, "no limit, no alert");

// the Usage tab marks it
let use = await usageReport(env, 1);
let row = use.rows.find((x) => x.id === "cc-my-app");
assert.equal(row.limit, 0.4);
assert.equal(row.over, true);
assert.equal(use.rows.find((x) => x.id === "cc-notes").limit, null);
assert.equal((await usageReport(env, 7)).rows.find((x) => x.id === "cc-my-app").over, false, "a daily limit isn't compared with a week");

// the morning summary lists it
const sum = await buildSummary(env);
const sec = sum.sections.find((x) => x.heading === "Spending limits");
assert.ok(sec && sec.lines.some((l) => l.includes("my-app**") && l.includes("$0.40")), JSON.stringify(sec));
assert.equal(sum.counts.overLimit, 1);

// a new limit starts fresh today; still over it, so it reports again
await setLimit("cc-my-app", 0.9);
st = await (await call("/api/status", { headers: viewer })).json();
assert.deepEqual(st.overLimit, {}, "flag cleared by the new limit");
await cost("s-app", 0.01);
assert.equal(notes("cc-my-app").length, 2);
// raising it above what was spent: no new report
await setLimit("cc-my-app", 50);
await cost("s-app", 0.01);
assert.equal(notes("cc-my-app").length, 2);

// DAILY_LIMIT_USD covers desks without their own limit
env.DAILY_LIMIT_USD = "2";
await cost("s-notes", 0.01);
assert.equal(notes("cc-notes").length, 1, "default limit applies");
assert.equal((await usageReport(env, 1)).rows.find((x) => x.id === "cc-notes").limit, 2);
assert.equal((await usageReport(env, 1)).rows.find((x) => x.id === "cc-my-app").limit, 50, "own limit wins");
delete env.DAILY_LIMIT_USD;

// removing it, and the limit outlives the desk
r = await setLimit("cc-my-app", null);
assert.deepEqual(await r.json(), { ok: true, limit: null });
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM limits").get().n, 0);
await setLimit("cc-notes", 1);
await call("/api/agents/cc-notes", { method: "DELETE", headers: viewer });
assert.equal(db.prepare("SELECT daily_usd FROM limits WHERE agent_id = 'cc-notes'").get().daily_usd, 1);

console.log("limits test passed");
