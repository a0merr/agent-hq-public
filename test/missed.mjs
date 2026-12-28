// Missed runs: a scheduled bot's next_run came and went while the PC was on (missedWatch, the cron's alert).
// Run:  node test/missed.mjs   (Node 22.13+)
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, missedWatch, buildSummary, summaryPush, RUNNING_GRACE_MS } from "../src/index.js";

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
let pcTasks = null; // the scheduled tasks the PC lists; null: it doesn't answer that (an older helper)
const asked = [];
const SHELL_RELAY = {
  idFromName: () => "pc",
  get: () => ({ fetch: async (r, init) => {
    const path = new URL(r instanceof Request ? r.url : r).pathname;
    if (path === "/status") return Response.json(presence);
    if (path === "/task") {
      asked.push(JSON.parse(init.body));
      return Response.json(pcTasks ? { ok: true, tasks: pcTasks } : {});
    }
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
assert.match(sum.sections.find((x) => x.heading === "Missed runs").lines[0], /^- \*\*Money\*\* missed its .+ run\. It catches up the next time you log on\.$/);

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

// ---- its task is still running on the PC, so it hasn't stopped (Dec 24 2026) ----
// The GoodPicks scheduler names a quiet job as its next run and reports again an hour later: a false alert most hours.
const HOUR = 60 * MIN;
const task = (bot, state, bots = [bot]) => ({ name: `AgentHQ - ${bot}`, bot, bots, state, control: true });
const detailOf = (id) => JSON.parse(db.prepare("SELECT detail FROM agents WHERE id = ?").get(id).detail);
const missedLines = async (at) => ((await buildSummary(env, at)).sections.find((x) => x.heading === "Missed runs")?.lines || []).join("\n");
const next5 = Date.now() + 5 * HOUR;
await checkin({ name: "GoodPicks scheduler", status: "answered", message: "odds_grid_refresh finished", next_run: next5 });
pcTasks = [task("GoodPicks scheduler", "Running"), task("Money", "Ready"), task("Job deadlines", "Ready", ["Applications"])];
let count = pushes().length;
asked.length = 0;
assert.equal(await missedWatch(env, next5 + 4 * MIN), "none");
assert.equal(asked.length, 0, "not late enough to ask the PC about");
// 5 minutes late: the PC is asked, before the 30 minutes are up, so the run is never shown as missed in between
assert.equal(await missedWatch(env, next5 + 6 * MIN), "running", "its task is running, so it hasn't stopped");
assert.deepEqual(asked, [{ action: "list", email: "HQ" }], "the PC is asked, once");
assert.equal(detailOf("goodpicks-scheduler").alive, next5, "noted on the desk, for every screen");
assert.equal(await missedWatch(env, next5 + 31 * MIN), "none");
assert.equal(pushes().length, count, "no alert");
assert.ok(!(await missedLines(next5 + 45 * MIN)).includes("GoodPicks scheduler"), "the morning summary doesn't call it missed");
assert.equal(await missedWatch(env, next5 + 46 * MIN), "none");
assert.equal(asked.length, 1, "not asked again about the same run");
// still running and silent for 3 hours: now it's said, once, as stuck
assert.equal(RUNNING_GRACE_MS, 3 * HOUR);
assert.equal(await missedWatch(env, next5 + 3 * HOUR - MIN), "none");
assert.equal(await missedWatch(env, next5 + 3 * HOUR + MIN), "sent to 0");
m = pushes().at(-1);
assert.match(m.title, /^GoodPicks scheduler missed its \d{1,2}:\d{2} (AM|PM) run$/);
assert.equal(m.body, "It's still running on your PC but hasn't reported for hours, so it's probably stuck. Tap to restart it from your phone.");
assert.ok((await missedLines(next5 + 4 * HOUR)).includes("GoodPicks scheduler"), "now the summary has it too");
assert.equal(await missedWatch(env, next5 + 4 * HOUR), "none", "once");

// a task that isn't running did stop: the alert, as before
const next6 = Date.now() + 10 * HOUR;
await checkin({ name: "Money", status: "idle", message: "All settled", next_run: next6 });
count = pushes().length;
assert.equal(await missedWatch(env, next6 + 6 * MIN), "none", "late and not running, but it still has its 30 minutes");
assert.equal(pushes().length, count);
assert.equal(await missedWatch(env, next6 + 31 * MIN), "sent to 0");
assert.match(pushes().at(-1).title, /^Money missed its/);
assert.equal(pushes().at(-1).body, "Your PC is on, so it has probably stopped. Tap to restart it from your phone.");

// a desk is matched to its task by the PC's own list (Applications is run by "AgentHQ - Job deadlines")
const next7 = Date.now() + 14 * HOUR;
await checkin({ name: "Applications", status: "idle", message: "7 to submit", next_run: next7 });
pcTasks = [task("Job deadlines", "Running", ["Applications"])];
count = pushes().length;
assert.equal(await missedWatch(env, next7 + 31 * MIN), "running");
assert.equal(pushes().length, count);
// two at once, one stuck and one stopped: one message that says both
const next8 = Date.now() + 20 * HOUR;
await checkin({ name: "Money", status: "idle", message: "All settled", next_run: next8 });
assert.equal(await missedWatch(env, next8 + 31 * MIN), "sent to 0");
m = pushes().at(-1);
assert.equal(m.title, "2 bots missed a run");
assert.equal(m.body, "Applications, Money. Your PC is on, so they have probably stopped or got stuck. Tap to restart them from your phone.");

// the morning summary: several missed runs at once is one event (the PC was off, usually), so one line, not one a bot.
// The count, the headline and the phone's names still go by the bots.
const many = await buildSummary(env, next8 + 40 * MIN);
const ml = many.sections.find((x) => x.heading === "Missed runs").lines;
assert.equal(ml.length, 1);
assert.match(ml[0], /^- \*\*4 bots missed a run\*\* since .+ (AM|PM): Applications, GoodPicks scheduler, Job deadlines, Money\. They catch up the next time you log on\.$/);
assert.equal(many.counts.missed, 4);
assert.match(many.headline, /4 missed runs/);
assert.deepEqual(many.names.missed, ["Applications", "GoodPicks scheduler", "Job deadlines", "Money"]);
pcTasks = null;

// Your PC is off because you turned it off (Dec 25 2026: its helper said "bye" as Windows closed, with you at the
// keyboard). The same four bots are paused, not missing runs: the summary says so once, and nothing counts as missed.
{
  const then = next8 + 40 * MIN;
  const off = next8 - 6 * HOUR;
  presence = { pc: false, seen: off - 20_000, bye: { at: off, why: "off", idle: 5 } };
  const s = await buildSummary(env, then);
  assert.equal(s.sections.find((x) => x.heading === "Missed runs"), undefined);
  const pl = s.sections.find((x) => x.heading === "Paused").lines;
  assert.equal(pl.length, 1);
  assert.match(pl[0], /^- \*\*4 bots paused\*\* since .+ (AM|PM): you turned your PC off\. Applications, GoodPicks scheduler, Job deadlines and Money catch up when you sign in again\.$/);
  assert.deepEqual([s.counts.missed, s.counts.paused], [0, 4]);
  assert.match(s.headline, /4 bots paused/);
  assert.doesNotMatch(s.headline, /missed/);
  assert.deepEqual([s.names.missed, s.names.paused], [[], ["Applications", "GoodPicks scheduler", "Job deadlines", "Money"]]);
  assert.match(s.markdown, /## Paused\n- \*\*4 bots paused\*\*/);
  const push = summaryPush(s);
  assert.match(push.body, /Your PC is off, as you left it: 4 bots paused\./);
  assert.doesNotMatch(`${push.title} ${push.body}`, /[Mm]issed/);
  assert.equal(await missedWatch(env, then), "pc offline", "and the missed-run alert stays out of it, as for any PC that's off");
  // signed out, with one bot due
  presence = { pc: false, seen: off - 20_000, bye: { at: off, why: "logoff", idle: 0 } };
  db.prepare("UPDATE agents SET updated_at = ? WHERE id IN ('applications', 'goodpicks-scheduler', 'job-deadlines')").run(then);
  const one = await buildSummary(env, then);
  assert.match(one.sections.find((x) => x.heading === "Paused").lines[0], /^- \*\*1 bot paused\*\* since .+: you signed out of your PC\. Money catches up when you sign in again\.$/);
  // nothing due yet: the summary still says why nothing ran
  const early = await buildSummary(env, next8 - 60 * MIN);
  assert.match(early.sections.find((x) => x.heading === "Paused").lines[0], /^- \*\*Your PC is off\*\* since .+ (AM|PM): you signed out\. Its bots run again when you sign in\.$/);
  assert.deepEqual([early.counts.paused, early.names.paused], [0, []]);
  assert.doesNotMatch(early.headline, /paused/);
  assert.match(summaryPush(early).body, /Your PC is off, as you left it\./);
  // the same PC gone without a goodbye (a crash, sleep, no internet), or shut down with nobody there: missed runs, as before
  for (const bye of [undefined, { at: off, why: "off", idle: 7200 }]) {
    presence = { pc: false, seen: off - 20_000, ...(bye ? { bye } : {}) };
    const m2 = await buildSummary(env, then);
    assert.equal(m2.sections.find((x) => x.heading === "Paused"), undefined);
    assert.match(m2.sections.find((x) => x.heading === "Missed runs").lines[0], /\*\*Money\*\* missed its/);
    assert.deepEqual([m2.counts.missed, "paused" in m2.counts, "paused" in m2.names], [1, false, false]);
  }
  // the phone's approval page (it asks now, so with a run that came due two hours ago): nothing to restart while paused
  const due = Date.now() - 2 * HOUR;
  db.prepare("UPDATE agents SET updated_at = ?, detail = json_set(detail, '$.nextRun', ?) WHERE id = 'money'").run(due - HOUR, due);
  presence = { pc: false, seen: due - HOUR, bye: { at: due - HOUR + 20_000, why: "off", idle: 5 } };
  let w = await (await call("/api/waiting", { headers: viewer })).json();
  assert.deepEqual([w.missed, w.paused], [[], 1]);
  presence = { pc: false, seen: due - HOUR };
  w = await (await call("/api/waiting", { headers: viewer })).json();
  assert.deepEqual([w.missed.map((x) => x.name), "paused" in w], [["Money"], false]);
  presence = { pc: true, seen: Date.now() };
}

// no PowerShell relay: no way to know the PC is on, so no alert
assert.equal(await missedWatch({ ...env, SHELL: "off" }, next4 + 120 * MIN), "off");
console.log("missed.mjs: all passed");
