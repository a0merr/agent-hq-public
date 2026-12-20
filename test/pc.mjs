// "PC offline": the page's warning (GET /api/pc) and the cron's phone alert (pcWatch).
// Run:  node test/pc.mjs   (Node 22.13+)
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, pcWatch } from "../src/index.js";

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
let reachable = true;
const SHELL_RELAY = {
  idFromName: () => "pc",
  get: () => ({ fetch: async (r) => {
    if (!reachable) throw new Error("down");
    if (new URL(r instanceof Request ? r.url : r).pathname === "/status") return Response.json(presence);
    return Response.json({});
  } }),
};
_resetSchemaForTests();
const tz = "America/New_York";
const env = { DB: new D1(), HQ_TOKEN: "agent-secret", VIEW_PASSWORD: "view-secret", HQ_TZ: tz, SHELL: "on", SHELL_RELAY,
  VAPID_PUBLIC: "k", VAPID_PRIVATE: "k", HQ_URL: "https://hq.example" };
const base = "https://hq.example.workers.dev";
const call = (path, init = {}, e = env) => worker.fetch(new Request(base + path, init), e);
const db = env.DB.db;
let r = await call("/api/login", { method: "POST", body: JSON.stringify({ password: "view-secret" }) });
const viewer = { Cookie: r.headers.get("Set-Cookie").split(";")[0], "Content-Type": "application/json" };
await call("/api/quiet", { method: "POST", headers: viewer, body: JSON.stringify({ on: false, from: 23, to: 7 }) });
const pushes = () => db.prepare("SELECT title, body, url, tag FROM push_msgs ORDER BY id").all();
const at = (iso) => new Date(iso).getTime();

// ---- the page's warning ----
assert.equal((await call("/api/pc")).status, 401);
r = await (await call("/api/pc", { headers: viewer })).json();
assert.deepEqual(r, { on: true, online: true, seen: presence.seen, bots: null });
presence = { pc: false, seen: at("2026-12-16T19:14:00Z") };
r = await (await call("/api/pc", { headers: viewer })).json();
assert.deepEqual(r, { on: true, online: false, seen: at("2026-12-16T19:14:00Z"), bots: null });
r = await (await call("/api/pc", { headers: viewer }, { ...env, SHELL: "off" })).json();
assert.deepEqual(r, { on: false }, "no PowerShell relay, no warning");
reachable = false;
r = await (await call("/api/pc", { headers: viewer })).json();
assert.equal(r.online, false);
reachable = true;

// ---- the cron's phone alert: after 3 hours, once ----
const left = at("2026-12-16T19:14:00Z"); // 2:14 PM EST
assert.equal(await pcWatch(env, left + 2 * 3600_000), "not long");
assert.equal(pushes().length, 0);
assert.equal(await pcWatch(env, left + 3 * 3600_000 + 60_000), "sent to 0");
let m = pushes().at(-1);
assert.equal(m.title, "Your PC has been offline for 3 hours");
assert.equal(m.body, "Not connected since 2:14 PM, so the bots on it aren't running. It may be asleep, off or without internet.");
assert.equal(m.url, "/?tab=checkup");
assert.equal(await pcWatch(env, left + 5 * 3600_000), "already told", "once per time it goes offline");
assert.equal(pushes().length, 1);

// back online, then offline again: a new alert, with the day when it isn't today
presence = { pc: true, seen: left + 6 * 3600_000 };
assert.equal(await pcWatch(env, left + 6 * 3600_000), "online");
const left2 = at("2026-12-17T02:00:00Z"); // 9 PM EST
presence = { pc: false, seen: left2 };
// quiet hours: it waits, then comes after them
await call("/api/quiet", { method: "POST", headers: viewer, body: JSON.stringify({ on: true, from: 23, to: 7 }) });
assert.equal(await pcWatch(env, at("2026-12-17T08:00:00Z")), "quiet", "3 AM");
assert.equal(await pcWatch(env, at("2026-12-17T12:15:00Z")), "sent to 0", "7:15 AM");
m = pushes().at(-1);
assert.equal(m.title, "Your PC has been offline for 10 hours");
assert.match(m.body, /^Not connected since Wed 9:00 PM,/);

// never connected (not set up yet), PC_OFFLINE_HOURS "off", or PowerShell off: nothing
presence = { pc: false, seen: null };
assert.equal(await pcWatch(env, Date.now()), "never seen");
assert.equal(await pcWatch({ ...env, PC_OFFLINE_HOURS: "off" }, Date.now()), "off");
assert.equal(await pcWatch({ ...env, SHELL: "off" }, Date.now()), "off");
// a shorter wait
presence = { pc: false, seen: left2 };
db.prepare("DELETE FROM meta WHERE k = 'pc_alerted'").run();
assert.equal(await pcWatch({ ...env, PC_OFFLINE_HOURS: "1" }, left2 + 3600_000 + 60_000), "sent to 0");

// the helper's connection went quiet but the PC's Python bots keep checking in (a clock jump, Dec 19 2026):
// the alert says to restart the helper, not that the PC is off, and the page gets the bots' last check-in
const left3 = at("2026-12-19T22:20:00Z"); // 5:20 PM EST
presence = { pc: false, seen: left3 };
db.prepare("DELETE FROM meta WHERE k = 'pc_alerted'").run();
await call("/api/quiet", { method: "POST", headers: viewer, body: JSON.stringify({ on: false, from: 23, to: 7 }) });
const now3 = left3 + 3 * 3600_000 + 60_000;
db.prepare("INSERT INTO agents (id, name, grp, system, status, message, updated_at) VALUES ('inbox', 'Inbox', 'Acme Media', 'Python', 'idle', '', ?)").run(now3 - 3 * 60_000);
db.prepare("INSERT INTO agents (id, name, grp, system, status, message, updated_at) VALUES ('cc', 'Claude Code: x', 'Dev', 'Claude Code', 'idle', '', ?)").run(now3);
r = await (await call("/api/pc", { headers: viewer })).json();
assert.equal(r.bots, now3 - 3 * 60_000, "the Python bots' latest check-in, not Claude Code's");
assert.equal(await pcWatch(env, now3), "sent to 0");
m = pushes().at(-1);
assert.equal(m.title, "The PowerShell helper isn't connected");
assert.match(m.body, /since 5:20 PM, so Run now and PowerShell won't work\. Restart "AgentHQ - PowerShell helper"/);
assert.equal(m.url, "/?tab=checkup");
// bots quiet too (the PC really is off): the usual alert
db.prepare("DELETE FROM meta WHERE k = 'pc_alerted'").run();
db.prepare("UPDATE agents SET updated_at = ? WHERE id = 'inbox'").run(left3 - 60_000);
assert.equal(await pcWatch(env, now3), "sent to 0");
assert.equal(pushes().at(-1).title, "Your PC has been offline for 3 hours");
console.log("pc.mjs: all checks passed");
