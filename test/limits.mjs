// Daily spending limits: set by a logged-in viewer, checked on each OTLP export, reported once a day.
// Run:  node test/limits.mjs   (Node 22.13+)
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, buildSummary, usageReport, limitState } from "../src/index.js";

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


// ---- "Stop it at the limit": off unless you tick it; then a bot.py bot asks, and is told to stop once it is past ----
{
  const post = (id, body, headers = viewer) => call(`/api/limits/${id}`, { method: "POST", headers, body: JSON.stringify(body) });
  const ask = async (query, headers = auth) => call(`/api/checkin?type=read&what=limit&${query}`, { method: "POST", headers, body: "{}" });
  const stops = async () => (await (await call("/api/status", { headers: viewer })).json()).limitStops;
  // a scheduled bot (a plain check-in; bot.py links its Claude Code session to the desk)
  await call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ name: "Job Hunter", group: "Career", system: "Claude Code", status: "working", message: "Looking", session: "sess-hunter-0001" }) });
  assert.deepEqual(await (await ask("name=Job+Hunter")).json(), { ok: true, limit: null, spent: 0, stop: false, reason: "" });
  r = await post("job-hunter", { daily_usd: 2, stop: true });
  assert.deepEqual(await r.json(), { ok: true, limit: 2, stop: true });
  assert.deepEqual(await stops(), ["job-hunter"]);
  // under the limit: it carries on
  await cost("sess-hunter-0001", 1.25);
  assert.deepEqual(await (await ask("name=Job+Hunter")).json(), { ok: true, limit: 2, spent: 1.25, stop: false, reason: "" });
  // past it: stop, with the line its desk will show; the day's one alert says it stops
  await cost("sess-hunter-0001", 0.85); // each report adds to the day's total
  r = await (await ask("name=Job+Hunter")).json();
  assert.deepEqual(r, { ok: true, limit: 2, spent: 2.1, stop: true,
    reason: "Stopped at today's $2.00 limit: $2.10 so far at API prices. It runs again tomorrow, or raise the limit on its card." });
  assert.ok(r.reason.length <= 140, "it fits a desk's line");
  assert.deepEqual(await (await ask("id=job-hunter")).json(), r, "by desk id too");
  assert.equal(notes("job-hunter").at(-1).text, "Passed today's $2.00 limit: $2.10 at API prices. It stops at the limit.");
  // unticked: over the limit, and it keeps running as it always did
  r = await post("job-hunter", { stop: false });
  assert.deepEqual(await r.json(), { ok: true, stop: false });
  assert.equal((await (await ask("name=Job+Hunter")).json()).stop, false);
  assert.deepEqual((await (await call("/api/status", { headers: viewer })).json()).limits["job-hunter"], 2, "turning it off leaves the limit");
  assert.deepEqual(await stops(), []);
  // ticked alone, with the limit already set; a higher limit lets it run again
  await post("job-hunter", { stop: true });
  assert.equal((await (await ask("name=Job+Hunter")).json()).stop, true);
  await post("job-hunter", { daily_usd: 3 });
  r = await (await ask("name=Job+Hunter")).json();
  assert.deepEqual([r.limit, r.stop], [3, false], "a new amount keeps the tick");
  assert.deepEqual(await stops(), ["job-hunter"]);
  // exactly at the limit counts as there
  await post("job-hunter", { daily_usd: 2.1 });
  assert.equal((await (await ask("name=Job+Hunter")).json()).stop, true);
  // only values that are plainly yes or no change it
  for (const stop of ["false", 0, null]) await post("job-hunter", { daily_usd: 2, stop });
  assert.deepEqual(await stops(), ["job-hunter"]);
  // removing the limit takes the tick with it
  await post("job-hunter", { daily_usd: null });
  assert.deepEqual(await stops(), []);
  assert.deepEqual(await (await ask("name=Job+Hunter")).json(), { ok: true, limit: null, spent: 2.1, stop: false, reason: "" });
  // the default limit (DAILY_LIMIT_USD) counts as its limit when it has none of its own
  await post("job-hunter", { stop: true });
  assert.equal((await limitState({ ...env, DAILY_LIMIT_USD: "1.5" }, "job-hunter")).stop, true);
  assert.equal((await limitState({ ...env, DAILY_LIMIT_USD: "50" }, "job-hunter")).stop, false);
  assert.equal((await limitState(env, "job-hunter")).stop, false, "no limit at all: nothing to stop at");
  // a desk that spent nothing isn't stopped, and one past its limit isn't either while only another desk is ticked
  await call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ name: "Quiet bot", system: "Claude Code", status: "working", session: "sess-quiet-00001" }) });
  assert.deepEqual(await limitState({ ...env, DAILY_LIMIT_USD: "1.5" }, "quiet-bot"), { limit: 1.5, spent: 0, stop: false, reason: "" });
  await cost("sess-quiet-00001", 2);
  assert.deepEqual(await limitState({ ...env, DAILY_LIMIT_USD: "1.5" }, "quiet-bot"), { limit: 1.5, spent: 2, stop: false, reason: "" });
  // yesterday's spending doesn't count today
  db.prepare("UPDATE token_usage SET day = '2020-01-01' WHERE session_id = 'sess-hunter-0001'").run();
  assert.deepEqual(await limitState({ ...env, DAILY_LIMIT_USD: "1.5" }, "job-hunter"), { limit: 1.5, spent: 0, stop: false, reason: "" });
  // who may: a bot holding the agent token can ask, but never tick or untick; and a person can't from another site
  assert.equal((await post("job-hunter", { stop: false }, auth)).status, 401);
  assert.equal((await post("job-hunter", { stop: false }, { ...viewer, Origin: "https://evil.example.com" })).status, 403);
  assert.deepEqual(await stops(), ["job-hunter"]);
  assert.equal((await ask("name=Job+Hunter", { Authorization: "Bearer nope" })).status, 401);
  assert.equal((await ask("")).status, 400, "it has to say which desk");
}

console.log("limits test passed");
