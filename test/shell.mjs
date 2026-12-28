// Tests for PowerShell in the HQ: who may open a shell, and the relay between page and PC.
// Run:  node test/shell.mjs
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests } from "../src/index.js";
import { ShellRelay, accessLogin, _resetShellForTests } from "../src/shell.js";

// ---------- a fake Cloudflare Access: our own signing key, served at the team's certs URL ----------
const TEAM = "your-team";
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
  const body = enc({ iss: ISS, aud: ["aud123"], email: "Owner@Example.com", exp: now + 3600, iat: now, ...claims });
  const sig = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${body}`))).toString("base64url");
  return `${head}.${body}.${sig}`;
}

// ---------- the login checks on their own ----------
const env0 = { ACCESS_TEAM: TEAM };
const req = (token) => new Request("https://hq/x", { headers: token ? { "Cf-Access-Jwt-Assertion": token } : {} });
assert.deepEqual(await accessLogin(req(await jwt()), env0), { email: "owner@example.com", aud: "aud123" });
assert.equal(certFetches, 1);
await accessLogin(req(await jwt()), env0);
assert.equal(certFetches, 1, "signing keys are cached");
assert.match((await accessLogin(req(""), env0)).why, /Cloudflare Access login/);
assert.match((await accessLogin(req("a.b"), env0)).why, /Cloudflare Access login/);
assert.match((await accessLogin(req(await jwt({ exp: 1 })), env0)).why, /expired/);
assert.match((await accessLogin(req(await jwt({ iss: "https://evil.cloudflareaccess.com" })), env0)).why, /another team/);
assert.match((await accessLogin(req(await jwt({}, { key: other.privateKey })), env0)).why, /didn't check out/);
assert.match((await accessLogin(req(await jwt()), { ...env0, ACCESS_AUD: "nope" })).why, /another application/);
assert.equal((await accessLogin(req(await jwt()), { ...env0, ACCESS_AUD: "aud123" })).email, "owner@example.com");
assert.match((await accessLogin(req(await jwt()), { ...env0, SHELL_EMAILS: "someone@else.com" })).why, /isn't allowed/);
assert.equal((await accessLogin(req(await jwt()), { ...env0, SHELL_EMAILS: "x@y.z, owner@example.com" })).email, "owner@example.com");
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
let relaySays = null; // what the PC answers the next request with, once
const relayAsks = []; // every request the Worker handed the relay
const relayQueue = []; // answers for the next requests, in order ("down": the relay can't be reached)
const relayNs = {
  idFromName: (n) => n,
  get: () => ({
    fetch: async (r, init) => {
      const request = r instanceof Request ? r : new Request(r, init);
      if (new URL(request.url).pathname === "/status") return Response.json({ pc: true });
      if (new URL(request.url).pathname === "/task") {
        forwarded = await request.json();
        relayAsks.push(forwarded);
        if (relayQueue.length) {
          const next = relayQueue.shift();
          if (next === "down") throw new Error("relay down");
          return Response.json(next);
        }
        const says = relaySays;
        relaySays = null;
        return Response.json(says || { ok: true, pc: true, tasks: [{ name: "AgentHQ - Job Hunter", bot: "Job Hunter", state: "Ready", control: true }] });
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
// security review, Dec 19 2026: until SHELL_EMAILS and ACCESS_AUD pin it, the shell says how to
let st = await r.json();
assert.deepEqual([st.ok, st.email, st.pc], [true, "owner@example.com", true]);
assert.match(st.warn, /"SHELL_EMAILS": "owner@example.com"/);
assert.doesNotMatch(st.warn, /ACCESS_AUD/, "aud123 isn't an Access AUD tag, so it isn't offered");
const audTag = "a".repeat(64);
r = await call("/api/shell/status", { headers: { Cookie: cookie, "Cf-Access-Jwt-Assertion": await jwt({ aud: [audTag] }) } });
assert.match((await r.json()).warn, new RegExp(`"ACCESS_AUD": "${audTag}"`));
r = await call("/api/shell/status", { headers: { Cookie: cookie, "Cf-Access-Jwt-Assertion": await jwt({ aud: [audTag] }) } },
  { ...env, SHELL_EMAILS: "owner@example.com", ACCESS_AUD: audTag });
assert.deepEqual(await r.json(), { ok: true, email: "owner@example.com", pc: true });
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
assert.equal(forwarded.headers.get("X-HQ-Email"), "owner@example.com");

// the PC's connection (on /api/checkin, which skips Access)
r = await call("/api/checkin", { headers: ws });
assert.equal(r.status, 401);
r = await call("/api/checkin", { headers: { ...ws, Authorization: "Bearer agent-secret" } });
assert.equal(r.status, 401, "the hooks' token can't connect as the PC");
r = await call("/api/checkin", { headers: { ...ws, Authorization: "Bearer shell-secret" } }, { ...env, SHELL_TOKEN: "" });
assert.equal(r.status, 503);
forwarded = null;
r = await call("/api/checkin", { headers: { ...ws, Authorization: "Bearer shell-secret", "X-HQ-Email": "spoof@x.com", "X-HQ-Host": "office-pc" } });
assert.equal(await r.text(), "relayed");
assert.equal(forwarded.headers.get("X-HQ-Role"), "pc");
assert.equal(forwarded.headers.get("X-HQ-Email"), null);
assert.equal(forwarded.headers.get("X-HQ-Host"), "office-pc", "the PC's name reaches the relay, which tells two PCs apart by it");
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
assert.deepEqual(forwarded, { action: "list", name: "", email: "owner@example.com" });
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
assert.deepEqual(forwarded, { action: "stop", name: "AgentHQ - Job Hunter", email: "owner@example.com" });
r = await post({ action: "restart", name: "AgentHQ - Inbox" });
assert.equal(r.status, 200, "Restart is allowed");
assert.deepEqual(forwarded, { action: "restart", name: "AgentHQ - Inbox", email: "owner@example.com" });
r = await post({ action: "log", name: "AgentHQ - Inbox" });
assert.equal(r.status, 200, "Read log is allowed");
// Stop all: Stop for every bot that is running right now, and only those the HQ may stop
{
  const task = (bot, state, control = true) => ({ name: `AgentHQ - ${bot}`, bot, bots: [bot], state, control });
  const list = [task("GoodPicks scheduler", "Running"), task("Job Hunter", "Ready"), task("Chief", "Running"), task("PowerShell helper", "Running", false),
    task("Old bot", "Disabled"), { name: "Microsoft\\Defrag", state: "Running", control: true }, null];
  const after = [task("GoodPicks scheduler", "Ready"), task("Chief", "Ready")];
  relayAsks.length = 0;
  relayQueue.push({ ok: true, tasks: list }, { ok: true, note: "Stopped.", tasks: [task("Chief", "Running")] }, { ok: true, note: "Stopped.", tasks: after });
  r = await post({ action: "stopall" });
  assert.equal(r.status, 200);
  let d = await r.json();
  assert.deepEqual(relayAsks, [{ action: "list", email: "owner@example.com" }, { action: "stop", name: "AgentHQ - GoodPicks scheduler", email: "owner@example.com" },
    { action: "stop", name: "AgentHQ - Chief", email: "owner@example.com" }], "the list, then one Stop for each that is running; never the helper");
  assert.deepEqual(d, { ok: true, stopped: ["GoodPicks scheduler", "Chief"], failed: [],
    note: "Stopped GoodPicks scheduler and Chief. Each starts again at its next scheduled time, or with Run now on its card.", tasks: after });
  // nothing running: nothing is asked of any bot
  relayAsks.length = 0;
  relayQueue.push({ ok: true, tasks: [task("Job Hunter", "Ready"), task("PowerShell helper", "Running", false)] });
  d = await (await post({ action: "stopall" })).json();
  assert.equal(relayAsks.length, 1);
  assert.deepEqual([d.ok, d.stopped, d.note], [true, [], "Nothing was running, so nothing was stopped."]);
  // one that Windows won't stop is named, and the rest still are
  relayQueue.push({ ok: true, tasks: [task("A", "Running"), task("B", "Running"), task("C", "Running")] }, { ok: true, tasks: [] },
    { ok: false, error: "Access is denied." }, "down");
  d = await (await post({ action: "stopall" })).json();
  assert.deepEqual([d.ok, d.stopped, d.failed], [false, ["A"], [{ name: "B", error: "Access is denied." }, { name: "C", error: "Your PC didn't answer." }]]);
  assert.equal(d.note, "Stopped A. Each starts again at its next scheduled time, or with Run now on its card. Couldn't stop B: Access is denied. Couldn't stop C: Your PC didn't answer.");
  relayQueue.push({ ok: true, tasks: [task("A", "Running"), task("B", "Running"), task("C", "Running")] }, { ok: true }, { ok: true }, { ok: true });
  assert.equal((await (await post({ action: "stopall" })).json()).note, "Stopped A, B and C. Each starts again at its next scheduled time, or with Run now on its card.");
  // the PC is off, or the relay is: it says nothing was stopped
  relayQueue.push({ ok: false, pc: false, error: "Your PC isn't connected (is hq_shell.py running?)." });
  d = await (await post({ action: "stopall" })).json();
  assert.deepEqual(d, { ok: false, pc: false, error: "Your PC isn't connected (is hq_shell.py running?)." });
  relayQueue.push("down");
  assert.deepEqual(await (await post({ action: "stopall" })).json(), { ok: false, pc: false, error: "The relay isn't reachable right now, so nothing was stopped." });
  relayQueue.push({ ok: true });
  assert.match((await (await post({ action: "stopall" })).json()).error, /nothing was stopped/);
  // the same checks as Stop: your login, from the HQ's own page
  relayAsks.length = 0;
  assert.equal((await post({ action: "stopall" }, { Origin: "https://evil.example" })).status, 403);
  assert.equal((await call("/api/tasks", { method: "POST", headers: { Authorization: "Bearer agent-secret", Origin: base }, body: JSON.stringify({ action: "stopall" }) })).status, 401, "not with the agent token");
  assert.equal((await call("/api/tasks", { method: "POST", headers: { Cookie: cookie, Origin: base }, body: JSON.stringify({ action: "stopall" }) })).status, 403, "not without your Access login");
  assert.equal(relayAsks.length, 0);
}
// Open / Show in folder: a full Windows path, through the same checks
const open = (body, headers = {}) => call("/api/open", { method: "POST", headers: { Cookie: cookie, "Cf-Access-Jwt-Assertion": jw, Origin: base, ...headers }, body: JSON.stringify(body) });
const vid = "C:\\Users\\you\\Documents\\my-channel\\episodes\\ep00-test\\out\\final.mp4";
r = await open({ path: vid, how: "open" });
assert.equal(r.status, 200);
assert.deepEqual(forwarded, { action: "open", path: vid, email: "owner@example.com" });
r = await open({ path: vid, how: "reveal" });
assert.deepEqual(forwarded, { action: "reveal", path: vid, email: "owner@example.com" });
assert.equal((await open({ path: vid, how: "run" })).status, 400);
assert.equal((await open({ path: "/etc/passwd", how: "open" })).status, 400, "Windows paths only");
assert.equal((await open({ path: "C:\\Users\\you\\..\\x.mp4", how: "open" })).status, 400, "no climbing out");
assert.equal((await open({ path: vid, how: "open" }, { Origin: "https://evil.example" })).status, 403);
r = await call("/api/open", { method: "POST", headers: { Authorization: "Bearer agent-secret", "Cf-Access-Jwt-Assertion": jw, Origin: base }, body: JSON.stringify({ path: vid, how: "open" }) });
assert.equal(r.status, 401, "the agent token can't open files");
// Mark applied: an action from the list and a 16-character key, through the same checks
const item = (body, headers = {}) => call("/api/item", { method: "POST", headers: { Cookie: cookie, "Cf-Access-Jwt-Assertion": jw, Origin: base, ...headers }, body: JSON.stringify(body) });
r = await item({ action: "applied", key: "0123456789abcdef" });
assert.equal(r.status, 200);
assert.deepEqual(forwarded, { action: "applied", key: "0123456789abcdef", email: "owner@example.com" });
assert.equal((await item({ action: "delete", key: "0123456789abcdef" })).status, 400);
assert.equal((await item({ action: "applied", key: "x; rm" })).status, 400);
assert.equal((await item({ action: "applied", key: "0123456789abcdef" }, { Origin: "https://evil.example" })).status, 403);
// Read it: a 16-character key through the same checks; the PC is only asked to read, and only the letter comes back
const letter = (body, headers = {}) => call("/api/letter", { method: "POST", headers: { Cookie: cookie, "Cf-Access-Jwt-Assertion": jw, Origin: base, ...headers }, body: JSON.stringify(body) });
relaySays = { ok: true, pc: true, title: "Acme: Intern", text: "Dear Acme Team,\n\nKind regards,", note: "Read cover_letters/cover_acme.tex", more: "not passed on" };
r = await letter({ key: "0123456789abcdef" });
assert.equal(r.status, 200);
assert.deepEqual(forwarded, { action: "letter", key: "0123456789abcdef", email: "owner@example.com" });
assert.deepEqual(await r.json(), { ok: true, title: "Acme: Intern", text: "Dear Acme Team,\n\nKind regards," });
relaySays = { ok: true, title: "Acme: Intern", text: "x".repeat(20_000) };
assert.equal((await (await letter({ key: "0123456789abcdef" })).json()).text.length, 12_000, "a letter, not a book");
assert.deepEqual(await (await letter({ key: "0123456789abcdef" })).json(), { ok: false, error: "Your PC didn't answer." }, "an answer without a letter isn't one");
relaySays = { ok: false, error: "Unknown request." };
assert.match((await (await letter({ key: "0123456789abcdef" })).json()).error, /older than the HQ/);
relaySays = { ok: false, error: "That application isn't in the tracker any more." };
assert.deepEqual(await (await letter({ key: "0123456789abcdef" })).json(), { ok: false, error: "That application isn't in the tracker any more." });
forwarded = null;
assert.equal((await letter({ key: "../../x" })).status, 400);
assert.equal((await letter({})).status, 400);
assert.equal((await letter({ key: "0123456789abcdef" }, { Origin: "https://evil.example" })).status, 403);
r = await call("/api/letter", { method: "POST", headers: { Authorization: "Bearer agent-secret", "Cf-Access-Jwt-Assertion": jw, Origin: base }, body: JSON.stringify({ key: "0123456789abcdef" }) });
assert.equal(r.status, 401, "the agent token can't read letters");
assert.equal(forwarded, null, "none of those reached the PC");
// Ask for a change: the key and what you typed, cleaned to one line, through the same checks
const revise = (body, headers = {}) => call("/api/revise", { method: "POST", headers: { Cookie: cookie, "Cf-Access-Jwt-Assertion": jw, Origin: base, ...headers }, body: JSON.stringify(body) });
relaySays = { ok: true, pc: true, note: "The Career agent is changing the Acme cover letter.", more: "not passed on" };
r = await revise({ key: "0123456789abcdef", note: "  Say where I study,\nnot where I live.\u0007 " });
assert.equal(r.status, 200);
assert.deepEqual(forwarded, { action: "revise", key: "0123456789abcdef", note: "Say where I study, not where I live.", email: "owner@example.com" });
assert.deepEqual(await r.json(), { ok: true, note: "The Career agent is changing the Acme cover letter." });
await revise({ key: "0123456789abcdef", note: "word ".repeat(200) });
assert.equal(forwarded.note.length, 500, "a change, not an essay");
relaySays = { ok: false, error: "Unknown request." };
assert.match((await (await revise({ key: "0123456789abcdef", note: "Shorter opening." })).json()).error, /older than the HQ/);
relaySays = { ok: false, error: "The Career agent is still on another task. Try again when it reports." };
assert.deepEqual(await (await revise({ key: "0123456789abcdef", note: "Shorter opening." })).json(),
  { ok: false, error: "The Career agent is still on another task. Try again when it reports." });
forwarded = null;
assert.equal((await revise({ key: "0123456789abcdef", note: " \n " })).status, 400, "nothing to change");
assert.equal((await revise({ key: "0123456789abcdef" })).status, 400);
assert.equal((await revise({ key: "../../x", note: "Shorter opening." })).status, 400);
assert.equal((await revise({ key: "0123456789abcdef", note: "Shorter opening." }, { Origin: "https://evil.example" })).status, 403);
r = await call("/api/revise", { method: "POST", headers: { Authorization: "Bearer agent-secret", "Cf-Access-Jwt-Assertion": jw, Origin: base }, body: JSON.stringify({ key: "0123456789abcdef", note: "Shorter opening." }) });
assert.equal(r.status, 401, "the agent token can't ask for changes");
assert.equal(forwarded, null, "none of those reached the PC");
// Log a Kalshi bet: checked here, then again on the PC
const bet = (body, headers = {}) => call("/api/bet", { method: "POST", headers: { Cookie: cookie, "Cf-Access-Jwt-Assertion": jw, Origin: base, ...headers }, body: JSON.stringify(body) });
const goodBet = { ticker: "kxhighny-26dec18-b45.5", side: "NO", price: 96, contracts: 20, fee: 0, label: "NYC high", note: "the owner 10", rid: "a1b2c3d4" };
r = await bet(goodBet);
assert.equal(r.status, 200);
assert.deepEqual(forwarded, { action: "bet", email: "owner@example.com",
  bet: { ticker: "KXHIGHNY-26DEC18-B45.5", side: "no", price: 96, contracts: 20, fee: 0, label: "NYC high", note: "the owner 10", rid: "a1b2c3d4" } });
for (const bad of [{ ticker: "Colts -3" }, { side: "maybe" }, { price: 100 }, { price: 1.5 }, { contracts: 0 }, { rid: "zz" }]) {
  assert.equal((await bet({ ...goodBet, ...bad })).status, 400, JSON.stringify(bad));
}
assert.equal((await bet(goodBet, { Origin: "https://evil.example" })).status, 403);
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
  constructor() { this.socks = []; this.pings = new Map(); this.store = new Map(); this.storage = { get: async (k) => this.store.get(k), put: async (k, v) => { this.store.set(k, v); }, delete: async (k) => this.store.delete(k) }; }
  getWebSocketAutoResponseTimestamp(w) { return this.pings.get(w) ?? null; }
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
const presence = async () => (await relay.fetch(new Request("https://relay/status"))).json();
assert.deepEqual(await presence(), { pc: false, seen: null });
assert.match((await (await relay.fetch(new Request("https://relay/task", { method: "POST", body: "{}" }))).json()).error, /isn't connected/);

const { server: page } = await join("page", { "X-HQ-Email": "owner@example.com" });
const sid = page.att.sid;
assert.match(sid, /^[a-z0-9]{12}$/);
assert.deepEqual(page.sent.shift(), { t: "hello", sid, pc: false });
await say(page, { t: "open", cols: 120, rows: 40 });
assert.deepEqual(page.sent.shift(), { t: "pc", online: false }, "no PC yet");

const { server: pc } = await join("pc");
assert.deepEqual(page.sent.shift(), { t: "pc", online: true });
await say(page, { t: "open", cols: 9999, rows: "x", cwd: "C:\\Users\\you\\Documents" });
assert.deepEqual(pc.sent.shift(), { sid, t: "open", cols: 500, rows: 30, email: "owner@example.com", cwd: "C:\\Users\\you\\Documents" });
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
let pending = ask({ action: "run", name: "AgentHQ - Job Hunter", email: "owner@example.com" });
await new Promise((ok) => setTimeout(ok, 0));
const q = pc.sent.shift();
assert.equal(q.t, "task");
assert.deepEqual({ ...q, id: 0 }, { t: "task", id: 0, action: "run", name: "AgentHQ - Job Hunter", email: "owner@example.com" });
await say(page, { t: "task", id: q.id, ok: true, note: "fake" });
await say(pc, { t: "task", id: q.id, ok: true, note: "Started.", tasks: [{ name: "AgentHQ - Job Hunter" }] });
assert.deepEqual(await (await pending).json(), { pc: true, ok: true, note: "Started.", tasks: [{ name: "AgentHQ - Job Hunter" }] });
assert.equal((await (await ask({ action: "format", name: "x" })).json()).ok, false);
pending = ask({ action: "restart", name: "AgentHQ - Inbox", email: "owner@example.com" });
await new Promise((ok) => setTimeout(ok, 0));
const q2 = pc.sent.shift();
assert.equal(q2.action, "restart", "Restart reaches the PC");
await say(pc, { t: "task", id: q2.id, ok: true, note: "Restarted." });
assert.equal((await (await pending).json()).note, "Restarted.");
pending = ask({ action: "open", path: "C:\\Users\\you\\a.mp4", email: "owner@example.com" });
await new Promise((ok) => setTimeout(ok, 0));
const q3 = pc.sent.shift();
assert.equal(q3.action, "open");
assert.equal(q3.path, "C:\\Users\\you\\a.mp4", "the path reaches the PC");
await say(pc, { t: "task", id: q3.id, ok: true, note: "Opened a.mp4 on your PC." });
assert.equal((await (await pending).json()).note, "Opened a.mp4 on your PC.");
pending = ask({ action: "applied", key: "0123456789abcdef", email: "owner@example.com" });
await new Promise((ok) => setTimeout(ok, 0));
const q4 = pc.sent.shift();
assert.equal(q4.action, "applied");
assert.equal(q4.key, "0123456789abcdef", "the key reaches the PC");
await say(pc, { t: "task", id: q4.id, ok: true, note: "Marked Acme applied in the tracker." });
assert.equal((await (await pending).json()).note, "Marked Acme applied in the tracker.");
pending = ask({ action: "letter", key: "0123456789abcdef", note: "only a change request carries one", email: "owner@example.com" });
await new Promise((ok) => setTimeout(ok, 0));
const q4b = pc.sent.shift();
assert.equal(q4b.action, "letter");
assert.equal(q4b.key, "0123456789abcdef", "Read it: the key reaches the PC");
await say(pc, { t: "task", id: q4b.id, ok: true, title: "Acme: Intern", text: "Dear Acme Team," });
assert.deepEqual(await (await pending).json(), { pc: true, ok: true, text: "Dear Acme Team,", title: "Acme: Intern" }, "and the letter comes back through the relay, with whose it is");
assert.equal(q4b.note, undefined);
pending = ask({ action: "revise", key: "0123456789abcdef", note: "Say where I study.", email: "owner@example.com" });
await new Promise((ok) => setTimeout(ok, 0));
const q4c = pc.sent.shift();
assert.equal(q4c.action, "revise");
assert.equal(q4c.key, "0123456789abcdef");
assert.equal(q4c.note, "Say where I study.", "Ask for a change: what you typed reaches the PC");
await say(pc, { t: "task", id: q4c.id, ok: true, note: "The Career agent is changing the Acme cover letter." });
assert.equal((await (await pending).json()).note, "The Career agent is changing the Acme cover letter.");
pending = ask({ action: "why", since: 1798166100000.7, name: "x", key: "y", note: "z", email: "HQ" });
await new Promise((ok) => setTimeout(ok, 0));
const q4d = pc.sent.shift();
assert.deepEqual([q4d.action, q4d.since, q4d.key, q4d.note], ["why", 1798166100000.7, undefined, undefined], "why the PC went off: since when, and nothing else");
await say(pc, { t: "task", id: q4d.id, ok: true, events: [{ t: 1798166156000, kind: "off", by: "start_menu" }], started: 1798170240000, linked: "1798170300000", secret: "not passed on" });
assert.deepEqual(await (await pending).json(), { pc: true, ok: true, events: [{ t: 1798166156000, kind: "off", by: "start_menu" }], started: 1798170240000, linked: 1798170300000 });
pending = ask({ action: "why", since: "yesterday", email: "HQ" });
await new Promise((ok) => setTimeout(ok, 0));
const q4e = pc.sent.shift();
assert.equal(q4e.since, 0);
await say(pc, { t: "task", id: q4e.id, ok: true, events: Array.from({ length: 80 }, (_, i) => ({ t: i })), started: "soon", linked: -5 });
const capped = await (await pending).json();
assert.deepEqual([capped.events.length, capped.started, capped.linked], [60, undefined, undefined], "a long list is cut, and times that aren't times are dropped");
// PC health: the question carries nothing but itself, and the answer's findings come back (the Worker checks each field)
pending = ask({ action: "health", name: "x", key: "y", note: "z", since: 5, path: "C:\\x", email: "HQ" });
await new Promise((ok) => setTimeout(ok, 0));
const q4f = pc.sent.shift();
assert.deepEqual(Object.keys(q4f).sort(), ["action", "email", "id", "name", "t"]);
assert.equal(q4f.action, "health");
await say(pc, { t: "task", id: q4f.id, ok: true, health: { days: 7, parts: ["reboot"], reboot: true }, secret: "not passed on" });
assert.deepEqual(await (await pending).json(), { pc: true, ok: true, health: { days: 7, parts: ["reboot"], reboot: true } });
for (const notFindings of ["all fine", ["dev"], 7, null]) {
  pending = ask({ action: "health", email: "HQ" });
  await new Promise((ok) => setTimeout(ok, 0));
  await say(pc, { t: "task", id: pc.sent.shift().id, ok: true, health: notFindings });
  assert.deepEqual(await (await pending).json(), { pc: true, ok: true }, "an answer that isn't a set of findings is dropped");
}
pending = ask({ action: "log", name: "AgentHQ - Inbox", email: "owner@example.com" });
await new Promise((ok) => setTimeout(ok, 0));
const q5 = pc.sent.shift();
assert.equal(q5.action, "log");
await say(pc, { t: "task", id: q5.id, ok: true, note: "The last 2 lines of logs\\inbox-bot.log", text: "a\nb" });
assert.equal((await (await pending).json()).text, "a\nb", "the log's text comes back");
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

// the PC's minute "ping" keeps it online; three missed and it counts as offline, though the connection looks open
let p = await presence();
assert.equal(p.pc, true, "just connected");
ctx.pings.set(pc2, new Date(Date.now() - 30_000));
p = await presence();
assert.equal(p.pc, true);
const lastPing = Date.now() - 10 * 60_000;
ctx.pings.set(pc2, new Date(lastPing));
pc2.att = { at: lastPing - 60_000 };
p = await presence();
assert.deepEqual(p, { pc: false, seen: lastPing }, "asleep: no ping for 10 minutes");
// a helper from before the ping (no connect time, no pings) is trusted while connected
const att = pc2.att;
pc2.att = null;
ctx.pings.delete(pc2);
assert.equal((await presence()).pc, true);
pc2.att = att;
ctx.pings.set(pc2, new Date(lastPing));

// the PC goes away: pages hear about it, and the relay remembers when it was last heard from
const { server: page2 } = await join("page");
page2.sent.length = 0;
pc2.readyState = 3;
await relay.webSocketClose(pc2);
ctx.drop(pc2);
assert.deepEqual(page2.sent, [{ t: "pc", online: false }]);
assert.deepEqual(await presence(), { pc: false, seen: lastPing });

// "bye" (Dec 25 2026): as Windows ends its session the PC says so, with how long ago a key or the mouse was touched.
// The relay keeps that until a PC connects again, and counts the PC as gone at once.
{
  const { server: pc3 } = await join("pc");
  let b = await presence();
  assert.deepEqual([b.pc, "bye" in b], [true, false]);
  page2.sent.length = 0;
  const t = Date.now();
  await say(pc3, { t: "bye", why: "off", idle: 3.6, text: "anything else it says is dropped" });
  assert.deepEqual(pc3.closed, [1000, "bye"], "the connection is closed, so nothing is sent to a PC that's leaving");
  assert.deepEqual(page2.sent, [{ t: "pc", online: false }]);
  b = await presence();
  assert.equal(b.pc, false);
  assert.ok(b.seen >= t && b.seen <= Date.now(), "it left when it said so");
  assert.deepEqual(b.bye, { at: b.seen, why: "off", idle: 4 });
  assert.match((await (await relay.fetch(new Request("https://relay/task", { method: "POST", body: JSON.stringify({ action: "list" }) }))).json()).error, /isn't connected/);
  // the connection's own end, a moment later, doesn't move the time it left (its last ping was up to a minute before)
  pc3.att = { at: t - 60_000 };
  ctx.pings.set(pc3, new Date(t - 50_000));
  await relay.webSocketClose(pc3);
  ctx.drop(pc3);
  assert.deepEqual(await presence(), b);
  // it connects again: what it said as it left is history
  const { server: pc4 } = await join("pc");
  assert.deepEqual(Object.keys(await presence()).sort(), ["pc", "seen"]);
  // only the PC can say it: from a page it's nothing
  await say(page2, { t: "bye", why: "off", idle: 1 });
  assert.deepEqual(Object.keys(await presence()).sort(), ["pc", "seen"]);
  assert.equal(pc4.closed, null);
  // signing out, and a helper that couldn't tell how long the PC was idle
  await say(pc4, { t: "bye", why: "logoff" });
  b = await presence();
  assert.deepEqual([b.pc, b.bye.why, b.bye.idle], [false, "logoff", null]);
  ctx.drop(pc4);
  // anything else it claims is cut down to the two kinds and a plain number
  const { server: pc5 } = await join("pc");
  await say(pc5, { t: "bye", why: "<b>because</b>", idle: -5 });
  b = await presence();
  assert.deepEqual([b.bye.why, b.bye.idle], ["off", null]);
  ctx.drop(pc5);
  const { server: pc6 } = await join("pc");
  await say(pc6, { t: "bye", why: "off", idle: "soon" });
  assert.equal((await presence()).bye.idle, null);
  ctx.drop(pc6);
  // a PC that just stops (a crash, sleep, no internet) said nothing, so there is nothing to pass on
  const { server: pc7 } = await join("pc");
  pc7.readyState = 3;
  await relay.webSocketClose(pc7);
  ctx.drop(pc7);
  b = await presence();
  assert.deepEqual([b.pc, "bye" in b], [false, false]);
}

// One PC at a time, and the PC that has the connection keeps it (Dec 26 2026). A helper names its PC as it connects;
// while a named PC is connected and heard from, another PC's helper is refused and noted, not let in to close it.
{
  const named = (host) => join("pc", host === undefined ? {} : { "X-HQ-Host": host });
  const rival = async () => (await presence()).rival;
  const { res: r1, server: a1 } = await named("office-pc");
  assert.equal(r1.status, 200);
  assert.deepEqual(a1.att.host, "office-pc");
  let p1 = await presence();
  assert.deepEqual([p1.pc, p1.host, "rival" in p1], [true, "office-pc", false]);
  // the same PC connects again (its helper restarted, or the network dropped): the new connection replaces the old
  const { res: r2, server: a2 } = await named("office-pc");
  assert.equal(r2.status, 200);
  assert.deepEqual(a1.closed, [4000, "Another PC connected"]);
  ctx.drop(a1);
  // a second PC's helper: refused, and the first PC's connection is left alone
  const before = ctx.socks.length;
  const t0 = Date.now();
  const { res: r3 } = await named("MINI");
  assert.equal(r3.status, 409);
  const said = await r3.json();
  assert.equal(said.holder, "office-pc");
  assert.match(said.error, /^Another PC \(office-pc\) is the HQ's PC right now, so this one waits\. Only one can be: turn the "AgentHQ - PowerShell helper" task off on one of them\.$/);
  assert.equal(ctx.socks.length, before, "no connection was accepted");
  assert.equal(a2.closed, null);
  let rv = await rival();
  assert.deepEqual([rv.h, rv.holder, rv.n], ["MINI", "office-pc", 1]);
  assert.ok(rv.first >= t0 && rv.first === rv.last);
  // it asks again each minute: one wait, counted
  await named("MINI");
  await named("MINI");
  rv = await rival();
  assert.deepEqual([rv.h, rv.n], ["MINI", 3]);
  assert.ok(rv.last >= rv.first);
  // it stopped asking for a while and starts again: a new wait, from now
  ctx.store.set("pc_rival", { ...rv, first: rv.first - 20 * 60_000, last: rv.last - 10 * 60_000 });
  await named("MINI");
  rv = await rival();
  assert.equal(rv.n, 1);
  assert.ok(rv.first >= t0);
  // a helper that gives no name (an older one) can't be this PC connecting again: refused too
  assert.equal((await named()).res.status, 409);
  assert.deepEqual([(await rival()).h, (await rival()).n], ["", 1]);
  // a name that isn't one (spaces, a line break, too long) counts as none
  for (const odd of ["two words", "a".repeat(41), "x\ty"]) assert.equal((await named(odd)).res.status, 409, odd);
  assert.equal((await rival()).h, "");
  assert.equal(a2.closed, null, "none of them touched the PC that has the connection");
  // the page still reaches that PC
  assert.equal((await (await relay.fetch(new Request("https://relay/task", { method: "POST", body: JSON.stringify({ action: "nope" }) }))).status), 400);

  // the first PC goes quiet (asleep, or its connection died without a goodbye): after three missed pings the other gets in
  await named("MINI");
  const quiet = Date.now() - 10 * 60_000;
  a2.att = { ...a2.att, at: quiet - 60_000 };
  ctx.pings.set(a2, new Date(quiet));
  const { res: r4, server: m1 } = await named("MINI");
  assert.equal(r4.status, 200);
  assert.deepEqual(a2.closed, [4000, "Another PC connected"]);
  ctx.drop(a2);
  p1 = await presence();
  assert.deepEqual([p1.pc, p1.host, "rival" in p1], [true, "MINI", false], "the PC that waited is in: nobody is waiting now");
  // and now the first PC, awake again, is the one that waits
  assert.equal((await named("office-pc")).res.status, 409);
  assert.deepEqual([(await rival()).h, (await rival()).holder], ["office-pc", "MINI"]);

  // a helper that gave no name is replaced by whoever connects, as it always was: nobody can say it's another PC
  m1.readyState = 3;
  await relay.webSocketClose(m1);
  ctx.drop(m1);
  const { server: old1 } = await named();
  assert.equal("host" in (await presence()), false);
  assert.equal("rival" in (await presence()), false, "with no named PC connected, nobody is being refused");
  const { res: r5, server: old2 } = await named();
  assert.equal(r5.status, 200);
  assert.deepEqual(old1.closed, [4000, "Another PC connected"]);
  ctx.drop(old1);
  const { res: r6, server: a3 } = await named("office-pc"); // the helper was just updated on this PC: its old connection goes
  assert.equal(r6.status, 200);
  assert.deepEqual(old2.closed, [4000, "Another PC connected"]);
  ctx.drop(old2);
  assert.equal("rival" in (await presence()), false, "office-pc is in, so its wait is over");
  a3.readyState = 3;
  await relay.webSocketClose(a3);
  ctx.drop(a3);
  ctx.store.delete("pc_rival");
}

// at most 4 PowerShell windows
for (let i = 0; i < 3; i++) await join("page");
assert.equal((await join("page")).res.status, 429);

globalThis.Response = RealResponse;

// ---------- Ask Chief (Dec 19 2026) ----------
{
  const origin = { Origin: base, "Content-Type": "application/json" };
  const ask = (q, headers = {}) => call("/api/chief/ask", { method: "POST", headers: { Cookie: cookie, ...origin, ...headers }, body: JSON.stringify({ q }) });
  let r = await call("/api/chief/ask", { method: "POST", headers: { Authorization: "Bearer agent-secret", ...origin }, body: JSON.stringify({ q: "hi" }) });
  assert.equal(r.status, 401, "a bot can't ask: a question is an instruction to Chief");
  r = await call("/api/chief/ask", { method: "POST", headers: { Cookie: cookie, Origin: "https://evil.example", "Content-Type": "application/json" }, body: JSON.stringify({ q: "hi" }) });
  assert.equal(r.status, 403);
  r = await call("/api/chief/ask", { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ q: "hi" }) });
  assert.equal(r.status, 403, "no Origin: not from the HQ page");
  assert.equal((await ask("   ")).status, 400);
  forwarded = null;
  let a = await (await ask("What failed today? Bearer abcdefghijklmnop", { "Cf-Access-Jwt-Assertion": await jwt() })).json();
  assert.deepEqual([a.ok, a.started], [true, true], "with an Access login it starts the PC's task at once");
  assert.deepEqual(forwarded, { action: "run", name: "AgentHQ - Chief asks", email: "owner@example.com" });
  a = await (await ask("Second question")).json();
  assert.deepEqual([a.ok, a.started], [true, false]);
  assert.match(a.note, /next check/);
  const bot = (b) => call("/api/checkin?type=chief", { method: "POST", headers: { Authorization: "Bearer agent-secret", "Content-Type": "application/json" }, body: JSON.stringify(b) });
  const list = (await (await bot({ action: "claim" })).json()).asks;
  assert.deepEqual(list.map((x) => x.q), ["What failed today? Bearer [hidden]", "Second question"]);
  assert.deepEqual((await (await bot({ action: "list" })).json()).asks, [], "claimed questions aren't handed out again");
  assert.equal((await bot({ action: "answer", id: list[0].id, text: "" })).status, 400);
  assert.equal((await bot({ action: "answer", id: 999, text: "x" })).status, 404);
  assert.equal((await bot({ action: "answer", id: list[0].id, text: "Inbox timed out once.\nRestarted it." })).status, 200);
  assert.equal((await bot({ action: "nope" })).status, 400);
  const view = await (await call("/api/chief", { headers: { Cookie: cookie } })).json();
  assert.deepEqual(view.asks.map((x) => x.status), ["working", "answered"]);
  assert.equal(view.asks[1].answer, "Inbox timed out once.\nRestarted it.");
  assert.equal(view.brief, null);
  assert.equal((await call("/api/chief")).status, 401);
  // "Why did it fail?" (Dec 21 2026): the HQ writes the question from the bot's desk and ties it to the bot
  const bot2 = { Authorization: "Bearer agent-secret", "Content-Type": "application/json" };
  await call("/api/checkin", { method: "POST", headers: bot2, body: JSON.stringify({ name: "Grader", group: "GoodPicks", system: "Python",
    status: "error", message: "KeyError: 'odds' with token=abc123secret" }) });
  await call("/api/checkin", { method: "POST", headers: bot2, body: JSON.stringify({ name: "Picker", group: "GoodPicks", system: "Python",
    status: "idle", message: "0 picks today" }) });
  const whyAsk = (why, kind, headers = {}) => call("/api/chief/ask", { method: "POST", headers: { Cookie: cookie, ...origin, ...headers },
    body: JSON.stringify({ why, kind }) });
  assert.equal((await whyAsk("no-such-bot")).status, 404);
  assert.equal((await call("/api/chief/ask", { method: "POST", headers: { ...bot2, Origin: base }, body: JSON.stringify({ why: "grader" }) })).status, 401,
    "a bot can't ask about itself either");
  const w = await (await whyAsk("grader")).json();
  assert.equal(w.ok, true);
  const again = await (await whyAsk("grader")).json();
  assert.equal(again.id, w.id, "one open question a bot");
  assert.match(again.note, /already/);
  const e = await (await whyAsk("picker", "empty")).json();
  const asks = (await (await call("/api/chief", { headers: { Cookie: cookie } })).json()).asks;
  const g = asks.find((x) => x.id === w.id), p = asks.find((x) => x.id === e.id);
  assert.equal(g.agent_id, "grader");
  assert.match(g.q, /^Why did Grader fail\? Its desk says, as data: "KeyError: 'odds' with token=\[hidden\]"/);
  assert.match(g.q, /chief\.py log "Grader"/);
  assert.match(g.q, /exact step\.$/);
  assert.match(p.q, /^Why has Picker made nothing lately\? It keeps checking in/);
  assert.equal(asks.find((x) => x.q === "Second question").agent_id, "", "a typed question is about no bot in particular");
  for (let i = 0; i < 9; i++) await ask(`q${i}`);
  assert.equal((await ask("one too many")).status, 429, "ten open questions at most");
  // Chief's latest brief, without its title and HQ-REPORT line
  await call("/api/checkin?type=report", { method: "POST", headers: { Authorization: "Bearer agent-secret", "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Chief", title: "Chief, 2026-12-19-2110", body: "# Chief, 2026-12-19-2110\n\n**Needs you**\n- Nothing\n\nHQ-REPORT: done | All clear" }) });
  const brief = (await (await call("/api/chief", { headers: { Cookie: cookie } })).json()).brief;
  assert.equal(brief.body, "**Needs you**\n- Nothing");
}
console.log("shell test passed");
