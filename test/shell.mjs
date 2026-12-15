// Tests for PowerShell in the HQ: who may open a shell, and the relay between page and PC.
// Run:  node test/shell.mjs
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests } from "../src/index.js";
import { ShellRelay, accessLogin, _resetShellForTests } from "../src/shell.js";

// ---------- a fake Cloudflare Access: our own signing key, served at the team's certs URL ----------
const TEAM = "my-team";
const ISS = `https://${TEAM}.cloudflareaccess.com`;
const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
async function keyPair() {
  return crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
}
const real = await keyPair();
const other = await keyPair();
const jwk = await crypto.subtle.exportKey("jwk", real.publicKey);
let certFetches = 0;
globalThis.fetch = async (url) => {
  assert.equal(String(url), `${ISS}/cdn-cgi/access/certs`);
  certFetches++;
  return new Response(JSON.stringify({ keys: [{ kid: "k1", kty: "RSA", alg: "RS256", n: jwk.n, e: jwk.e }] }));
};
async function jwt(claims = {}, { key = real.privateKey, kid = "k1" } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const head = enc({ alg: "RS256", kid, typ: "JWT" });
  const body = enc({ iss: ISS, aud: ["aud123"], email: "Andrew@Example.com", exp: now + 3600, iat: now, ...claims });
  const sig = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${body}`))).toString("base64url");
  return `${head}.${body}.${sig}`;
}

// ---------- the login checks on their own ----------
const env0 = { ACCESS_TEAM: TEAM };
const req = (token) => new Request("https://hq/x", { headers: token ? { "Cf-Access-Jwt-Assertion": token } : {} });
assert.deepEqual(await accessLogin(req(await jwt()), env0), { email: "andrew@example.com" });
assert.equal(certFetches, 1);
await accessLogin(req(await jwt()), env0);
assert.equal(certFetches, 1, "signing keys are cached");
assert.match((await accessLogin(req(""), env0)).why, /Cloudflare Access login/);
assert.match((await accessLogin(req("a.b"), env0)).why, /Cloudflare Access login/);
assert.match((await accessLogin(req(await jwt({ exp: 1 })), env0)).why, /expired/);
assert.match((await accessLogin(req(await jwt({ iss: "https://evil.cloudflareaccess.com" })), env0)).why, /another team/);
assert.match((await accessLogin(req(await jwt({}, { key: other.privateKey })), env0)).why, /didn't check out/);
assert.match((await accessLogin(req(await jwt()), { ...env0, ACCESS_AUD: "nope" })).why, /another application/);
assert.equal((await accessLogin(req(await jwt()), { ...env0, ACCESS_AUD: "aud123" })).email, "andrew@example.com");
assert.match((await accessLogin(req(await jwt()), { ...env0, SHELL_EMAILS: "someone@else.com" })).why, /isn't allowed/);
assert.equal((await accessLogin(req(await jwt()), { ...env0, SHELL_EMAILS: "x@y.z, andrew@example.com" })).email, "andrew@example.com");
assert.match((await accessLogin(req(await jwt()), {})).why, /ACCESS_TEAM/);
// a token signed with a key Access never published: refetches once, then refuses
_resetShellForTests();
assert.match((await accessLogin(req(await jwt({}, { kid: "k9" })), env0)).why, /Try again/);

// ---------- the routes ----------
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
let forwarded = null; // what the Worker handed the relay
const relayNs = {
  idFromName: (n) => n,
  get: () => ({
    fetch: async (r, init) => {
      const request = r instanceof Request ? r : new Request(r, init);
      if (new URL(request.url).pathname === "/status") return Response.json({ pc: true });
      if (new URL(request.url).pathname === "/task") {
        forwarded = await request.json();
        return Response.json({ ok: true, pc: true, tasks: [{ name: "AgentHQ - Job Hunter", bot: "Job Hunter", state: "Ready", control: true }] });
      }
      forwarded = request;
      return new Response("relayed");
    },
  }),
};
const env = {
  DB: new D1(), HQ_TOKEN: "agent-secret", VIEW_PASSWORD: "view-secret", SHELL_TOKEN: "shell-secret",
  SHELL: "on", ACCESS_TEAM: TEAM, SHELL_RELAY: relayNs,
};
_resetSchemaForTests();
const base = "https://agent-hq.example.workers.dev";
const call = (path, init = {}, e = env) => worker.fetch(new Request(base + path, init), e);
const login = await call("/api/login", { method: "POST", body: JSON.stringify({ password: "view-secret" }) });
const cookie = login.headers.get("Set-Cookie").split(";")[0];
const ws = { Upgrade: "websocket", Connection: "Upgrade" };

// status
let r = await call("/api/shell/status");
assert.equal(r.status, 401, "needs the viewer login");
r = await call("/api/shell/status", { headers: { Authorization: "Bearer agent-secret", "Cf-Access-Jwt-Assertion": await jwt() } });
assert.equal(r.status, 401, "the agent token can't open a shell");
r = await call("/api/shell/status", { headers: { Cookie: cookie } });
assert.match((await r.json()).why, /Cloudflare Access login/);
r = await call("/api/shell/status", { headers: { Cookie: cookie, "Cf-Access-Jwt-Assertion": await jwt() } });
assert.deepEqual(await r.json(), { ok: true, email: "andrew@example.com", pc: true });
r = await call("/api/shell/status", { headers: { Cookie: cookie, "Cf-Access-Jwt-Assertion": await jwt() } }, { ...env, SHELL: "off" });
assert.match((await r.json()).why, /PowerShell is off/);

// the page's connection
const good = { ...ws, Cookie: cookie, Origin: base, "Cf-Access-Jwt-Assertion": await jwt() };
r = await call("/api/shell/connect", { headers: { Cookie: cookie, "Cf-Access-Jwt-Assertion": await jwt() } });
assert.equal(r.status, 426);
r = await call("/api/shell/connect", { headers: { ...good, Origin: "https://evil.example" } });
assert.equal(r.status, 403, "another site can't open a shell with your cookie");
r = await call("/api/shell/connect", { headers: { ...good, Origin: undefined } });
assert.equal(r.status, 403);
r = await call("/api/shell/connect", { headers: { ...good, "Cf-Access-Jwt-Assertion": await jwt({}, { key: other.privateKey }) } });
assert.equal(r.status, 403);
forwarded = null;
r = await call("/api/shell/connect", { headers: { ...good, "X-HQ-Role": "pc", "X-HQ-Email": "spoof@x.com" } });
assert.equal(await r.text(), "relayed");
assert.equal(forwarded.headers.get("X-HQ-Role"), "page", "a page can't pretend to be the PC");
assert.equal(forwarded.headers.get("X-HQ-Email"), "andrew@example.com");

// the PC's connection (on /api/checkin, which skips Access)
r = await call("/api/checkin", { headers: ws });
assert.equal(r.status, 401);
r = await call("/api/checkin", { headers: { ...ws, Authorization: "Bearer agent-secret" } });
assert.equal(r.status, 401, "the hooks' token can't connect as the PC");
r = await call("/api/checkin", { headers: { ...ws, Authorization: "Bearer shell-secret" } }, { ...env, SHELL_TOKEN: "" });
assert.equal(r.status, 503);
forwarded = null;
r = await call("/api/checkin", { headers: { ...ws, Authorization: "Bearer shell-secret", "X-HQ-Email": "spoof@x.com" } });
assert.equal(await r.text(), "relayed");
assert.equal(forwarded.headers.get("X-HQ-Role"), "pc");
assert.equal(forwarded.headers.get("X-HQ-Email"), null);
r = await call("/api/checkin", { headers: { ...ws, Authorization: "Bearer shell-secret" } }, { ...env, SHELL: "off" });
assert.equal(r.status, 404);
// ordinary check-ins are unchanged
r = await call("/api/checkin", { method: "POST", headers: { Authorization: "Bearer agent-secret", "Content-Type": "application/json" }, body: JSON.stringify({ name: "X", status: "idle" }) });
assert.equal(r.status, 200);

// Run now / Stop: same login checks as PowerShell
const jw = await jwt();
r = await call("/api/tasks", { headers: { Cookie: cookie } });
assert.equal(r.status, 403, "needs the Access login too");
r = await call("/api/tasks", { headers: { Authorization: "Bearer agent-secret", "Cf-Access-Jwt-Assertion": jw } });
assert.equal(r.status, 401, "the agent token can't run tasks");
r = await call("/api/tasks", { headers: { Cookie: cookie, "Cf-Access-Jwt-Assertion": jw } });
assert.equal((await r.json()).tasks[0].bot, "Job Hunter");
assert.deepEqual(forwarded, { action: "list", name: "", email: "andrew@example.com" });
const post = (body, headers = {}) => call("/api/tasks", { method: "POST", headers: { Cookie: cookie, "Cf-Access-Jwt-Assertion": jw, Origin: base, ...headers }, body: JSON.stringify(body) });
r = await post({ action: "run", name: "AgentHQ - Job Hunter" }, { Origin: "https://evil.example" });
assert.equal(r.status, 403, "another site can't press Run with your cookie");
r = await post({ action: "delete", name: "AgentHQ - Job Hunter" });
assert.equal(r.status, 400);
r = await post({ action: "run", name: "Microsoft\\Windows\\Defrag" });
assert.equal(r.status, 400, "only AgentHQ tasks");
r = await post({ action: "run", name: "AgentHQ - Job; Hunter" });
assert.equal(r.status, 400);
forwarded = null;
r = await post({ action: "stop", name: "AgentHQ - Job Hunter" });
assert.equal(r.status, 200);
assert.deepEqual(forwarded, { action: "stop", name: "AgentHQ - Job Hunter", email: "andrew@example.com" });
r = await call("/api/tasks", { headers: { Cookie: cookie, "Cf-Access-Jwt-Assertion": jw } }, { ...env, SHELL: "off" });
assert.equal(r.status, 404);

// ---------- the relay ----------
class FakeWS {
  constructor() { this.sent = []; this.readyState = 1; this.att = null; this.closed = null; }
  send(x) { this.sent.push(JSON.parse(x)); }
  close(code, reason) { this.closed = [code, reason]; this.readyState = 3; }
  serializeAttachment(a) { this.att = a; }
  deserializeAttachment() { return this.att; }
}
class FakeCtx {
  constructor() { this.socks = []; }
  acceptWebSocket(w, tags) { this.socks.push({ w, tags }); }
  getWebSockets(tag) { return this.socks.filter((s) => !tag || s.tags.includes(tag)).map((s) => s.w); }
  getTags(w) { return this.socks.find((s) => s.w === w)?.tags ?? []; }
  drop(w) { this.socks = this.socks.filter((s) => s.w !== w); }
}
globalThis.WebSocketPair = class { constructor() { this[0] = new FakeWS(); this[1] = new FakeWS(); } };
const RealResponse = Response;
globalThis.Response = class extends RealResponse { // Node can't build a 101 response
  constructor(body, init = {}) { super(body, { ...init, status: init.status === 101 ? 200 : init.status }); this.webSocket = init.webSocket; }
};
const ctx = new FakeCtx();
const relay = new ShellRelay(ctx, {});
const join = async (role, extra = {}) => {
  const res = await relay.fetch(new Request("https://relay/x", { headers: { Upgrade: "websocket", "X-HQ-Role": role, ...extra } }));
  return { res, server: ctx.socks.at(-1)?.w };
};
const say = (w, msg) => relay.webSocketMessage(w, typeof msg === "string" ? msg : JSON.stringify(msg));

assert.equal((await relay.fetch(new Request("https://relay/x"))).status, 426);
assert.equal((await relay.fetch(new Request("https://relay/x", { headers: { Upgrade: "websocket" } }))).status, 400);
assert.deepEqual(await (await relay.fetch(new Request("https://relay/status"))).json(), { pc: false });
assert.match((await (await relay.fetch(new Request("https://relay/task", { method: "POST", body: "{}" }))).json()).error, /isn't connected/);

const { server: page } = await join("page", { "X-HQ-Email": "andrew@example.com" });
const sid = page.att.sid;
assert.match(sid, /^[a-z0-9]{12}$/);
assert.deepEqual(page.sent.shift(), { t: "hello", sid, pc: false });
await say(page, { t: "open", cols: 120, rows: 40 });
assert.deepEqual(page.sent.shift(), { t: "pc", online: false }, "no PC yet");

const { server: pc } = await join("pc");
assert.deepEqual(page.sent.shift(), { t: "pc", online: true });
await say(page, { t: "open", cols: 9999, rows: "x", cwd: "C:\\Users\\you\\Documents" });
assert.deepEqual(pc.sent.shift(), { sid, t: "open", cols: 500, rows: 30, email: "andrew@example.com", cwd: "C:\\Users\\you\\Documents" });
await say(page, { t: "in", d: "dir\r" });
assert.deepEqual(pc.sent.shift(), { sid, t: "in", d: "dir\r" });
await say(page, { t: "in", d: "x".repeat(70_000) });
assert.equal(pc.sent.shift().d.length, 65_536);
await say(page, { t: "exec", d: "rm" });
await say(page, "not json");
await say(page, { t: "out", sid: "other", d: "fake output" });
assert.equal(pc.sent.length, 0, "pages can only send open, in, resize, close");

await say(pc, { sid, t: "out", d: "PS C:\\> " });
assert.deepEqual(page.sent.shift(), { sid, t: "out", d: "PS C:\\> " });
await say(pc, { sid: "zzzzzzzzzzzz", t: "out", d: "lost" });
await say(pc, { sid, t: "open" });
assert.equal(page.sent.length, 0, "output only reaches its own page");

await say(pc, { t: "hello", sids: [sid, "deadbeef0000", "../bad"] });
assert.deepEqual(pc.sent.splice(0), [{ sid: "deadbeef0000", t: "close" }], "the PC closes shells whose page is gone");

// Run now / Stop through the relay
const ask = (body) => relay.fetch(new Request("https://relay/task", { method: "POST", body: JSON.stringify(body) }));
pc.sent.length = 0;
let pending = ask({ action: "run", name: "AgentHQ - Job Hunter", email: "andrew@example.com" });
await new Promise((ok) => setTimeout(ok, 0));
const q = pc.sent.shift();
assert.equal(q.t, "task");
assert.deepEqual({ ...q, id: 0 }, { t: "task", id: 0, action: "run", name: "AgentHQ - Job Hunter", email: "andrew@example.com" });
await say(page, { t: "task", id: q.id, ok: true, note: "fake" });
await say(pc, { t: "task", id: q.id, ok: true, note: "Started.", tasks: [{ name: "AgentHQ - Job Hunter" }] });
assert.deepEqual(await (await pending).json(), { pc: true, ok: true, note: "Started.", tasks: [{ name: "AgentHQ - Job Hunter" }] });
assert.equal((await (await ask({ action: "format", name: "x" })).json()).ok, false);
relay.taskWaitMs = 20;
assert.match((await (await ask({ action: "list" })).json()).error, /didn't answer/);
pc.sent.length = 0;

// a second PC replaces the first
const { server: pc2 } = await join("pc");
assert.deepEqual(pc.closed, [4000, "Another PC connected"]);
page.sent.length = 0;
await relay.webSocketClose(pc);
ctx.drop(pc);
assert.equal(page.sent.length, 0, "still online: the new PC is connected");

// the page closes: its shell on the PC is closed too
await relay.webSocketClose(page);
assert.deepEqual(pc2.sent.at(-1), { sid, t: "close" });
ctx.drop(page);

// the PC goes away: pages hear about it
const { server: page2 } = await join("page");
page2.sent.length = 0;
pc2.readyState = 3;
await relay.webSocketClose(pc2);
ctx.drop(pc2);
assert.deepEqual(page2.sent, [{ t: "pc", online: false }]);

// at most 4 PowerShell windows
for (let i = 0; i < 3; i++) await join("page");
assert.equal((await join("page")).res.status, 429);

globalThis.Response = RealResponse;
console.log("shell test passed");
