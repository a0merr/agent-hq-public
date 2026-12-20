// Chief's read-only views: POST /api/checkin?type=read (agent token), the one path Cloudflare Access lets through.
// Run:  node test/read.mjs   (Node 22.13+)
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
const read = (q, headers = auth) => call(`/api/checkin?type=read&${q}`, { method: "POST", headers, body: "{}" });

await call("/api/checkin", { method: "POST", headers: auth,
  body: JSON.stringify({ name: "GoodPicks scheduler", group: "GoodPicks", status: "needs_approval", message: "10 picks waiting", hold: true }) });
await call("/api/checkin", { method: "POST", headers: auth,
  body: JSON.stringify({ name: "Inbox", group: "Acme Media", status: "answered", message: "No important unread email" }) });
let r = await call("/api/checkin?type=report", { method: "POST", headers: auth,
  body: JSON.stringify({ name: "Inbox", title: "Inbox, Dec 19", body: "Nothing new." }) });
const reportId = (await r.json()).id;

// every desk, as the page sees it
r = await read("what=status");
assert.equal(r.status, 200);
let body = await r.json();
const names = JSON.stringify(body);
assert.ok(names.includes("GoodPicks scheduler") && names.includes("Inbox"));

// what's waiting on you
r = await read("what=waiting");
assert.equal(r.status, 200);
assert.ok(JSON.stringify(await r.json()).includes("10 picks waiting"));

// the morning summary, the review and done pages
for (const what of ["summary", "review", "done"]) assert.equal((await read(`what=${what}`)).status, 200, what);

// a desk's reports, then one report
r = await read("what=reports&id=inbox");
body = await r.json();
assert.equal(body.reports[0].title, "Inbox, Dec 19");
r = await read(`what=report&n=${reportId}`);
assert.equal((await r.json()).body, "Nothing new.");

// the wrong token reads nothing; a bad question is a 400 and writes nothing
assert.equal((await read("what=status", { Authorization: "Bearer nope" })).status, 401);
assert.equal((await read("what=everything")).status, 400);
assert.equal((await read("what=reports&id=../../x")).status, 400);
const before = env.DB.db.prepare("SELECT COUNT(*) AS n FROM agents").get().n;
await read("what=status");
assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM agents").get().n, before, "reading adds no desk");

console.log("read: ok");
