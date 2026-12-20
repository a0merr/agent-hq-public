// Empty output (Dec 20 2026): a bot that keeps running and checking in but produces nothing (outputWatch, noOutput).
// GoodPicks ran every day from Dec 18 to 20, checked in healthy each time, and made no pick.
// Run:  node test/output.mjs   (Node 22.13+)
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, outputWatch, buildSummary, cleanOutput, noOutput, OUTPUT_DAYS } from "../src/index.js";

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

const realNow = Date.now;
let clock = realNow();
Date.now = () => clock; // check-ins stamp updated_at with Date.now()

_resetSchemaForTests();
const env = { DB: new D1(), HQ_TOKEN: "agent-secret", VIEW_PASSWORD: "view-secret", HQ_TZ: "America/New_York",
  VAPID_PUBLIC: "k", VAPID_PRIVATE: "k", HQ_URL: "https://hq.example" };
const call = (path, init = {}) => worker.fetch(new Request("https://hq.example.workers.dev" + path, init), env);
const db = env.DB.db;
const bot = { Authorization: "Bearer agent-secret", "Content-Type": "application/json" };
const checkin = (body) => call("/api/checkin", { method: "POST", headers: bot, body: JSON.stringify(body) });
let r = await call("/api/login", { method: "POST", body: JSON.stringify({ password: "view-secret" }) });
const viewer = { Cookie: r.headers.get("Set-Cookie").split(";")[0], "Content-Type": "application/json" };
await call("/api/quiet", { method: "POST", headers: viewer, body: JSON.stringify({ on: false, from: 23, to: 7 }) });
const pushes = () => db.prepare("SELECT title, body, url, tag FROM push_msgs ORDER BY id").all();
const HOUR = 3600_000;
const DAY = 24 * HOUR;

// what a check-in may say
assert.equal(OUTPUT_DAYS, 2);
assert.deepEqual(cleanOutput({ count: 3, what: "picks" }), { count: 3, what: "picks", days: 2 });
assert.deepEqual(cleanOutput({ count: 0, what: "", days: 99 }), { count: 0, what: "results", days: 30 });
assert.equal(cleanOutput({ count: -1 }), null);
assert.equal(cleanOutput({ what: "picks" }), null);
assert.equal(cleanOutput("3"), null);
assert.equal(noOutput({ updated_at: clock }, { kind: "subagent", output: { since: 1 } }, clock + 9 * DAY), null);

const t0 = clock;
const sched = (count) => checkin({ name: "GoodPicks scheduler", group: "GoodPicks", status: "answered",
  message: "autograde_hourly finished", output: { count, what: "picks", days: 2 } });
await sched(0);
await checkin({ name: "Inbox", status: "idle", message: "Nothing new" }); // reports no output: never flagged

// a day of nothing is fine; two days of nothing while it keeps checking in is flagged once
clock = t0 + DAY;
await sched(0);
assert.equal(await outputWatch(env, clock), "none");
clock = t0 + 2 * DAY + HOUR;
await sched(0);
assert.equal(await outputWatch(env, clock), "sent to 0");
let m = pushes().at(-1);
assert.equal(m.title, "GoodPicks scheduler has made no picks in 2 days");
assert.match(m.body, /^It keeps running and checking in, so something upstream is probably blocking it/);
assert.equal(m.url, "/?tab=checkup");
assert.equal(m.tag, "output");
clock += HOUR;
await sched(0);
assert.equal(await outputWatch(env, clock), "none", "once per stretch of nothing");
assert.equal(pushes().length, 1);

// Chief's waiting list and the morning summary say it too
r = await call("/api/waiting", { headers: viewer });
const w = await r.json();
assert.deepEqual(w.empty.map((e) => [e.name, e.what, e.days]), [["GoodPicks scheduler", "picks", 2]]);
assert.equal(w.empty[0].last, t0);
const sum = await buildSummary(env, clock);
assert.ok(sum.sections.some((s) => s.heading === "Running but producing nothing" && s.lines[0].startsWith("- **GoodPicks scheduler** has made no picks in 2 days")));
assert.match(sum.headline, /1 producing nothing/);
assert.equal(sum.counts.empty, 1);
assert.deepEqual(sum.names.empty, ["GoodPicks scheduler"]);

// a run with output ends the stretch; the next stretch of nothing alerts again
clock += HOUR;
await sched(4);
assert.equal(await outputWatch(env, clock), "none");
r = await call("/api/waiting", { headers: viewer });
assert.deepEqual((await r.json()).empty, []);
const madeAt = clock;
clock = madeAt + DAY;
await sched(0);
assert.equal(await outputWatch(env, clock), "none");
clock = madeAt + 2 * DAY + HOUR;
await sched(0);
assert.equal(await outputWatch(env, clock), "sent to 0");
assert.equal(pushes().length, 2);

// a bot that stopped checking in is a missed run (missedWatch), not empty output
clock += 3 * DAY;
assert.equal(await outputWatch(env, clock), "none");
r = await call("/api/waiting", { headers: viewer });
assert.deepEqual((await r.json()).empty, []);

// two at once are one message
clock += HOUR;
await sched(5); // back to making picks: a new stretch starts here
await checkin({ name: "Job Hunter", group: "Career", status: "answered", message: "Scraped", output: { count: 0, what: "new postings", days: 1 } });
clock += DAY + HOUR;
await checkin({ name: "Job Hunter", group: "Career", status: "answered", message: "Scraped", output: { count: 0, what: "new postings", days: 1 } });
await sched(0);
clock += DAY + HOUR;
await checkin({ name: "Job Hunter", group: "Career", status: "answered", message: "Scraped", output: { count: 0, what: "new postings", days: 1 } });
await sched(0);
assert.equal(await outputWatch(env, clock), "sent to 0");
m = pushes().at(-1);
assert.equal(m.title, "2 bots are running but producing nothing");
assert.match(m.body, /^GoodPicks scheduler \(no picks in 2 days\), Job Hunter \(no new postings in 2 days\)\. /);

Date.now = realNow;
console.log("output: ok");
