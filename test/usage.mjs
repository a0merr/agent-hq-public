// Usage (runs and tokens per bot) and the 14-day bot review.
// Run:  node test/usage.mjs   (Node 22.13+)
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, botReview, usageReport, buildSummary } from "../src/index.js";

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

// an old status change already in the events table is counted once, on its own day
db.exec(`CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, name TEXT NOT NULL,
  status TEXT NOT NULL, message TEXT NOT NULL DEFAULT '', ts INTEGER NOT NULL)`);
const tenDaysAgo = Date.now() - 10 * 86_400_000;
db.prepare("INSERT INTO events (agent_id, name, status, message, ts) VALUES ('old-bot', 'Old Bot', 'working', '', ?)").run(tenDaysAgo);

let r = await call("/api/login", { method: "POST", body: JSON.stringify({ password: "view-secret" }) });
const viewer = { Cookie: r.headers.get("Set-Cookie").split(";")[0] };

// a Claude Code session: its prompt maps session -> desk
const hook = (event, extra = {}) => call("/api/checkin", { method: "POST", headers: auth,
  body: JSON.stringify({ session_id: "sess-1", cwd: "C:\\Users\\you\\agent-hq", hook_event_name: event, ...extra }) });
assert.equal((await hook("UserPromptSubmit")).status, 204);
await hook("Stop");
await hook("UserPromptSubmit");
// a plain bot runs twice
for (const status of ["working", "answered", "working", "answered"]) {
  await call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ name: "Job Hunter", group: "Career", status }) });
}
db.prepare("INSERT INTO agents (id, name, grp, system, status, message, updated_at, detail) VALUES ('old-bot', 'Old Bot', 'Ops', 'Python', 'idle', '', ?, '{}')").run(tenDaysAgo);
db.prepare("INSERT INTO agents (id, name, grp, system, status, message, updated_at, detail) VALUES ('ghost', 'Ghost', 'Ops', 'Python', 'idle', '', ?, '{}')").run(tenDaysAgo - 10 * 86_400_000);
db.prepare("INSERT INTO agents (id, name, grp, system, status, message, updated_at, detail) VALUES ('pinger', 'Pinger', 'Ops', 'Python', 'idle', '', ?, '{}')").run(Date.now());
db.prepare("INSERT INTO activity (day, agent_id, runs, changes) VALUES ('2026-11-01', 'ghost', 1, 1)").run();

// OpenTelemetry metrics (OTLP/JSON), the way Claude Code sends them
const point = (type, value, session = "sess-1") => ({
  attributes: [{ key: "session.id", value: { stringValue: session } }, { key: "type", value: { stringValue: type } },
    { key: "model", value: { stringValue: "claude-opus" } }, { key: "user.email", value: { stringValue: "me@example.com" } }],
  asDouble: value, timeUnixNano: "1",
});
const otlp = (metrics) => call("/api/checkin?type=otlp", { method: "POST", headers: auth,
  body: JSON.stringify({ resourceMetrics: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: "claude-code" } }] },
    scopeMetrics: [{ scope: { name: "com.anthropic.claude_code" }, metrics }] }] }) });
r = await otlp([
  { name: "claude_code.token.usage", unit: "tokens", sum: { aggregationTemporality: 1, isMonotonic: true,
    dataPoints: [point("input", 1200), point("output", 300), point("cacheRead", 50000), point("input", 99, "sess-unknown")] } },
  { name: "claude_code.cost.usage", unit: "USD", sum: { aggregationTemporality: 1, dataPoints: [{ ...point("", 0.42), attributes: point("", 0).attributes.slice(0, 1) }] } },
  { name: "claude_code.lines_of_code.count", sum: { dataPoints: [point("added", 40)] } },
]);
assert.equal(r.status, 200);
assert.deepEqual(await r.json(), {});
await otlp([{ name: "claude_code.token.usage", sum: { aggregationTemporality: 1, dataPoints: [point("output", 200)] } }]);
// cumulative counters add only what grew
const cum = (v) => otlp([{ name: "gemini_cli.token.usage", sum: { aggregationTemporality: 2, dataPoints: [point("input", v, "gem-1")] } }]);
await cum(100); await cum(160); await cum(40); // 100, +60, then a restart: +40
assert.equal(db.prepare("SELECT amount FROM token_usage WHERE session_id = 'gem-1'").get().amount, 200);
// nothing but numbers is stored
const stored = JSON.stringify(db.prepare("SELECT * FROM token_usage").all());
assert.ok(!stored.includes("me@example.com") && !stored.includes("claude-opus"));
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM token_usage WHERE kind = 'added'").get().n, 0);
// auth and format
assert.equal((await call("/api/checkin?type=otlp", { method: "POST", body: "{}" })).status, 401);
assert.equal((await call("/api/checkin?type=otlp", { method: "POST", headers: { ...auth, "Content-Type": "application/x-protobuf" }, body: "x" })).status, 415);

// the Usage tab
assert.equal((await call("/api/usage")).status, 401);
const use = await (await call("/api/usage?days=1", { headers: viewer })).json();
const cc = use.rows.find((x) => x.id === "cc-agent-hq");
assert.equal(cc.runs, 2);
assert.deepEqual(cc.tokens, { input: 1200, output: 500, cacheRead: 50000 });
assert.equal(cc.total, 51700);
assert.equal(cc.cost, 0.42);
assert.equal(use.rows[0].id, "cc-agent-hq", "most tokens first");
assert.equal(use.rows.find((x) => x.id === "job-hunter").runs, 2);
assert.ok(use.rows.some((x) => x.name === "Sessions not matched to a desk" && x.total === 299));
assert.equal(use.total.runs, 4);
assert.ok(use.tokensOn);
assert.ok(!use.rows.some((x) => x.id === "old-bot"), "nothing today");
assert.ok((await usageReport(env, 30)).rows.some((x) => x.id === "old-bot"), "but in the last 30 days");

// a bot run (scripts/bot.py, hooks off) sends its Claude Code session with a check-in: that session's tokens
// land on its desk instead of "Sessions not matched to a desk". A malformed id is ignored.
const linkSession = (session) => call("/api/checkin", { method: "POST", headers: auth,
  body: JSON.stringify({ name: "Job Hunter", group: "Career", system: "Claude Code", status: "working", log: false, session }) });
assert.equal((await linkSession("x'; DROP TABLE sessions; --")).status, 200);
assert.equal((await linkSession("sess-unknown")).status, 200);
const linked = await usageReport(env, 1);
assert.equal(linked.rows.find((x) => x.id === "job-hunter").total, 99);
assert.ok(linked.rows.some((x) => x.name === "Sessions not matched to a desk" && x.total === 200), "only gem-1 is left unmatched");
assert.equal(db.prepare("SELECT ended FROM sessions WHERE session_id = 'sess-unknown'").get().ended, 1, "a bot run's session never keeps a folder desk open");

// the 14-day review
assert.equal((await call("/api/review")).status, 401);
const rv = await (await call("/api/review", { headers: viewer })).json();
const label = (id) => rv.bots.find((b) => b.id === id)?.label;
assert.equal(label("job-hunter"), "new");
assert.equal(label("old-bot"), "light", "first seen 10 days ago, active 1 day");
assert.equal(label("ghost"), "quiet", "nothing in 14 days");
assert.equal(label("pinger"), "light", "checked in lately with no tracked runs: not quiet");
assert.deepEqual(rv.counts, { active: 0, light: 2, quiet: 1, new: 2 });
assert.equal(rv.bots[0].id, "ghost", "quiet bots first");
for (let i = 1; i <= 6; i++) db.prepare("INSERT OR IGNORE INTO activity (day, agent_id, runs, changes) VALUES (?, 'old-bot', 1, 1)")
  .run(new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10));
assert.equal((await botReview(env)).bots.find((b) => b.id === "old-bot").label, "active");
assert.ok(rv.trackingSince <= rv.today);

// Friday's morning summary carries the review
// 9 AM Friday, Eastern time: the coming Friday (today, on a Friday). A fixed date (Dec 18 2026) broke this test on
// Dec 24: Ghost is last seen 20 days before the real today, which by then fell inside that Friday's 14 days.
const fridayAt = new Date();
fridayAt.setUTCHours(14, 0, 0, 0);
fridayAt.setUTCDate(fridayAt.getUTCDate() + ((5 - fridayAt.getUTCDay() + 7) % 7));
const friday = fridayAt.getTime();
const fri = await buildSummary(env, friday);
const sec = fri.sections.find((x) => x.heading === "Weekly bot review");
assert.ok(sec && /quiet/.test(sec.lines.join("\n")) && sec.lines.some((l) => l.includes("**Ghost**")));
const thu = await buildSummary(env, friday - 86_400_000);
assert.ok(!thu.sections.some((x) => x.heading === "Weekly bot review"));

console.log("usage test passed");
