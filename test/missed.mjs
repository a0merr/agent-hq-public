// Missed runs: a scheduled bot's next_run came and went while the PC was on (missedWatch, the cron's alert).
// Run:  node test/missed.mjs   (Node 22.13+)
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, missedWatch, buildSummary } from "../src/index.js";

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

let presence = { pc: true, seen: Date.now() };
const SHELL_RELAY = {
  idFromName: () => "pc",
  get: () => ({ fetch: async (r) => {
    if (new URL(r instanceof Request ? r.url : r).pathname === "/status") return Response.json(presence);
    return Response.json({});
  } }),
};
_resetSchemaForTests();
const env = { DB: new D1(), HQ_TOKEN: "agent-secret", VIEW_PASSWORD: "view-secret", HQ_TZ: "America/New_York",
  SHELL: "on", SHELL_RELAY, VAPID_PUBLIC: "k", VAPID_PRIVATE: "k", HQ_URL: "https://hq.example" };
const call = (path, init = {}) => worker.fetch(new Request("https://hq.example.workers.dev" + path, init), env);
const db = env.DB.db;
const bot = { Authorization: "Bearer agent-secret", "Content-Type": "application/json" };
const checkin = (body) => call("/api/checkin", { method: "POST", headers: bot, body: JSON.stringify(body) });
let r = await call("/api/login", { method: "POST", body: JSON.stringify({ password: "view-secret" }) });
const viewer = { Cookie: r.headers.get("Set-Cookie").split(";")[0], "Content-Type": "application/json" };
await call("/api/quiet", { method: "POST", headers: viewer, body: JSON.stringify({ on: false, from: 23, to: 7 }) });
const pushes = () => db.prepare("SELECT title, body, url, tag FROM push_msgs ORDER BY id").all();
const MIN = 60_000;

const t0 = Date.now();
const next = t0 + 60 * MIN; // "I check again in an hour"
await checkin({ name: "Money", status: "idle", message: "All settled", next_run: next, schedule: "Hourly" });
await checkin({ name: "Inbox", status: "idle", message: "Nothing new" }); // no next_run: never flagged

// the PC has to be seen online for 30 minutes first, so bots catching up after it wakes aren't flagged
assert.equal(await missedWatch(env, t0), "pc just came back");
assert.equal(await missedWatch(env, t0 + 20 * MIN), "pc just came back");
assert.equal(await missedWatch(env, t0 + 40 * MIN), "none", "not due yet");
assert.equal(await missedWatch(env, next + 29 * MIN), "none", "30 minutes' grace");
assert.equal(await missedWatch(env, next + 31 * MIN), "sent to 0");
let m = pushes().at(-1);
assert.match(m.title, /^Money missed its \d{1,2}:\d{2} (AM|PM) run$/);
assert.match(m.body, /^Your PC is on, so it has probably stopped/);
assert.equal(m.url, "/approve.html?agent=money"); // Restart from the phone
assert.equal(m.tag, "missed");
assert.equal(await missedWatch(env, next + 60 * MIN), "none", "once per missed run");
assert.equal(pushes().length, 1);
const sum = await buildSummary(env, next + 60 * MIN);
assert.ok(JSON.stringify(sum).includes("Money"), "the morning summary still lists it");

// it checks in again: fine; then a new run is missed -> a new alert, two at once are one message
const next2 = Date.now() + 60 * MIN;
await checkin({ name: "Money", status: "idle", message: "All settled", next_run: next2, schedule: "Hourly" });
await checkin({ name: "GoodPicks scheduler", status: "answered", message: "autograde_hourly finished", next_run: next2 });
assert.equal(await missedWatch(env, next2 - 5 * MIN), "none");
assert.equal(await missedWatch(env, next2 + 31 * MIN), "sent to 0");
m = pushes().at(-1);
assert.equal(m.title, "2 bots missed a run");
assert.match(m.body, /^GoodPicks scheduler, Money\. Your PC is on/);
assert.equal(m.url, "/approve.html"); // lists both, each with Restart

// a bot stuck on "working" past its next run counts too
const next3 = Date.now() + 60 * MIN;
await checkin({ name: "Job deadlines", status: "working", message: "Checking", next_run: next3 });
assert.equal(await missedWatch(env, next3 + 31 * MIN), "sent to 0");
assert.match(pushes().at(-1).title, /^Job deadlines missed its/);

// PC offline: pcWatch's job, not this one; back online it waits 30 minutes again
const next4 = Date.now() + 60 * MIN;
await checkin({ name: "Money", status: "idle", message: "All settled", next_run: next4 });
presence = { pc: false, seen: next4 };
assert.equal(await missedWatch(env, next4 + 31 * MIN), "pc offline");
presence = { pc: true, seen: next4 + 40 * MIN };
assert.equal(await missedWatch(env, next4 + 40 * MIN), "pc just came back");
assert.equal(await missedWatch(env, next4 + 60 * MIN), "pc just came back");
// quiet hours hold it; it comes after them
const hourAt = (t) => Number(new Intl.DateTimeFormat("en-US", { timeZone: env.HQ_TZ, hour: "numeric", hourCycle: "h23" }).format(t)) % 24;
const qh = hourAt(next4 + 75 * MIN);
await call("/api/quiet", { method: "POST", headers: viewer, body: JSON.stringify({ on: true, from: qh, to: (qh + 1) % 24 }) });
const n = pushes().length;
assert.equal(await missedWatch(env, next4 + 75 * MIN), "quiet");
await call("/api/quiet", { method: "POST", headers: viewer, body: JSON.stringify({ on: false, from: 23, to: 7 }) });
assert.equal(await missedWatch(env, next4 + 90 * MIN), "sent to 0");
assert.equal(pushes().length, n + 1);
assert.match(pushes().at(-1).title, /^Money missed its/);

// no PowerShell relay: no way to know the PC is on, so no alert
assert.equal(await missedWatch({ ...env, SHELL: "off" }, next4 + 120 * MIN), "off");
console.log("missed.mjs: all passed");
