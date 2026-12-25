// "Waiting on you": hold keeps a needs_approval desk until you mark it seen; a repeat stays quiet.
// Run:  node test/seen.mjs   (Node 22.13+)
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, buildSummary, liveState, cleanAsk, cleanList, sameAsk } from "../src/index.js";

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
const env = { DB: new D1(), HQ_TOKEN: "agent-secret", VIEW_PASSWORD: "view-secret", HQ_TZ: "America/New_York", STICKY_HOURS: "12" };
const base = "https://hq.example.workers.dev";
const call = (path, init = {}) => worker.fetch(new Request(base + path, init), env);
const auth = { Authorization: "Bearer agent-secret", "Content-Type": "application/json" };
const db = env.DB.db;

let r = await call("/api/login", { method: "POST", body: JSON.stringify({ password: "view-secret" }) });
const viewer = { Cookie: r.headers.get("Set-Cookie").split(";")[0], "Content-Type": "application/json" };
const checkin = (body) => call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ group: "Acme Media", ...body }) });
const row = (id) => db.prepare("SELECT status, message, updated_at, detail FROM agents WHERE id = ?").get(id);
const age = (id, hours) => db.prepare("UPDATE agents SET updated_at = updated_at - ? WHERE id = ?").run(hours * 3600_000, id);
const shown = (id) => liveState(row(id), Date.now(), env);
const seen = (id, headers = viewer) => call(`/api/agents/${id}/seen`, { method: "POST", headers });

// without hold: needs_approval goes idle after STICKY_HOURS (this is what hid "Ep 0 ready to review")
await checkin({ name: "Plain bot", status: "needs_approval", message: "Check this" });
age("plain-bot", 13);
assert.equal(shown("plain-bot"), "idle");

// with hold: still waiting two days later, and the morning summary lists it
r = await checkin({ name: "My Channel", status: "needs_approval", message: "Ep 0 ready to review: out/final.mp4", hold: true });
assert.equal(r.status, 200);
age("my-channel", 47);
assert.equal(shown("my-channel"), "needs_approval");
let sum = await buildSummary(env);
assert.ok(JSON.stringify(sum).includes("My Channel"), "held desk is in the summary");

// a bot can't dismiss its own request; a viewer can
r = await seen("my-channel", auth);
assert.equal(r.status, 401);
r = await seen("my-channel", { ...viewer, Origin: "https://evil.example" });
assert.equal(r.status, 403);
r = await seen("my-channel");
assert.equal(r.status, 200);
let a = row("my-channel");
assert.equal(a.status, "idle");
assert.equal(a.message, "Seen: Ep 0 ready to review: out/final.mp4");
assert.equal(JSON.parse(a.detail).hold, undefined);
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE agent_id = 'my-channel' AND status = 'idle'").get().n, 1);

// the same request again (an hourly check repeating itself) stays quiet: no status change, no alert
r = await checkin({ name: "My Channel", status: "needs_approval", message: "Ep 0 ready to review: out/final.mp4", hold: true });
a = row("my-channel");
assert.equal(a.status, "idle");
assert.equal(a.message, "Seen: Ep 0 ready to review: out/final.mp4");
assert.equal(JSON.parse(a.detail).alert, undefined);
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM log WHERE agent_id = 'my-channel' AND kind = 'ask'").get().n, 1, "no new terminal line");

// working in between, then the same request: still quiet
await checkin({ name: "My Channel", status: "working", message: "Ep 1: narration (1/4)" });
await checkin({ name: "My Channel", status: "needs_approval", message: "Ep 0 ready to review: out/final.mp4", hold: true });
assert.equal(row("my-channel").status, "idle");

// something new to see brings it back, held
await checkin({ name: "My Channel", status: "needs_approval", message: "Ep 1 ready to review: out/final.mp4", hold: true });
a = row("my-channel");
assert.equal(a.status, "needs_approval");
assert.equal(JSON.parse(a.detail).hold, true);
assert.equal(JSON.parse(a.detail).seen, undefined);

// any later check-in without hold drops it (Claude Code hooks never set hold)
await checkin({ name: "My Channel", status: "answered", message: "Done" });
assert.equal(JSON.parse(row("my-channel").detail).hold, undefined);

// marking a desk that isn't waiting changes nothing; an unknown desk is a 404
await checkin({ name: "Busy bot", status: "working", message: "Scanning" });
r = await seen("busy-bot");
assert.equal((await r.json()).status, "working");
assert.equal(row("busy-bot").status, "working");
r = await seen("no-such-bot");
assert.equal(r.status, 404);

// hold only counts as true, not "yes"
await checkin({ name: "Odd bot", status: "needs_approval", message: "x", hold: "yes" });
assert.equal(JSON.parse(row("odd-bot").detail).hold, undefined);

// /api/status shows the held state
await checkin({ name: "Held bot", status: "needs_approval", message: "Waiting", hold: true });
age("held-bot", 30);
r = await call("/api/status", { headers: viewer });
const st = (await r.json()).agents.find((x) => x.id === "held-bot");
assert.equal(st.state, "needs_approval");
assert.equal(st.detail.hold, true);

// "ask": what the bot is waiting on, cleaned, kept while it waits, gone once it's seen or moves on
const ask = {
  do: "Approve or reject them in the review queue. token=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789",
  items: [
    { t: "NBA Cavaliers +1.5", s: "Cavaliers @ Celtics, 7:30 PM, grade B", u: "http://localhost:3000/review" },
    { t: "Sneaky link", u: "javascript:alert(1)" },
    { t: "" },
    ...Array.from({ length: 40 }, (_, i) => ({ t: `Pick ${i}` })),
  ],
  link: { t: "Open the review queue", u: "http://localhost:3000/review" },
  more: 3,
};
await checkin({ name: "Picks bot", status: "needs_approval", message: "10 picks waiting", hold: true, ask });
let saved = JSON.parse(row("picks-bot").detail).ask;
assert.equal(saved.items.length, 24, "capped, and the empty one dropped");
assert.equal(saved.items[0].u, "http://localhost:3000/review");
assert.equal(saved.items[1].u, undefined, "only http(s) links");
assert.ok(!saved.do.includes("abcdefghijklmnop"), "secrets hidden");
assert.deepEqual(saved.link, { t: "Open the review queue", u: "http://localhost:3000/review" });
assert.equal(saved.more, 3);
r = await call("/api/status", { headers: viewer });
assert.equal((await r.json()).agents.find((x) => x.id === "picks-bot").detail.ask.items[0].t, "NBA Cavaliers +1.5");
await checkin({ name: "Picks bot", status: "needs_approval", message: "11 picks waiting", hold: true }); // no ask: none shown
assert.equal(JSON.parse(row("picks-bot").detail).ask, undefined);
await checkin({ name: "Picks bot", status: "needs_approval", message: "11 picks waiting", hold: true, ask });
await checkin({ name: "Picks bot", status: "working", message: "Running pm_snapshot" });
assert.equal(JSON.parse(row("picks-bot").detail).ask, undefined);
await checkin({ name: "Picks bot", status: "needs_approval", message: "11 picks waiting", hold: true, ask });
await seen("picks-bot");
assert.equal(JSON.parse(row("picks-bot").detail).ask, undefined);
for (const bad of [null, "text", [1, 2], { items: "x" }, { link: { u: "ftp://x" } }]) {
  await checkin({ name: "Odd ask", status: "needs_approval", message: "x", ask: bad });
  assert.equal(JSON.parse(row("odd-ask").detail).ask, undefined, JSON.stringify(bad));
}

// "alert_every_min": a busy desk's phone alert goes out at most that often
const alerted = () => JSON.parse(row("gap-bot").detail).alert;
await checkin({ name: "Gap bot", status: "needs_approval", message: "Gap A", alert_every_min: 120 });
const first = alerted();
assert.ok(first && first.s === "needs_approval");
db.prepare("UPDATE agents SET detail = json_set(detail, '$.alert.t', ?) WHERE id = 'gap-bot'").run(Date.now() - 5 * 60_000);
await checkin({ name: "Gap bot", status: "working", message: "Scanning", alert_every_min: 120 });
await checkin({ name: "Gap bot", status: "needs_approval", message: "Gap B", alert_every_min: 120 });
assert.ok(Date.now() - alerted().t >= 5 * 60_000 - 1000, "no second alert 5 minutes later");
db.prepare("UPDATE agents SET detail = json_set(detail, '$.alert.t', ?) WHERE id = 'gap-bot'").run(Date.now() - 121 * 60_000);
await checkin({ name: "Gap bot", status: "working", message: "Scanning" });
await checkin({ name: "Gap bot", status: "needs_approval", message: "Gap C", alert_every_min: 120 });
assert.ok(Date.now() - alerted().t < 60_000, "alerts again after two hours");


// a file on your PC (explicit, or a second line that's a full Windows path) gets Open buttons on the card
const files = cleanAsk({ items: [
  { t: "The video", s: "C:\\Users\\you\\ep00\\out\\final.mp4" },
  { t: "Thumbnail", s: "1280x720", f: "C:\\Users\\you\\ep00\\out\\thumbnail.jpg" },
  { t: "Insmed", s: "Closes Dec 21" },
  { t: "Bad", f: "/etc/passwd" },
] });
assert.equal(files.items[0].f, "C:\\Users\\you\\ep00\\out\\final.mp4");
assert.equal(files.items[1].f, "C:\\Users\\you\\ep00\\out\\thumbnail.jpg");
assert.equal(files.items[2].f, undefined);
assert.equal(files.items[3].f, undefined, "Windows paths only");

// Mark applied: an item keeps its action and key; anything else is dropped
const acts = cleanAsk({ items: [{ t: "Insmed", a: "applied", k: "0123456789abcdef" }, { t: "Bad", a: "delete", k: "0123456789abcdef" }, { t: "Short", a: "applied", k: "12" }] });
assert.deepEqual(acts.items, [{ t: "Insmed", a: "applied", k: "0123456789abcdef" }, { t: "Bad" }, { t: "Short" }]);
// a list the card shows whatever the status; a check-in without one clears it
assert.deepEqual(cleanList({ title: "To submit", items: [{ t: "Acme: Intern", s: "No deadline stated" }] }), { title: "To submit", items: [{ t: "Acme: Intern", s: "No deadline stated" }] });
assert.equal(cleanList({ title: "Empty", items: [] }), undefined);
await checkin({ name: "Applications", status: "idle", message: "8 drafted to submit", list: { title: "To submit", items: [{ t: "Acme: Intern", a: "applied", k: "0123456789abcdef" }] } });
assert.deepEqual(JSON.parse(row("applications").detail).list, { title: "To submit", items: [{ t: "Acme: Intern", a: "applied", k: "0123456789abcdef" }] });
await checkin({ name: "Applications", status: "idle", message: "No drafted applications waiting" });
assert.equal(JSON.parse(row("applications").detail).list, undefined);

// ---------- one thing, one line in the Inbox: Chief doesn't wait on you for what another desk already does ----------
{
  const chief = (message, extra = {}) => checkin({ name: "Chief", group: "Office", system: "Claude Code", status: "needs_approval", message,
    detail: `${message}\nFull report: chief\\briefs\\2026-12-24-2110.md (2 min)`, ...extra });
  const waiting = async () => (await (await call("/api/waiting", { headers: viewer })).json()).waiting.map((w) => w.name);
  const LINE = "1 thing needs you: 19 new Job Hunter matches to look over";
  const READY = "Brief ready. The one thing that needs you is already in your Inbox: Job Hunter.";
  db.prepare("DELETE FROM agents").run();

  // the night it happened: Job Hunter is waiting on you with its matches, then Chief's brief says the same thing
  await checkin({ name: "Job Hunter", group: "Career", system: "Claude Code", status: "needs_approval", message: "19 new matches; best: Northwind Power Security Intern" });
  await chief(LINE);
  assert.equal(row("chief").status, "answered", "Chief doesn't wait on you too");
  assert.equal(row("chief").message, READY);
  assert.match(JSON.parse(row("chief").detail).note, /^1 thing needs you: 19 new Job Hunter matches to look over Full report: /, "Chief's own line stays on its card");
  assert.equal(JSON.parse(row("chief").detail).alert, undefined, "no alert for it");
  assert.deepEqual(await waiting(), ["Job Hunter"], "one line in the Inbox, not two");
  const sum = await buildSummary(env, Date.now());
  assert.deepEqual(sum.names.waiting, ["Job Hunter"], "and one in the morning summary");

  // two things: the line names only the first, so Chief waits on you as before
  await chief("2 things need you: 19 new Job Hunter matches; 7 drafted applications to submit");
  assert.equal(row("chief").status, "needs_approval");
  assert.equal(row("chief").message, "2 things need you: 19 new Job Hunter matches; 7 drafted applications to submit");
  // one thing that no desk is waiting on you for
  await chief("1 thing needs you: 7 drafted applications to submit");
  assert.equal(row("chief").status, "needs_approval");
  // the desk's name inside another word is not its name
  await chief("1 thing needs you: the Job Hunters meetup invite");
  assert.equal(row("chief").status, "needs_approval");
  // however the name is typed, and with "thing(s) need you"
  await chief("1 thing(s) need you: look over the job hunter's 19 matches");
  assert.equal(row("chief").message, READY);

  // once Job Hunter has moved on, the same line is Chief's alone to ask
  await checkin({ name: "Job Hunter", group: "Career", system: "Claude Code", status: "answered", message: "No new matches" });
  await chief(LINE);
  assert.equal(row("chief").status, "needs_approval");
  assert.deepEqual(await waiting(), ["Chief"]);
  // so is one about a desk whose request went idle after STICKY_HOURS: nothing in the Inbox says it any more
  await checkin({ name: "Job Hunter", group: "Career", system: "Claude Code", status: "needs_approval", message: "19 new matches" });
  age("job-hunter", 13);
  await chief(LINE);
  assert.equal(row("chief").status, "needs_approval");
  // a desk that stopped with an error: the brief says why, so Chief still asks
  await checkin({ name: "Job Hunter", group: "Career", system: "Claude Code", status: "error", message: "Claude Code stopped (exit 1)" });
  await chief("1 thing needs you: Job Hunter stopped: its usage limit ran out, so run it again after 2 AM");
  assert.equal(row("chief").status, "needs_approval");

  // Chief's own name in its line is not another desk: it is still waiting from the brief before, and asks again
  assert.equal(row("chief").status, "needs_approval");
  await chief("1 thing needs you: Chief's GoodPicks handoff is ready to ship");
  assert.equal(row("chief").status, "needs_approval");
  assert.equal(row("chief").message, "1 thing needs you: Chief's GoodPicks handoff is ready to ship");

  // only Chief's brief is read this way: another bot saying the same words waits on you
  await checkin({ name: "Job Hunter", group: "Career", system: "Claude Code", status: "needs_approval", message: "19 new matches" });
  await checkin({ name: "Night desk", status: "needs_approval", message: LINE });
  assert.equal(row("night-desk").status, "needs_approval");
  // and only when Chief says it needs you: its other check-ins are left as they are
  await checkin({ name: "Chief", group: "Office", status: "working", message: LINE });
  assert.equal(row("chief").message, LINE);
  // a subagent that happens to be waiting isn't a desk in your Inbox
  db.prepare("DELETE FROM agents WHERE id IN ('job-hunter', 'night-desk')").run();
  db.prepare("INSERT INTO agents (id, name, grp, system, status, message, updated_at, detail) VALUES ('sub-1', 'Job Hunter', 'Career', 'Claude Code', 'needs_approval', 'x', ?, ?)")
    .run(Date.now(), JSON.stringify({ kind: "subagent", parent: "cc-x" }));
  await chief(LINE);
  assert.equal(row("chief").status, "needs_approval");

  // the rule by itself
  assert.equal(sameAsk("", [{ name: "Job Hunter" }]), null);
  assert.equal(sameAsk(LINE, []), null);
  assert.equal(sameAsk(`${LINE}. Go to the Career room.`, [{ name: "" }, {}, null]), null, "a desk with no name matches nothing");
  assert.equal(sameAsk("All clear: nothing needs you. Job Hunter is waiting", [{ name: "Job Hunter" }]), null, "only a line that says one thing needs you");
  assert.equal(sameAsk("11 things need you: Job Hunter and more", [{ name: "Job Hunter" }]), null);
  assert.equal(sameAsk("1 thing needs you: empty the SubInbox folder", [{ name: "Inbox" }]), null, "a name at the end of another word is not the desk either");
  assert.deepEqual(sameAsk("1 thing needs you: Inbox and Job Hunter both want a look (C++ role)", [{ name: "Job Hunter" }, { name: "Inbox" }, { name: "Job Hunter" }, { name: "C++" }]).names,
    ["Job Hunter", "Inbox", "C++"], "each named desk once; a name with punctuation in it is still just a name");
  const long = "A desk with a very long name ".repeat(4).trim();
  const cut = sameAsk(`1 thing needs you: ${long} wants a look`, [{ name: long }]);
  assert.deepEqual(cut.names, [long]);
  assert.ok(cut.message.length <= 140 && cut.message.startsWith("Brief ready. The one thing that needs you is already in your Inbox: A desk"), "the desk's line is never longer than a desk's line");
}
console.log("seen.mjs: all checks passed");
