// Snooze: hides what a desk is waiting on until 1 hour / tonight / morning, then the cron brings it back.
// Run:  node test/snooze.mjs   (Node 22.13+)
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, snoozeUntil, snoozeText, wakeSnoozed, morningSummary } from "../src/index.js";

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

const at = (iso) => new Date(iso).getTime();
const env0 = { HQ_TZ: "America/New_York", SUMMARY_HOUR: "8" };

// ---- when a snooze ends (3:00 PM EST on Wed Dec 16) ----
const wed3pm = at("2026-12-16T20:00:00Z");
assert.equal(snoozeUntil("hour", wed3pm, env0).until, wed3pm + 3600_000);
assert.deepEqual(snoozeUntil("tonight", wed3pm, env0), { until: at("2026-12-17T00:00:00Z"), quiet: false }, "7 PM EST");
assert.equal(snoozeUntil("tonight", at("2026-12-16T23:50:00Z"), env0), null, "6:50 PM is too late for tonight");
assert.deepEqual(snoozeUntil("morning", wed3pm, env0), { until: at("2026-12-17T13:30:00Z"), quiet: true }, "8:30 AM tomorrow, with the summary");
assert.equal(snoozeUntil("morning", at("2026-12-16T07:00:00Z"), env0).until, at("2026-12-16T13:30:00Z"), "at 2 AM, morning is this morning");
assert.equal(snoozeUntil("morning", at("2026-03-08T01:00:00Z"), env0).until, at("2026-03-08T12:30:00Z"), "the night clocks change: 8:30 AM EDT");
assert.deepEqual(snoozeUntil("morning", wed3pm, { ...env0, SUMMARY_HOUR: "off" }), { until: at("2026-12-17T13:30:00Z"), quiet: false }, "no summary: its own alert");
assert.equal(snoozeUntil("never", wed3pm, env0), null);
assert.equal(snoozeText("Ep 0 is ready", at("2026-12-17T00:00:00Z"), wed3pm, env0), "Snoozed until 7:00 PM: Ep 0 is ready");
assert.equal(snoozeText("Ep 0 is ready", at("2026-12-17T13:30:00Z"), wed3pm, env0), "Snoozed until Thu 8:30 AM: Ep 0 is ready");

// ---- through the Worker ----
_resetSchemaForTests();
const env = { DB: new D1(), HQ_TOKEN: "agent-secret", VIEW_PASSWORD: "view-secret", ...env0 };
const base = "https://hq.example.workers.dev";
const call = (path, init = {}) => worker.fetch(new Request(base + path, init), env);
const auth = { Authorization: "Bearer agent-secret", "Content-Type": "application/json" };
const db = env.DB.db;
let r = await call("/api/login", { method: "POST", body: JSON.stringify({ password: "view-secret" }) });
const viewer = { Cookie: r.headers.get("Set-Cookie").split(";")[0], "Content-Type": "application/json" };
const checkin = (body) => call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ group: "Acme Media", ...body }) });
const row = (id) => { const a = db.prepare("SELECT status, message, detail FROM agents WHERE id = ?").get(id); return { ...a, d: JSON.parse(a.detail) }; };
const snooze = (id, choice, headers = viewer) => call(`/api/agents/${id}/snooze`, { method: "POST", headers, body: JSON.stringify({ for: choice }) });
const ask = { do: "Watch it, then upload it privately.", items: [{ t: "The video" }, { t: "Thumbnail" }] };
const msg = "Ep 0 is ready for you to watch";

await checkin({ name: "Video pipeline", status: "needs_approval", message: msg, hold: true, ask });
r = await snooze("video-pipeline", "hour", auth);
assert.equal(r.status, 401, "a bot can't snooze its own request");
r = await snooze("video-pipeline", "hour", { ...viewer, Origin: "https://evil.example" });
assert.equal(r.status, 403);
r = await snooze("video-pipeline", "whenever");
assert.equal(r.status, 400);
const before = Date.now();
r = await snooze("video-pipeline", "hour");
assert.equal(r.status, 200);
let a = row("video-pipeline");
assert.equal(a.status, "idle");
assert.match(a.message, /^Snoozed until .+: Ep 0 is ready for you to watch$/);
assert.ok(a.d.snooze.until >= before + 3600_000 && a.d.snooze.until <= Date.now() + 3600_000);
assert.equal(a.d.ask, undefined);
assert.equal(a.d.hold, undefined);
assert.deepEqual(a.d.snooze.ask.items.map((x) => x.t), ["The video", "Thumbnail"]);
assert.equal(a.d.snooze.hold, true);
const until = a.d.snooze.until;

// the bot repeating itself stays snoozed, and its latest list is kept for later
await checkin({ name: "Video pipeline", status: "needs_approval", message: msg, hold: true, ask: { ...ask, items: [...ask.items, { t: "Contact sheet" }] } });
a = row("video-pipeline");
assert.equal(a.status, "idle");
assert.equal(a.d.snooze.until, until);
assert.equal(a.d.snooze.ask.items.length, 3);
assert.equal(a.d.alert, undefined, "the repeat sends no alert");

// not yet
assert.equal(await wakeSnoozed(env, until - 60_000), 0);
assert.equal(row("video-pipeline").status, "idle");
// the cron after it ends brings it back, held, with its list and an alert
db.prepare("UPDATE agents SET detail = json_remove(detail, '$.alert') WHERE id = 'video-pipeline'").run();
assert.equal(await wakeSnoozed(env, until + 1000), 1);
a = row("video-pipeline");
assert.equal(a.status, "needs_approval");
assert.equal(a.message, msg);
assert.equal(a.d.hold, true);
assert.equal(a.d.ask.items.length, 3);
assert.equal(a.d.snooze, undefined);
assert.equal(a.d.alert.s, "needs_approval", "back with a phone alert");
assert.ok(db.prepare("SELECT 1 FROM log WHERE agent_id = 'video-pipeline' AND text LIKE 'Back from snooze%'").get(), "terminal line");
assert.equal(await wakeSnoozed(env, until + 60_000), 0, "only once");

// "Bring it back now": no alert
await snooze("video-pipeline", "morning");
assert.equal(row("video-pipeline").d.snooze.quiet, true);
db.prepare("UPDATE agents SET detail = json_remove(detail, '$.alert') WHERE id = 'video-pipeline'").run();
r = await snooze("video-pipeline", "now");
assert.equal(r.status, 200);
a = row("video-pipeline");
assert.equal(a.status, "needs_approval");
assert.equal(a.d.alert, undefined);
assert.ok(db.prepare("SELECT 1 FROM log WHERE agent_id = 'video-pipeline' AND text LIKE 'You brought it back%'").get());

// a quiet (morning) snooze comes back without its own alert: the morning summary lists it
await snooze("video-pipeline", "morning");
const m = row("video-pipeline").d.snooze.until;
assert.equal(await wakeSnoozed(env, m), 1);
assert.equal(row("video-pipeline").d.alert, undefined);

// something new while snoozed shows right away; the snooze is gone
await snooze("video-pipeline", "hour");
await checkin({ name: "Video pipeline", status: "needs_approval", message: "Ep 1 is ready for you to watch", hold: true });
a = row("video-pipeline");
assert.equal(a.status, "needs_approval");
assert.equal(a.d.snooze, undefined);
// the bot moving on clears it too, and the cron leaves it alone
await snooze("video-pipeline", "hour");
await checkin({ name: "Video pipeline", status: "working", message: "Ep 2: narration" });
assert.equal(row("video-pipeline").d.snooze, undefined);
assert.equal(await wakeSnoozed(env, Date.now() + 7200_000), 0);
// only a desk that's waiting on you can be snoozed
r = await snooze("video-pipeline", "hour");
assert.equal(r.status, 409);

// the morning summary still goes once, at half past (the cron now runs every 15 minutes)
const cron = { ...env, HQ_URL: base };
assert.equal(await morningSummary(cron, at("2026-12-17T13:00:00Z")), "not now", "8:00 AM");
assert.equal(await morningSummary(cron, at("2026-12-17T13:15:00Z")), "not now", "8:15 AM");
console.log("snooze.mjs: all checks passed");
