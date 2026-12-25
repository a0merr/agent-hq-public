// "PC offline": the page's warning (GET /api/pc) and the cron's phone alert (pcWatch).
// Run:  node test/pc.mjs   (Node 22.13+)
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, pcWatch, pcBackWatch, outageWhy, whyEvents, OUTAGE_MIN_MS, OUTAGE_ASK_MS, OUTAGE_SHOWN_MS } from "../src/index.js";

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
const pcAsked = []; // what the HQ asked the PC
let pcAnswer = null; // what the PC says back
let reachable = true;
const SHELL_RELAY = {
  idFromName: () => "pc",
  get: () => ({ fetch: async (r, init) => {
    if (!reachable) throw new Error("down");
    if (new URL(r instanceof Request ? r.url : r).pathname === "/status") return Response.json(presence);
    if (new URL(r instanceof Request ? r.url : r).pathname === "/task") {
      pcAsked.push(await (r instanceof Request ? r : new Request(r, init)).json());
      return Response.json(pcAnswer ?? {});
    }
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

// ---- why the PC went off: once it is back, the HQ asks what Windows logged and says so ----
{
  const MIN = 60_000;
  const meta = (k) => { const v = db.prepare("SELECT v FROM meta WHERE k = ?").get(k)?.v; return v ? JSON.parse(v) : null; };
  db.prepare("DELETE FROM meta WHERE k IN ('pc_gone', 'pc_outages')").run();
  const off = at("2026-12-25T02:35:00Z"); // 9:35 PM EST, Dec 24
  const back = off + 69 * MIN; // 10:44 PM
  const now = back + 6 * MIN;
  const startMenu = { t: off + 56_000, kind: "off", by: "start_menu", user: "sam" };

  // online with nothing to explain: nothing is asked
  presence = { pc: true, seen: off };
  assert.equal(await pcBackWatch(env, off), "online");
  assert.equal(pcAsked.length, 0);
  // offline: it notes since when, and asks nothing (the PC can't answer)
  presence = { pc: false, seen: off };
  assert.equal(await pcBackWatch(env, off + 15 * MIN), "offline");
  assert.equal(await pcBackWatch(env, off + 30 * MIN), "offline");
  assert.deepEqual(meta("pc_gone"), { seen: off });
  assert.equal(pcAsked.length, 0);
  // back, but the helper hasn't answered yet (an older helper, or still starting): it asks again next time
  presence = { pc: true, seen: now };
  pcAnswer = { ok: false, error: "Unknown request." };
  assert.equal(await pcBackWatch(env, now), "back, no answer yet");
  for (const half of [{ ok: true }, { ok: true, events: "none" }]) { // an answer with no list of events isn't one
    pcAnswer = half;
    assert.equal(await pcBackWatch(env, now), "back, no answer yet");
  }
  assert.deepEqual(pcAsked.at(-1), { action: "why", since: off - 10 * MIN, email: "HQ" }, "it asks from a little before the PC went quiet");
  assert.deepEqual(meta("pc_gone"), { seen: off, back: now });
  assert.equal(meta("pc_outages"), null);
  // it answers: the outage is kept with its reason, from when the helper reconnected
  pcAnswer = { ok: true, events: [startMenu], started: back - 20_000, linked: back };
  assert.equal(await pcBackWatch(env, now + 15 * MIN), "told");
  assert.equal(meta("pc_gone"), null);
  assert.deepEqual(meta("pc_outages"), [{ off, on: back, why: "It was shut down from the Start menu, signed in as sam." }]);
  assert.equal(await pcBackWatch(env, now + 30 * MIN), "online", "told once");
  // the page gets it for 12 hours, and Chief reads the last few from the status
  const realNow = Date.now;
  Date.now = () => back + 3600_000;
  r = await (await call("/api/pc", { headers: viewer })).json();
  assert.deepEqual(r.last, { off, on: back, why: "It was shut down from the Start menu, signed in as sam." });
  Date.now = () => back + OUTAGE_SHOWN_MS + 1;
  r = await (await call("/api/pc", { headers: viewer })).json();
  assert.equal(r.last, undefined, "an old one isn't shown as news");
  Date.now = realNow;
  r = await (await call("/api/status", { headers: viewer })).json();
  assert.deepEqual(r.outages, [{ off, on: back, why: "It was shut down from the Start menu, signed in as sam." }]);

  // a PC that never says why is recorded once the HQ has asked for 45 minutes, and then it stops asking
  const off2 = at("2026-12-25T10:00:00Z");
  presence = { pc: false, seen: off2 };
  await pcBackWatch(env, off2 + 15 * MIN);
  presence = { pc: true, seen: off2 + 60 * MIN };
  pcAnswer = null;
  assert.equal(await pcBackWatch(env, off2 + 60 * MIN), "back, no answer yet");
  assert.equal(await pcBackWatch(env, off2 + 60 * MIN + OUTAGE_ASK_MS - 1), "back, no answer yet");
  assert.equal(await pcBackWatch(env, off2 + 60 * MIN + OUTAGE_ASK_MS), "told");
  assert.deepEqual(meta("pc_outages")[0], { off: off2, on: off2 + 60 * MIN, why: "The HQ couldn't read Windows' log on your PC, so it can't say why." });
  assert.equal(meta("pc_outages").length, 2, "the one before is still there");
  // the helper's connection dropping for a few minutes isn't an outage worth a line
  const off3 = at("2026-12-25T15:00:00Z");
  presence = { pc: false, seen: off3 };
  await pcBackWatch(env, off3 + 4 * MIN);
  presence = { pc: true, seen: off3 + 5 * MIN };
  pcAnswer = { ok: true, events: [], started: off3 - 3600_000, linked: off3 + OUTAGE_MIN_MS - 1 };
  assert.equal(await pcBackWatch(env, off3 + 6 * MIN), "too short");
  assert.equal(meta("pc_outages").length, 2);
  assert.equal(meta("pc_gone"), null);
  // a reconnect time that can't be right (before it left, or in the future) isn't believed: the cron's own sighting is
  const off4 = at("2026-12-25T18:00:00Z");
  for (const linked of [off4 - 1, off4 + 9 * 3600_000, "soon"]) {
    presence = { pc: false, seen: off4 };
    await pcBackWatch(env, off4 + 15 * MIN);
    presence = { pc: true, seen: off4 + 30 * MIN };
    pcAnswer = { ok: true, events: [], linked };
    assert.equal(await pcBackWatch(env, off4 + 30 * MIN), "told");
    assert.equal(meta("pc_outages")[0].on, off4 + 30 * MIN, String(linked));
  }
  assert.equal(meta("pc_outages").filter((o) => o.off === off4).length, 1, "the same outage is kept once");
  // only the last 8 are kept
  for (let i = 0; i < 10; i++) {
    const o = at("2026-12-26T00:00:00Z") + i * 3600_000;
    presence = { pc: false, seen: o };
    await pcBackWatch(env, o + 15 * MIN);
    presence = { pc: true, seen: o + 30 * MIN };
    await pcBackWatch(env, o + 30 * MIN);
  }
  assert.equal(meta("pc_outages").length, 8);
  // the relay itself unreachable, or the watch turned off with the relay
  reachable = false;
  assert.equal(await pcBackWatch(env, now), "relay unreachable");
  reachable = true;
  assert.equal(await pcBackWatch({ ...env, SHELL: "off" }, now), "off");

  // ---- the sentences: every word is the HQ's own ----
  const tz2 = "America/New_York";
  const why = (events, extra = {}) => outageWhy(off, back, { events, ...extra }, now, tz2);
  const OFF_UNLOGGED_EARLY = "It went off, but Windows' log doesn't say how: there is no shutdown, crash or sleep in it, only Windows starting again.";
  const ev = (kind, by, more = {}) => ({ t: off + MIN, kind, by, user: "sam", ...more });
  assert.equal(why([ev("off", "start_menu")]), "It was shut down from the Start menu, signed in as sam.");
  assert.equal(why([ev("restart", "start_menu")]), "It was restarted from the Start menu, signed in as sam.");
  assert.equal(why([ev("off", "desktop")]), "It was shut down from the desktop, signed in as sam.");
  assert.equal(why([ev("restart", "update")]), "Windows Update restarted it.");
  assert.equal(why([ev("off", "update")]), "Windows Update shut it down.");
  assert.equal(why([ev("restart", "sign_in_screen", { user: "WsiAccount" })]), "It was restarted from the sign-in screen.");
  assert.equal(why([ev("off", "command")]), "A shutdown command shut it down, signed in as sam (a script, or typed in a terminal).");
  assert.equal(why([ev("restart", "memory_test")]), "Windows Memory Diagnostic restarted it to test the memory.");
  assert.equal(why([ev("off", "other", { exe: "tool.exe", user: "SYSTEM" })]), "tool.exe shut it down.", "Windows' own account isn't someone signed in");
  assert.equal(why([ev("restart", "other", { exe: "bad name.exe" })]), "A program restarted it, signed in as sam.");
  assert.equal(why([ev("off", "unknown")]), "It was shut down, and Windows' log doesn't say by what.");
  assert.equal(why([ev("off", "made up")]), "It was shut down, and Windows' log doesn't say by what.");
  assert.equal(why([{ t: off + MIN, kind: "crash" }]), "It went down without warning: a crash, a power cut or the power button held down.");
  assert.equal(why([{ t: off + MIN, kind: "sleep" }]), "It went to sleep.");
  assert.equal(why([]), "Windows logged no shutdown, restart or sleep in that time, so the PC stayed on and lost its connection to the HQ: the internet dropped, or the helper stopped.");
  assert.equal(outageWhy(off, back, null, now, tz2), "The HQ couldn't read Windows' log on your PC, so it can't say why.");
  // Windows started again while it was gone, with nothing logged about going down: it was off, and the HQ doesn't
  // claim the PC stayed on (a real log had exactly this: two starts 14 hours apart and nothing between)
  const OFF_UNLOGGED = "It went off, but Windows' log doesn't say how: there is no shutdown, crash or sleep in it, only Windows starting again.";
  assert.equal(why([{ t: off + 20 * MIN, kind: "start" }]), OFF_UNLOGGED);
  assert.equal(why([{ t: off + 20 * MIN, kind: "start" }, { t: off + 40 * MIN, kind: "start" }], { started: back - 20_000 }),
    `${OFF_UNLOGGED} Windows was running again at 10:15 PM, but the bots start when you sign in, and that was 10:43 PM.`);
  // a start from before its last ping is the session that was already running: that PC stayed on
  const STAYED = "Windows logged no shutdown, restart or sleep in that time, so the PC stayed on and lost its connection to the HQ: the internet dropped, or the helper stopped.";
  assert.equal(why([{ t: off - 2 * MIN, kind: "start" }]), STAYED);
  assert.equal(why([{ t: off + 20_000, kind: "start" }]), STAYED, "the PC's clock a few seconds off the HQ's doesn't make it an outage");
  // only what happened while it was gone counts: the first thing that took it down, then how many more
  assert.equal(why([{ t: off - 6 * MIN, kind: "crash" }, ev("off", "start_menu"), { t: back + 2 * MIN, kind: "sleep" }]), "It was shut down from the Start menu, signed in as sam.");
  // a restart it came back from, minutes before its last ping, isn't what took it away (a real log had this: an
  // update restart, back a minute later and pinging, then shut down from the Start menu three minutes after)
  assert.equal(why([{ t: off - 3 * MIN, kind: "restart", by: "update", user: "sam" }, { t: off - 2 * MIN, kind: "start" }, { t: off + 15_000, kind: "off", by: "start_menu", user: "sam" }]),
    "It was shut down from the Start menu, signed in as sam.");
  assert.equal(why([{ t: off - 2 * MIN, kind: "crash" }, { t: off + 20 * MIN, kind: "start" }]), OFF_UNLOGGED_EARLY, "nor a crash it had already come back from");
  // but Windows logs a shutdown a moment before the helper's last ping gets out
  assert.equal(why([{ t: off - 60_000, kind: "off", by: "start_menu", user: "sam" }]), "It was shut down from the Start menu, signed in as sam.");
  assert.equal(why([{ t: off + 5 * MIN, kind: "crash" }, ev("restart", "update")]), "Windows Update restarted it. It went off or restarted 1 more time before it stayed up.", "in the order they happened, however they arrive");
  assert.equal(why([ev("restart", "update"), { t: off + 2 * MIN, kind: "restart", by: "command" }, { t: off + 3 * MIN, kind: "off", by: "start_menu" }]),
    "Windows Update restarted it. It went off or restarted 2 more times before it stayed up.");
  // Windows was up long before the bots: they start when you sign in
  const boot = off + 10 * MIN; // 9:45 PM
  assert.equal(why([{ t: off + 9 * MIN, kind: "crash" }, { t: boot, kind: "start" }], { started: back - 20_000 }),
    "It went down without warning: a crash, a power cut or the power button held down. Windows was running again at 9:45 PM, but the bots start when you sign in, and that was 10:43 PM.");
  assert.equal(why([ev("off", "start_menu"), { t: boot, kind: "start" }], { started: boot + 9 * MIN }), "It was shut down from the Start menu, signed in as sam.", "a few minutes to sign in is nothing to remark on");
  assert.equal(why([{ t: boot, kind: "start" }, { t: boot + 5 * MIN, kind: "sleep" }], { started: back - 20_000 }), "It went to sleep.", "it started, then slept: it wasn't running all that time");
  assert.equal(why([ev("off", "start_menu"), { t: boot, kind: "start" }], { started: back + 2 * 3600_000 }), "It was shut down from the Start menu, signed in as sam.", "a start time after it was back isn't believed");
  assert.equal(why([ev("off", "start_menu"), { t: boot, kind: "start" }], {}), "It was shut down from the Start menu, signed in as sam.");
  // what the PC sends is checked again: unknown kinds go, and names carry nothing but plain characters
  assert.deepEqual(whyEvents([{ t: 2, kind: "off", by: "start_menu", user: "<@1234> **hi**", exe: "x.exe" }, { t: 1, kind: "explode" }, { t: "x", kind: "off" }, null,
    { t: 3, kind: "restart", by: "other", user: "sam", exe: "a b.exe" }, { t: 4, kind: "crash", by: "start_menu", user: "sam" }, { t: 5, kind: "off", by: "other", exe: "ok-1.exe" }, { t: 6, kind: "off", by: "<b>anything</b>", exe: "x.exe" }]),
    [{ t: 2, kind: "off", by: "start_menu" }, { t: 3, kind: "restart", by: "other", user: "sam" }, { t: 4, kind: "crash" }, { t: 5, kind: "off", by: "other", exe: "ok-1.exe" },
      { t: 6, kind: "off", by: "unknown" }]);
  assert.deepEqual(whyEvents("nope"), []);
  assert.equal(whyEvents(Array.from({ length: 100 }, (_, i) => ({ t: i + 1, kind: "sleep" }))).length, 60);
}

console.log("pc.mjs: all checks passed");
