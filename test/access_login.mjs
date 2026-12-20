// Signing in to the office with Cloudflare Access (POST /api/login/access) instead of the viewer password.
// Run:  node test/access_login.mjs   (Node 22.13+)
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, accessViewSetup } from "../src/index.js";
import { _resetShellForTests } from "../src/shell.js";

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

// a fake Cloudflare Access: our own signing key at the team's certs URL
const TEAM = "your-team";
const ISS = `https://${TEAM}.cloudflareaccess.com`;
const AUD = "a".repeat(64);
const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
const pair = () => crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]),
  hash: "SHA-256" }, true, ["sign", "verify"]);
const real = await pair();
const forged = await pair();
const jwk = await crypto.subtle.exportKey("jwk", real.publicKey);
globalThis.fetch = async (url) => {
  assert.equal(String(url), `${ISS}/cdn-cgi/access/certs`);
  return new Response(JSON.stringify({ keys: [{ kid: "k1", kty: "RSA", alg: "RS256", n: jwk.n, e: jwk.e }] }));
};
async function jwt(claims = {}, key = real.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const head = enc({ alg: "RS256", kid: "k1", typ: "JWT" });
  const body = enc({ iss: ISS, aud: [AUD], email: "owner@example.com", exp: now + 3600, iat: now, ...claims });
  const sig = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${body}`))).toString("base64url");
  return `${head}.${body}.${sig}`;
}

_resetSchemaForTests();
_resetShellForTests?.();
const base = "https://hq.example.workers.dev";
const on = { DB: new D1(), HQ_TOKEN: "agent-secret", VIEW_PASSWORD: "view-secret", ACCESS_TEAM: TEAM, ACCESS_AUD: AUD,
  SHELL_EMAILS: "owner@example.com" };
const post = async (env, token, headers = {}) => worker.fetch(new Request(`${base}/api/login/access`, { method: "POST",
  headers: { Origin: base, "User-Agent": "Mozilla/5.0 (Windows NT 10.0) Chrome/130", ...(token ? { "Cf-Access-Jwt-Assertion": token } : {}), ...headers } }), env);

// signed in: a device session cookie that opens the office
let r = await post(on, await jwt());
assert.equal(r.status, 200);
assert.equal((await r.json()).email, "owner@example.com");
const cookie = r.headers.get("Set-Cookie");
assert.match(cookie, /^hq_session=v2\.[a-f0-9]{16}\.[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000$/);
const st = await worker.fetch(new Request(`${base}/api/status`, { headers: { Cookie: cookie.split(";")[0] } }), on);
assert.equal(st.status, 200, "the session opens the office");
const dev = on.DB.db.prepare("SELECT label FROM devices").get();
assert.equal(dev.label, "Windows PC, Chrome (Cloudflare Access)");

// refused: another email, a forged or expired token, another app, a cross-site page
r = await post(on, await jwt({ email: "someone@else.com" }));
assert.equal(r.status, 401);
assert.match((await r.json()).error, /someone@else\.com isn't allowed to open the office \(SHELL_EMAILS\)/);
assert.equal((await post(on, await jwt({}, forged.privateKey))).status, 401);
assert.equal((await post(on, await jwt({ exp: Math.floor(Date.now() / 1000) - 60 }))).status, 401);
assert.equal((await post(on, await jwt({ aud: ["b".repeat(64)] }))).status, 401);
assert.equal((await post(on, await jwt(), { Origin: "https://evil.example" })).status, 403);
// VIEW_EMAILS, when set, is the list for the office (SHELL_EMAILS still guards PowerShell)
r = await post({ ...on, VIEW_EMAILS: "dad@example.com, owner@example.com" }, await jwt({ email: "dad@example.com" }));
assert.equal(r.status, 200);
assert.equal((await post({ ...on, VIEW_EMAILS: "dad@example.com" }, await jwt())).status, 401);

// off: no AUD tag or email list pinned yet, turned off, or a request that didn't come through Access
for (const env of [{ ...on, ACCESS_AUD: "" }, { ...on, SHELL_EMAILS: "" }, { ...on, ACCESS_TEAM: "" }, { ...on, ACCESS_VIEW: "off" }]) {
  r = await post(env, await jwt());
  assert.equal(r.status, 404);
  assert.equal((await r.json()).off, true);
}
r = await post(on, "");
assert.equal(r.status, 404, "no Access token: the page just shows the password form");
assert.equal(accessViewSetup(on).on, true);
assert.equal(accessViewSetup({ ...on, VIEW_EMAILS: "x@y.z" }).setting, "VIEW_EMAILS");
// the password still works as the backup
r = await worker.fetch(new Request(`${base}/api/login`, { method: "POST", body: JSON.stringify({ password: "view-secret" }) }), on);
assert.equal(r.status, 200);
console.log("access_login: ok");
