// One bot, two PCs: a desk whose check-ins go back and forth between two computers is put on the "Two PCs" desk
// (twoPcSync), which waits on you until one copy is turned off. Moving a bot to another PC is never flagged.
// Run:  node test/twopc.mjs   (Node 22.13+)
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, pcSeen, twoPcs, twoHelpers, twoPcSync, TWO_PC_WINDOW_MS, TWO_PC_QUICK_MS,
  TWO_HELPER_MIN_MS, TWO_HELPER_FRESH_MS } from "../src/index.js";
import { PC_STALE_MS } from "../src/shell.js";

const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN, DAY = 24 * HOUR;
assert.equal(TWO_PC_WINDOW_MS, 2 * HOUR);
assert.equal(TWO_PC_QUICK_MS, 5 * MIN);

// ---- the rule itself, with the clock in hand ----
const T = 1_798_300_000_000;
const run = (steps) => steps.reduce((pc, [host, at]) => pcSeen(pc, host, T + at), undefined);

// first check-in, and more from the same PC: nothing to say
let pc = run([["office-pc", 0]]);
assert.deepEqual(pc, { h: "office-pc", t: T });
pc = run([["office-pc", 0], ["office-pc", MIN], ["office-pc", 2 * MIN]]);
assert.deepEqual(pc, { h: "office-pc", t: T + 2 * MIN });
assert.equal(twoPcs(pc, T + 2 * MIN), false);

// the bot moves to the Mini PC and stays there: one change, never flagged
pc = run([["office-pc", 0], ["MINI", MIN], ["MINI", 2 * MIN], ["MINI", 3 * DAY]]);
assert.deepEqual(pc, { h: "MINI", t: T + 3 * DAY, prev: { h: "office-pc", t: T }, flips: 1, flipAt: T + MIN, gap: undefined });
assert.equal(twoPcs(pc, T + MIN), false);
// and back again days later: still one change at a time
pc = pcSeen(pc, "office-pc", T + 5 * DAY);
assert.equal(pc.flips, 1, "a change long after the last one starts the count again");
assert.equal(twoPcs(pc, T + 5 * DAY), false);
// even a quick move there and back the same afternoon isn't two copies... until it changes again
pc = run([["office-pc", 0], ["MINI", HOUR], ["office-pc", HOUR + 30 * MIN]]);
assert.equal(pc.flips, 2);
assert.equal(twoPcs(pc, T + HOUR + 30 * MIN), false, "two changes half an hour apart: could be a move and a move back");
pc = pcSeen(pc, "MINI", T + 2 * HOUR);
assert.equal(twoPcs(pc, T + 2 * HOUR), true, "three changes in a row is back and forth");

// the scanner on both PCs, each checking in every minute: caught on the second change, a minute in
pc = run([["office-pc", 0], ["MINI", 20 * SEC]]);
assert.equal(twoPcs(pc, T + 20 * SEC), false);
pc = pcSeen(pc, "office-pc", T + MIN);
assert.deepEqual(pc, { h: "office-pc", t: T + MIN, prev: { h: "MINI", t: T + 20 * SEC }, flips: 2, flipAt: T + MIN, gap: 40 * SEC });
assert.equal(twoPcs(pc, T + MIN), true);
// ... and it stays caught while it goes on, then lapses two hours after the last change (one copy was turned off)
pc = pcSeen(pcSeen(pc, "MINI", T + 80 * SEC), "MINI", T + 3 * HOUR);
assert.equal(twoPcs(pc, T + 80 * SEC + TWO_PC_WINDOW_MS - 1), true);
assert.equal(twoPcs(pc, T + 80 * SEC + TWO_PC_WINDOW_MS), false);
assert.equal(pc.h, "MINI");

// a once-a-day bot on both PCs, one check-in a run each, seconds apart: caught on the second day
pc = run([["office-pc", 0], ["MINI", 5 * SEC]]);
assert.equal(twoPcs(pc, T + 5 * SEC), false);
pc = pcSeen(pc, "office-pc", T + DAY);
assert.equal(pc.flips, 1);
assert.equal(twoPcs(pc, T + DAY), false);
pc = pcSeen(pc, "MINI", T + DAY + 5 * SEC);
assert.equal(pc.gap, 5 * SEC);
assert.equal(twoPcs(pc, T + DAY + 5 * SEC), true);

// whatever an old row holds, nothing breaks
assert.deepEqual(pcSeen("x", "A", T), { h: "A", t: T });
assert.deepEqual(pcSeen({}, "A", T), { h: "A", t: T });
for (const bad of [null, undefined, "x", 5, {}, { flips: 9 }, { flipAt: "soon", flips: 9 }]) assert.equal(twoPcs(bad, T), false);

// ---- the PowerShell helper: one PC has the HQ's connection, and a second PC's helper keeps being refused it ----
assert.equal(TWO_HELPER_MIN_MS, 5 * MIN);
assert.ok(TWO_HELPER_MIN_MS > PC_STALE_MS, "longer than a dead connection lasts, so the PC that has it is alive");
assert.ok(TWO_HELPER_FRESH_MS >= 3 * MIN, "the helper asks again every minute: a couple of missed tries isn't the end of it");
const waiting = (first, last, h = "MINI") => ({ online: true, host: "office-pc", rival: { h, holder: "office-pc", first: T + first, last: T + last } });
assert.equal(twoHelpers({ online: true, host: "office-pc", rival: null }, T), null);
assert.equal(twoHelpers(waiting(0, 0), T), null, "refused once: could be the same PC's helper restarting");
assert.equal(twoHelpers(waiting(0, 4 * MIN), T + 4 * MIN), null, "four minutes: not yet");
assert.deepEqual(twoHelpers(waiting(0, 5 * MIN), T + 5 * MIN + 30 * SEC),
  { name: "PowerShell helper", sub: "office-pc has the HQ's connection; MINI keeps asking for it" });
assert.deepEqual(twoHelpers(waiting(0, 60 * MIN), T + 62 * MIN).name, "PowerShell helper", "for as long as it goes on");
assert.equal(twoHelpers(waiting(0, 60 * MIN), T + 63 * MIN), null, "it stopped asking three minutes ago: over");
assert.equal(twoHelpers({ ...waiting(0, 60 * MIN), online: false }, T + 60 * MIN), null, "nobody is connected: nobody is second");
assert.equal(twoHelpers(waiting(0, 10 * MIN, ""), T + 10 * MIN).sub,
  "office-pc has the HQ's connection; another PC (an older helper, which doesn't give its name) keeps asking for it");
for (const bad of [null, undefined, {}, { online: true }, { online: true, rival: {} }]) assert.equal(twoHelpers(bad, T), null);

// ---- through the Worker ----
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
const env = { DB: new D1(), HQ_TOKEN: "agent-secret", VIEW_PASSWORD: "view-secret", HQ_TZ: "America/New_York",
  VAPID_PUBLIC: "k", VAPID_PRIVATE: "k", HQ_URL: "https://hq.example" };
const call = (path, init = {}) => worker.fetch(new Request("https://hq.example.workers.dev" + path, init), env);
const db = env.DB.db;
const bot = { Authorization: "Bearer agent-secret", "Content-Type": "application/json" };
const checkin = async (body) => assert.equal((await call("/api/checkin", { method: "POST", headers: bot, body: JSON.stringify(body) })).status, 200);
let r = await call("/api/login", { method: "POST", body: JSON.stringify({ password: "view-secret" }) });
const viewer = { Cookie: r.headers.get("Set-Cookie").split(";")[0], "Content-Type": "application/json" };
await call("/api/quiet", { method: "POST", headers: viewer, body: JSON.stringify({ on: false, from: 23, to: 7 }) }); // whatever the hour
const pushes = () => db.prepare("SELECT title, body, url FROM push_msgs ORDER BY id").all();
const row = (id) => db.prepare("SELECT name, grp, system, status, message, detail FROM agents WHERE id = ?").get(id);
const detailOf = (id) => JSON.parse(row(id).detail);
const scan = (host, message = "240 markets scanned") => checkin({ name: "Price scanner", group: "Trading", status: "working", message, ...(host ? { host } : {}) });

// a bot that doesn't say which PC (an older copy of agent_hq.py, a Claude Code hook): nothing is recorded or flagged
await scan("");
assert.equal(detailOf("price-scanner").pc, undefined);
// it says which PC: kept for its card
await scan("office-pc");
assert.equal(detailOf("price-scanner").pc.h, "office-pc");
await scan("");
assert.equal(detailOf("price-scanner").pc.h, "office-pc", "a check-in without one changes nothing");
await scan("  office-pc  ", "241 markets scanned");
assert.equal(detailOf("price-scanner").pc.flips, undefined, "the same PC, spaces or not");
assert.equal(row("two-pcs"), undefined, "no Two PCs desk until there's something on it");
assert.equal(await twoPcSync(env, "https://hq.example"), "none");
r = await (await call("/api/status", { headers: viewer })).json();
assert.equal(r.agents.find((a) => a.id === "price-scanner").detail.pc.h, "office-pc", "the page gets it");

// the Mini PC comes back with the same task still on: first change, could be a move
await scan("MINI");
assert.equal(row("two-pcs"), undefined);
assert.equal(pushes().length, 0);
// and the main PC's copy reports again: two copies
await scan("office-pc");
let desk = row("two-pcs");
assert.deepEqual([desk.name, desk.grp, desk.system, desk.status], ["Two PCs", "Ops", "HQ", "needs_approval"]);
assert.equal(desk.message, "1 bot is running on two PCs: Price scanner");
let d = detailOf("two-pcs");
assert.equal(d.hold, true, "it waits until you mark it seen or it stops");
assert.equal(d.note, "Two computers are each running a copy of the same bot.");
assert.deepEqual(d.ask.items, [{ t: "Price scanner", s: "From office-pc and MINI, in turn" }]);
assert.match(d.ask.do, /^Turn that bot's task off on one of the two PCs/);
assert.equal(pushes().length, 1, "one phone alert");
assert.equal(pushes()[0].title, "1 bot is running on two PCs: Price scanner");
assert.match(pushes()[0].body, /^Two PCs: Turn that bot's task off on one of the two PCs/);
assert.equal(row("price-scanner").status, "working", "the bot's own desk is left as it was");

// it goes on: no more alerts, and the cron changes nothing
for (const host of ["MINI", "office-pc", "MINI"]) await scan(host);
assert.equal(await twoPcSync(env, "https://hq.example"), "flagged 1");
assert.equal(pushes().length, 1);
assert.equal(detailOf("two-pcs").steps.length, 1, "one line in its history, not one per check-in");

// a second bot does the same: it joins the list, without a second alert while the desk is already waiting
const desk2 = (host) => checkin({ name: "Kalshi paper desk", group: "Trading", status: "idle", message: "27 paper picks today", host });
await desk2("office-pc"); await desk2("MINI"); await desk2("office-pc");
assert.equal(row("two-pcs").message, "2 bots are running on two PCs: Kalshi paper desk, Price scanner");
assert.equal(detailOf("two-pcs").ask.items.length, 2);
assert.equal(pushes().length, 1);
// a bot that runs on one PC only is never on it
await checkin({ name: "Money", status: "idle", message: "All settled", host: "office-pc" });
await checkin({ name: "Money", status: "idle", message: "All settled", host: "office-pc" });
assert.equal(detailOf("two-pcs").ask.items.length, 2);

// the paper desk's second copy is turned off (its last change is a day old by now): the list is the scanner again
const age = (id) => {
  const x = detailOf(id);
  x.pc = { ...x.pc, t: x.pc.t - DAY, flipAt: x.pc.flipAt - DAY, prev: { ...x.pc.prev, t: x.pc.prev.t - DAY } };
  db.prepare("UPDATE agents SET detail = ? WHERE id = ?").run(JSON.stringify(x), id);
};
age("kalshi-paper-desk");
assert.equal(await twoPcSync(env, "https://hq.example"), "flagged 1");
assert.equal(row("two-pcs").message, "1 bot is running on two PCs: Price scanner");
assert.equal(row("two-pcs").status, "needs_approval");
assert.equal(pushes().length, 1);

// Mark seen: quiet for as long as it goes on
r = await call("/api/agents/two-pcs/seen", { method: "POST", headers: viewer });
assert.equal(r.status, 200);
assert.equal(row("two-pcs").status, "idle");
await scan("office-pc"); await scan("MINI");
assert.equal(await twoPcSync(env, "https://hq.example"), "flagged 1");
assert.equal(row("two-pcs").status, "idle", "still quiet");
assert.equal(pushes().length, 1);

// the scanner's second copy is turned off: two hours after the last change the desk clears itself
const later = Date.now() + TWO_PC_WINDOW_MS + MIN;
assert.equal(await twoPcSync(env, "https://hq.example", later - 5 * MIN), "flagged 1", "not yet");
assert.equal(await twoPcSync(env, "https://hq.example", later), "cleared");
desk = row("two-pcs");
assert.deepEqual([desk.status, desk.message], ["idle", "No bot is running on two PCs"]);
assert.equal(detailOf("two-pcs").ask, undefined);
assert.equal(detailOf("two-pcs").note, undefined, "and its note about two copies");
assert.equal(await twoPcSync(env, "https://hq.example", later + 15 * MIN), "none");
assert.equal(pushes().length, 1);

// it starts again another day, the same bot and so the same words you marked seen: you're told again, because that
// "seen" ended when it stopped
age("price-scanner");
db.prepare("UPDATE agents SET detail = json_remove(detail, '$.alert') WHERE id = 'two-pcs'").run(); // its last alert was a day ago too
const last = detailOf("price-scanner").pc.h;
const [a, b] = last === "MINI" ? ["office-pc", "MINI"] : ["MINI", "office-pc"];
await scan(a);
assert.equal(row("two-pcs").status, "idle", "one change after a quiet day: could be a move");
await scan(b);
assert.equal(row("two-pcs").status, "needs_approval");
assert.equal(row("two-pcs").message, "1 bot is running on two PCs: Price scanner");
assert.equal(pushes().length, 2);

// ---- the helper through the Worker: the relay says who was refused, the cron puts it on the same desk ----
let relaySays = { pc: true, seen: Date.now() };
let relayDown = false;
env.SHELL = "on";
env.SHELL_RELAY = { idFromName: () => "pc", get: () => ({ fetch: async () => { if (relayDown) throw new Error("relay down"); return Response.json(relaySays); } }) };
assert.equal(await twoPcSync(env, "https://hq.example"), "flagged 1", "one helper: the scanner is still the only line");
const t1 = Date.now();
relaySays = { pc: true, seen: t1, host: "office-pc", rival: { h: "MINI", holder: "office-pc", first: t1 - 6 * MIN, last: t1 - 20 * SEC, n: 7 } };
assert.equal(await twoPcSync(env, "https://hq.example"), "flagged 2");
assert.equal(row("two-pcs").message, "2 bots are running on two PCs: PowerShell helper, Price scanner");
assert.deepEqual(detailOf("two-pcs").ask.items[0], { t: "PowerShell helper", s: "office-pc has the HQ's connection; MINI keeps asking for it" });
r = await (await call("/api/pc", { headers: viewer })).json();
assert.deepEqual([r.online, r.host], [true, "office-pc"], "the page is told which PC it is talking to");
// what the relay passes on is checked: a made-up rival is nothing, and odd names are cut down
relaySays = { pc: true, seen: t1, host: "office-pc", rival: { h: "MINI", holder: "", first: "x", last: t1 } };
assert.equal(await twoPcSync(env, "https://hq.example"), "flagged 1");
relaySays = { pc: true, seen: t1, host: "office-pc", rival: { h: "mini pc ".repeat(12), holder: "office-pc", first: t1 - 6 * MIN, last: t1, n: 7 } };
assert.equal(await twoPcSync(env, "https://hq.example"), "flagged 2");
assert.equal(detailOf("two-pcs").ask.items[0].s, "office-pc has the HQ's connection; mini pc mini pc mini pc mini pc mini pc keeps asking for it", "a name is at most 40 characters");
for (const odd of [{ pc: true, rival: "MINI" }, { pc: true, rival: [1] }, { pc: true, rival: { holder: { a: 1 }, first: 0, last: t1 } }]) {
  relaySays = odd;
  assert.equal(await twoPcSync(env, "https://hq.example"), "flagged 1", JSON.stringify(odd));
}
// a relay that can't be reached says nothing about the helper, and the bots are still listed
relayDown = true;
assert.equal(await twoPcSync(env, "https://hq.example"), "flagged 1");
relayDown = false;
// the scanner's second copy stops too, and only the helper is left: then that stops asking, and the desk clears
age("price-scanner");
relaySays = { pc: true, seen: t1, host: "office-pc", rival: { h: "MINI", holder: "office-pc", first: t1 - 6 * MIN, last: Date.now(), n: 8 } };
assert.equal(await twoPcSync(env, "https://hq.example"), "flagged 1");
assert.equal(row("two-pcs").message, "1 bot is running on two PCs: PowerShell helper");
assert.equal(await twoPcSync(env, "https://hq.example", Date.now() + TWO_HELPER_FRESH_MS + SEC), "cleared");
assert.equal(row("two-pcs").message, "No bot is running on two PCs");
relaySays = { pc: true, seen: Date.now(), host: "office-pc" };
assert.equal(await twoPcSync(env, "https://hq.example"), "none");
// (for the rows below) the scanner is on two PCs again
await scan("office-pc"); await scan("MINI"); await scan("office-pc");
assert.equal(row("two-pcs").message, "1 bot is running on two PCs: Price scanner");

// a stray row can't break the cron
db.prepare("INSERT INTO agents (id, name, grp, system, status, message, updated_at, detail) VALUES ('odd', 'Odd', 'Ops', 'Bot', 'idle', '', ?, 'not json')").run(Date.now());
assert.equal(await twoPcSync(env, "https://hq.example"), "flagged 1");
assert.equal(await twoPcSync({}, ""), "off");

console.log("two PCs: ok");
