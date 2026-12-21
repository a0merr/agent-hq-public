// A picture on a desk's card (an episode's contact sheet) and a step progress bar.
// Run:  node test/picture.mjs   (Node 22.13+)
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, cleanProgress, pictureBytes, PICTURE_MAX } from "../src/index.js";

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
const checkin = (body) => call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify(body) });
const desk = async (id) => JSON.parse(db.prepare("SELECT detail FROM agents WHERE id = ?").get(id).detail);

// ---------- progress: a bar while it works, gone when it stops ----------
assert.deepEqual(cleanProgress({ step: 3, of: 5, label: "Rendering video", pct: 40.6 }), { step: 3, of: 5, label: "Rendering video", pct: 41 });
assert.equal(cleanProgress({ step: 6, of: 5 }), null);
assert.equal(cleanProgress({ step: 1, of: 99 }), null);
assert.equal(cleanProgress("3/5"), null);
await checkin({ name: "My Channel", group: "Acme Media", status: "working", message: "Ep 1: narration (1/5)",
  progress: { step: 1, of: 5, label: "Narration" } });
assert.deepEqual((await desk("my-channel")).progress, { step: 1, of: 5, label: "Narration" });
await checkin({ name: "My Channel", group: "Acme Media", status: "working", message: "Ep 1: rendering video 40% (3/5)",
  progress: { step: 3, of: 5, label: "Rendering video", pct: 40 } });
assert.equal((await desk("my-channel")).progress.pct, 40);
await checkin({ name: "My Channel", group: "Acme Media", status: "needs_approval", message: "Ep 1 is ready", progress: { step: 5, of: 5 } });
assert.equal((await desk("my-channel")).progress, undefined, "no bar once it stops working");

// ---------- pictures ----------
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 7)]);
const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 1)]);
const send = (body) => call("/api/checkin?type=picture", { method: "POST", headers: auth, body: JSON.stringify(body) });
assert.equal((await call("/api/checkin?type=picture", { method: "POST", body: "{}" })).status, 401, "agent token only");
assert.equal((await send({ name: "My Channel", mime: "image/svg+xml", data: Buffer.from("<svg onload=alert(1)>").toString("base64") })).status, 400, "no SVG");
assert.equal((await send({ name: "My Channel", mime: "image/png", data: Buffer.from("<html>not a png</html>").toString("base64") })).status, 400, "checks the bytes");
assert.equal((await send({ name: "My Channel", mime: "image/jpeg", data: "not base64!" })).status, 400);
assert.equal(pictureBytes("image/jpeg", Buffer.concat([jpg, Buffer.alloc(PICTURE_MAX)]).toString("base64")), null, "about 1 MB at most");
r = await send({ name: "My Channel", title: "Ep 1: every picture (79)", mime: "image/png", data: png.toString("base64") });
assert.equal(r.status, 200);
const first = (await r.json()).id;
assert.deepEqual((await desk("my-channel")).picture.title, "Ep 1: every picture (79)");
assert.equal((await desk("my-channel")).picture.id, first);
// a logged-in viewer sees it (not anyone with the link), with its own type and no sniffing
assert.equal((await call(`/api/picture/${first}`)).status, 401);
r = await call(`/api/picture/${first}`, { headers: viewer });
assert.equal(r.status, 200);
assert.equal(r.headers.get("Content-Type"), "image/png");
assert.equal(r.headers.get("X-Content-Type-Options"), "nosniff");
assert.match(r.headers.get("Content-Security-Policy"), /default-src 'none'/);
assert.deepEqual(Buffer.from(await r.arrayBuffer()), png);
assert.equal((await call("/api/picture/999", { headers: viewer })).status, 404);
// the last 3 per desk are kept, and the card points at the newest
for (let i = 0; i < 3; i++) await send({ name: "My Channel", title: `Ep 1: try ${i}`, mime: "image/jpeg", data: jpg.toString("base64") });
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pictures WHERE agent_id = 'my-channel'").get().n, 3);
assert.equal((await call(`/api/picture/${first}`, { headers: viewer })).status, 404, "the oldest is gone");
assert.equal((await desk("my-channel")).picture.title, "Ep 1: try 2");
// a later check-in keeps the picture on the card
await checkin({ name: "My Channel", group: "Acme Media", status: "working", message: "Ep 2: narration (1/5)" });
assert.equal((await desk("my-channel")).picture.title, "Ep 1: try 2");

console.log("picture test passed");
