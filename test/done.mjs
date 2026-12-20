// The Done page: every finished run or error a bot reports, newest first, with the reports it posted.
// Run:  node test/done.mjs   (Node 22.13+)
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests } from "../src/index.js";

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
const env = { DB: new D1(), HQ_TOKEN: "agent-secret", VIEW_PASSWORD: "view-secret", HQ_TZ: "America/New_York" };
const base = "https://hq.example.workers.dev";
const call = (path, init = {}) => worker.fetch(new Request(base + path, init), env);
const auth = { Authorization: "Bearer agent-secret", "Content-Type": "application/json" };
const db = env.DB.db;

let r = await call("/api/login", { method: "POST", body: JSON.stringify({ password: "view-secret" }) });
const viewer = { Cookie: r.headers.get("Set-Cookie").split(";")[0] };
const checkin = (body) => call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ group: "GoodPicks", system: "Python", ...body }) });
const done = async (q = "") => (await call(`/api/done${q}`, { headers: viewer })).json();

assert.equal((await call("/api/done")).status, 401, "viewer only");

await checkin({ name: "Grader", status: "working", message: "Grading" });
await checkin({ name: "Grader", status: "answered", message: "Graded 9 picks: 5-4", detail: "NBA 3-2, NHL 2-2" });
await checkin({ name: "Grader", status: "answered", message: "Graded 9 picks: 5-4", detail: "NBA 3-2, NHL 2-2" }); // a repeat
await checkin({ name: "Grader", status: "idle", message: "Graded 9 picks: 5-4" });
await checkin({ name: "Grader", status: "answered", message: "Graded 9 picks: 5-4" }); // finished again after resting
await checkin({ name: "Inbox", group: "Acme Media", status: "error", message: "Google said: Precondition check failed." });
await checkin({ name: "Odds budget", status: "answered", message: "356 credits left" });
await checkin({ name: "Odds budget", status: "answered", message: "340 credits left" }); // same status, new result

let d = await done();
assert.deepEqual(d.runs.map((x) => [x.name, x.status, x.message]), [
  ["Odds budget", "answered", "340 credits left"],
  ["Odds budget", "answered", "356 credits left"],
  ["Inbox", "error", "Google said: Precondition check failed."],
  ["Grader", "answered", "Graded 9 picks: 5-4"],
  ["Grader", "answered", "Graded 9 picks: 5-4"],
]);
assert.equal(d.runs.at(-1).note, "NBA 3-2, NHL 2-2");
assert.equal(d.runs.at(-2).note, "", "a check-in without a note has none");
assert.equal(d.runs[2].group, "Acme Media");
assert.equal(d.keepDays, 30);

// "ready for you" (needs_approval) lands too, at most once an hour per bot
await checkin({ name: "Job Hunter", group: "Career", status: "needs_approval", message: "10 new matches" });
await checkin({ name: "Job Hunter", group: "Career", status: "needs_approval", message: "11 new matches" }); // within the hour
d = await done();
assert.deepEqual(d.runs.filter((x) => x.name === "Job Hunter").map((x) => [x.status, x.message]), [["needs_approval", "10 new matches"]]);
db.prepare("UPDATE done SET ts = ts - ? WHERE name = 'Job Hunter'").run(61 * 60_000);
await checkin({ name: "Job Hunter", group: "Career", status: "needs_approval", message: "12 new matches" });
d = await done();
assert.deepEqual(d.runs.filter((x) => x.name === "Job Hunter").map((x) => x.message), ["12 new matches", "10 new matches"]);

// Claude Code sessions and subagents answer after every turn: they stay off the page
db.prepare("INSERT INTO agents (id, name, grp, system, status, message, updated_at, detail) VALUES ('cc-hq', 'Claude Code: agent-hq', 'Dev sessions', 'Claude Code', 'working', '', ?, ?)")
  .run(Date.now(), JSON.stringify({ session: "abc" }));
await checkin({ id: "cc-hq", name: "Claude Code: agent-hq", group: "Dev sessions", system: "Claude Code", status: "answered", message: "Done" });
await checkin({ name: "agent-hq ships", group: "Dev sessions", system: "Git", status: "answered", message: "Shipped feed1da: x" });
d = await done();
assert.ok(!d.runs.some((x) => x.name.startsWith("Claude Code")));
assert.equal(d.runs[0].name, "agent-hq ships");

// reports come with it
await call("/api/checkin?type=report", { method: "POST", headers: auth, body: JSON.stringify({ name: "Grader", title: "Dec 18 grading", body: "# Dec 18\nok" }) });
d = await done();
assert.deepEqual(d.reports.map((x) => [x.name, x.group, x.title]), [["Grader", "GoodPicks", "Dec 18 grading"]]);

// since: older rows drop out; never more than 30 days back
db.prepare("UPDATE done SET ts = ts - ? WHERE name = 'Inbox'").run(3 * 86400_000);
d = await done(`?since=${Date.now() - 86400_000}`);
assert.ok(!d.runs.some((x) => x.name === "Inbox"));
d = await done(`?since=${Date.now() - 7 * 86400_000}`);
assert.ok(d.runs.some((x) => x.name === "Inbox"));
d = await done("?since=1");
assert.ok(d.since >= Date.now() - 30 * 86400_000 - 1000);

// first run after the update: what the events table still holds comes in once (no notes, office desks only)
db.prepare("DELETE FROM done").run();
db.prepare("DELETE FROM meta WHERE k = 'done_since'").run();
db.prepare("INSERT INTO events (agent_id, name, status, message, ts) VALUES ('grader', 'Grader', 'answered', 'Old run', ?)").run(Date.now() - 3600_000);
db.prepare("INSERT INTO events (agent_id, name, status, message, ts) VALUES ('gone-bot', 'Gone bot', 'answered', 'x', ?)").run(Date.now() - 3600_000);
_resetSchemaForTests();
d = await done();
assert.ok(d.runs.some((x) => x.name === "Grader" && x.message === "Old run" && x.group === "GoodPicks"));
assert.ok(d.runs.some((x) => x.name === "Inbox" && x.status === "error"), "errors come in too");
assert.ok(!d.runs.some((x) => x.name === "Gone bot" || x.name.startsWith("Claude Code")), "only desks in the office, no sessions");
const n = d.runs.length;
_resetSchemaForTests();
assert.equal((await done()).runs.length, n, "once");

console.log("done test passed");
