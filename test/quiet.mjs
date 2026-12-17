// Quiet hours: phone alerts in those hours wait, then come as one message when they end.
// Run:  node test/quiet.mjs   (Node 22.13+)
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, isQuiet, quietCatchup, QUIET_DEFAULT } from "../src/index.js";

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
const tz = "America/New_York";

// ---- which hours are quiet (11 PM to 7 AM by default) ----
assert.deepEqual(QUIET_DEFAULT, { on: true, from: 23, to: 7 });
assert.equal(isQuiet(QUIET_DEFAULT, at("2026-12-17T04:30:00Z"), tz), true, "11:30 PM");
assert.equal(isQuiet(QUIET_DEFAULT, at("2026-12-17T11:59:00Z"), tz), true, "6:59 AM");
assert.equal(isQuiet(QUIET_DEFAULT, at("2026-12-17T12:00:00Z"), tz), false, "7:00 AM");
assert.equal(isQuiet(QUIET_DEFAULT, at("2026-12-17T03:59:00Z"), tz), false, "10:59 PM");
assert.equal(isQuiet({ on: true, from: 13, to: 15 }, at("2026-12-16T19:00:00Z"), tz), true, "2 PM in a daytime window");
assert.equal(isQuiet({ on: false, from: 23, to: 7 }, at("2026-12-17T04:30:00Z"), tz), false, "off");
assert.equal(isQuiet({ on: true, from: 5, to: 5 }, at("2026-12-17T10:30:00Z"), tz), false, "an empty window");

// ---- through the Worker ----
_resetSchemaForTests();
// fake push keys with no phones: each alert is still recorded in push_msgs, which is what we check
const env = { DB: new D1(), HQ_TOKEN: "agent-secret", VIEW_PASSWORD: "view-secret", HQ_TZ: tz, VAPID_PUBLIC: "k", VAPID_PRIVATE: "k", HQ_URL: "https://hq.example" };
const base = "https://hq.example.workers.dev";
const call = (path, init = {}) => worker.fetch(new Request(base + path, init), env);
const auth = { Authorization: "Bearer agent-secret", "Content-Type": "application/json" };
const db = env.DB.db;
let r = await call("/api/login", { method: "POST", body: JSON.stringify({ password: "view-secret" }) });
const viewer = { Cookie: r.headers.get("Set-Cookie").split(";")[0], "Content-Type": "application/json" };
const checkin = (body) => call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ group: "Ops", ...body }) });
const setQuiet = (q, headers = viewer) => call("/api/quiet", { method: "POST", headers, body: JSON.stringify(q) });
const pushes = () => db.prepare("SELECT title, body, url, tag FROM push_msgs ORDER BY id").all();
const held = () => JSON.parse(db.prepare("SELECT v FROM meta WHERE k = 'quiet_held'").get()?.v || "[]");
const settle = () => new Promise((ok) => setTimeout(ok, 30)); // check-in alerts go out in the background

r = await call("/api/quiet", { headers: viewer });
assert.deepEqual({ ...(await r.json()), now: undefined }, { on: true, from: 23, to: 7, now: undefined }, "the default");
assert.equal((await call("/api/quiet")).status, 401);
assert.equal((await setQuiet({ on: true, from: 1, to: 2 }, auth)).status, 401, "a bot can't change them");
assert.equal((await setQuiet({ on: true, from: 1, to: 2 }, { ...viewer, Origin: "https://evil.example" })).status, 403);
assert.equal((await setQuiet({ on: true, from: 25, to: 2 })).status, 400);

// quiet right now: a window around the current hour
const hourNow = Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", hourCycle: "h23" }).format(Date.now())) % 24;
r = await setQuiet({ on: true, from: hourNow, to: (hourNow + 2) % 24 });
assert.equal(r.status, 200);
assert.equal((await r.json()).now, true);

await checkin({ name: "Applications", status: "needs_approval", message: "Acme Bio closes Dec 21", hold: true });
await checkin({ name: "Grader", status: "error", message: "ESPN didn't answer" });
await checkin({ name: "Inbox", status: "needs_approval", message: "2 important emails" });
await settle();
assert.equal(pushes().length, 0, "nothing goes to the phone in quiet hours");
assert.deepEqual(held().map((x) => x.name), ["Applications", "Grader", "Inbox"]);
assert.equal(await quietCatchup(env, Date.now()), "quiet", "still quiet: keeps waiting");

// the Inbox gets handled overnight; the others still need you when quiet hours end
await checkin({ name: "Inbox", status: "idle", message: "No important unread email" });
const after = Date.now() + 3 * 3600_000;
assert.equal(await quietCatchup(env, after), "sent to 0");
const msg = pushes().at(-1);
assert.equal(msg.title, "While alerts were quiet: 2 things need you");
assert.equal(msg.body, "Waiting on you: Applications. Stopped with an error: Grader. Tap to see them in Check-up.");
assert.equal(msg.url, "/?tab=checkup");
assert.deepEqual(held(), [], "sent once");
assert.equal(await quietCatchup(env, after + 900_000), "nothing held");

// all handled by morning: no message
await checkin({ name: "Scorer", status: "error", message: "ESPN didn't answer" });
await settle();
assert.deepEqual(held().map((x) => x.name), ["Scorer"]);
await checkin({ name: "Scorer", status: "idle", message: "Scored 4 games" });
assert.equal(await quietCatchup(env, after), "all handled");

// the morning summary went out after they came up: it already listed them
await checkin({ name: "Picker", status: "error", message: "Timed out" });
await settle();
db.prepare("INSERT INTO push_msgs (ts, title, body, url, tag) VALUES (?, 'Morning summary', '', '/', 'summary-2026-12-17')").run(Date.now() + 1000);
assert.equal(await quietCatchup(env, after), "the morning summary covered it");

// outside quiet hours alerts go straight out
r = await setQuiet({ on: true, from: (hourNow + 3) % 24, to: (hourNow + 5) % 24 });
assert.equal((await r.json()).now, false);
const before = pushes().length;
await checkin({ name: "Money", status: "error", message: "Kalshi didn't answer" });
await settle();
assert.equal(pushes().length, before + 1);
assert.match(pushes().at(-1).title, /Money stopped with an error/);
assert.deepEqual(held(), []);

// off: always straight out
await setQuiet({ on: false, from: hourNow, to: (hourNow + 2) % 24 });
await checkin({ name: "Money", status: "needs_approval", message: "Settle 1 bet" });
await settle();
assert.equal(pushes().length, before + 2);
console.log("quiet.mjs: all checks passed");
