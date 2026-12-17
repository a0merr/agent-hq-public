// "Waiting on you": hold keeps a needs_approval desk until you mark it seen; a repeat stays quiet.
// Run:  node test/seen.mjs   (Node 22.13+)
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, buildSummary, liveState, cleanAsk, cleanList } from "../src/index.js";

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
r = await checkin({ name: "Video pipeline", status: "needs_approval", message: "Ep 0 ready to review: out/final.mp4", hold: true });
assert.equal(r.status, 200);
age("video-pipeline", 47);
assert.equal(shown("video-pipeline"), "needs_approval");
let sum = await buildSummary(env);
assert.ok(JSON.stringify(sum).includes("Video pipeline"), "held desk is in the summary");

// a bot can't dismiss its own request; a viewer can
r = await seen("video-pipeline", auth);
assert.equal(r.status, 401);
r = await seen("video-pipeline", { ...viewer, Origin: "https://evil.example" });
assert.equal(r.status, 403);
r = await seen("video-pipeline");
assert.equal(r.status, 200);
let a = row("video-pipeline");
assert.equal(a.status, "idle");
assert.equal(a.message, "Seen: Ep 0 ready to review: out/final.mp4");
assert.equal(JSON.parse(a.detail).hold, undefined);
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE agent_id = 'video-pipeline' AND status = 'idle'").get().n, 1);

// the same request again (an hourly check repeating itself) stays quiet: no status change, no alert
r = await checkin({ name: "Video pipeline", status: "needs_approval", message: "Ep 0 ready to review: out/final.mp4", hold: true });
a = row("video-pipeline");
assert.equal(a.status, "idle");
assert.equal(a.message, "Seen: Ep 0 ready to review: out/final.mp4");
assert.equal(JSON.parse(a.detail).alert, undefined);
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM log WHERE agent_id = 'video-pipeline' AND kind = 'ask'").get().n, 1, "no new terminal line");

// working in between, then the same request: still quiet
await checkin({ name: "Video pipeline", status: "working", message: "Ep 1: narration (1/4)" });
await checkin({ name: "Video pipeline", status: "needs_approval", message: "Ep 0 ready to review: out/final.mp4", hold: true });
assert.equal(row("video-pipeline").status, "idle");

// something new to see brings it back, held
await checkin({ name: "Video pipeline", status: "needs_approval", message: "Ep 1 ready to review: out/final.mp4", hold: true });
a = row("video-pipeline");
assert.equal(a.status, "needs_approval");
assert.equal(JSON.parse(a.detail).hold, true);
assert.equal(JSON.parse(a.detail).seen, undefined);

// any later check-in without hold drops it (Claude Code hooks never set hold)
await checkin({ name: "Video pipeline", status: "answered", message: "Done" });
assert.equal(JSON.parse(row("video-pipeline").detail).hold, undefined);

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
  { t: "Acme Bio", s: "Closes Dec 21" },
  { t: "Bad", f: "/etc/passwd" },
] });
assert.equal(files.items[0].f, "C:\\Users\\you\\ep00\\out\\final.mp4");
assert.equal(files.items[1].f, "C:\\Users\\you\\ep00\\out\\thumbnail.jpg");
assert.equal(files.items[2].f, undefined);
assert.equal(files.items[3].f, undefined, "Windows paths only");

// Mark applied: an item keeps its action and key; anything else is dropped
const acts = cleanAsk({ items: [{ t: "Acme Bio", a: "applied", k: "0123456789abcdef" }, { t: "Bad", a: "delete", k: "0123456789abcdef" }, { t: "Short", a: "applied", k: "12" }] });
assert.deepEqual(acts.items, [{ t: "Acme Bio", a: "applied", k: "0123456789abcdef" }, { t: "Bad" }, { t: "Short" }]);
// a list the card shows whatever the status; a check-in without one clears it
assert.deepEqual(cleanList({ title: "To submit", items: [{ t: "Acme: Intern", s: "No deadline stated" }] }), { title: "To submit", items: [{ t: "Acme: Intern", s: "No deadline stated" }] });
assert.equal(cleanList({ title: "Empty", items: [] }), undefined);
await checkin({ name: "Applications", status: "idle", message: "8 drafted to submit", list: { title: "To submit", items: [{ t: "Acme: Intern", a: "applied", k: "0123456789abcdef" }] } });
assert.deepEqual(JSON.parse(row("applications").detail).list, { title: "To submit", items: [{ t: "Acme: Intern", a: "applied", k: "0123456789abcdef" }] });
await checkin({ name: "Applications", status: "idle", message: "No drafted applications waiting" });
assert.equal(JSON.parse(row("applications").detail).list, undefined);
console.log("seen.mjs: all checks passed");
