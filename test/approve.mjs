// Phone approvals: device logins (remember this phone, log out a device), what's waiting (/api/waiting),
// Approve / Decline a GoodPicks pick through the PC, and the alerts that open the approval page.
// Run:  node test/approve.mjs
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, sendPush, DEVICE_DAYS } from "../src/index.js";

// ---------- a fake Cloudflare Access (same idea as test/shell.mjs) ----------
const TEAM = "your-team";
const ISS = `https://${TEAM}.cloudflareaccess.com`;
const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
const real = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const jwk = await crypto.subtle.exportKey("jwk", real.publicKey);
const discordPosts = []; // what reached Discord (its webhook, below)
globalThis.fetch = async (url, init) => {
  if (String(url) === `${ISS}/cdn-cgi/access/certs`) return new Response(JSON.stringify({ keys: [{ kid: "k1", kty: "RSA", alg: "RS256", n: jwk.n, e: jwk.e }] }));
  if (String(url).startsWith("https://discord.com/api/webhooks/")) { discordPosts.push(JSON.parse(init.body)); return new Response(null, { status: 204 }); }
  return new Response("", { status: 201 }); // push services
};
async function jwt() {
  const now = Math.floor(Date.now() / 1000);
  const head = enc({ alg: "RS256", kid: "k1", typ: "JWT" });
  const body = enc({ iss: ISS, aud: ["aud123"], email: "Owner@Example.com", exp: now + 3600, iat: now });
  const sig = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", real.privateKey, new TextEncoder().encode(`${head}.${body}`))).toString("base64url");
  return `${head}.${body}.${sig}`;
}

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

// the PC, through the relay: answers each task with `reply`
const tasks = [];
let reply = { ok: true, note: "Approved: Flemings U12.5 points. Publish it in the GoodPicks review queue." };
const relayNs = {
  idFromName: (n) => n,
  get: () => ({
    fetch: async (r, init) => {
      const request = r instanceof Request ? r : new Request(r, init);
      const path = new URL(request.url).pathname;
      if (path === "/status") return Response.json({ pc: true, online: true, at: Date.now() });
      if (path === "/task") { tasks.push(await request.json()); return Response.json({ pc: true, ...reply }); }
      return new Response("relayed");
    },
  }),
};
const env = { DB: new D1(), HQ_TOKEN: "agent-secret", VIEW_PASSWORD: "view-secret", SHELL_TOKEN: "shell-secret", SHELL: "on", ACCESS_TEAM: TEAM, SHELL_RELAY: relayNs };
_resetSchemaForTests();
const base = "https://agent-hq.example.workers.dev";
const call = (path, init = {}, e = env) => worker.fetch(new Request(base + path, init), e);
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";
const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
async function logIn(ua, e = env) {
  const r = await call("/api/login", { method: "POST", headers: { "User-Agent": ua }, body: JSON.stringify({ password: "view-secret" }) }, e);
  assert.equal(r.status, 200);
  const set = r.headers.get("Set-Cookie");
  assert.match(set, new RegExp(`Max-Age=${DEVICE_DAYS * 86400}`), "remembered for 30 days");
  assert.match(set, /HttpOnly; Secure; SameSite=Strict/);
  return set.split(";")[0];
}
const as = (cookie, extra = {}) => ({ headers: { Cookie: cookie, Origin: base, ...extra } });
const status = async (cookie) => (await call("/api/status", as(cookie))).status;

// ---------- devices ----------
const phone = await logIn(IPHONE);
assert.match(phone, /^hq_session=v2\.[a-f0-9]{16}\.[A-Za-z0-9_-]{43}$/);
const pc = await logIn(WINDOWS);
assert.equal(await status(phone), 200);
assert.equal(await status(pc), 200);
let list = await (await call("/api/devices", as(phone))).json();
assert.equal(list.devices.length, 2);
assert.deepEqual(list.devices.map((d) => d.label).sort(), ["Windows PC, Chrome", "iPhone, Safari"]);
assert.equal(list.devices.find((d) => d.current).label, "iPhone, Safari");
assert.ok(list.this_device.expires > Date.now() + 29 * 86400_000);
assert.equal(JSON.stringify(list).includes(phone.split(".")[2]), false, "the secret is never listed");
assert.equal((await call("/api/devices")).status, 401);

// a forged or altered cookie doesn't count
const [, id, secret] = phone.split(".");
assert.equal(await status(`hq_session=v2.${id}.${"A".repeat(43)}`), 401);
assert.equal(await status(`hq_session=v2.${"0".repeat(16)}.${secret}`), 401);
assert.equal(await status("hq_session=v2.nope"), 401);

// log out one device from another: that one loses access, the rest keep it
const pcId = list.devices.find((d) => !d.current).id;
assert.equal((await call("/api/devices/revoke", { method: "POST", ...as(phone, { Origin: "https://evil.example" }), body: JSON.stringify({ id: pcId }) })).status, 403);
assert.equal((await call("/api/devices/revoke", { method: "POST", body: JSON.stringify({ id: pcId }) })).status, 401);
assert.equal((await call("/api/devices/revoke", { method: "POST", ...as(phone), body: JSON.stringify({ id: "x" }) })).status, 400);
let r = await call("/api/devices/revoke", { method: "POST", ...as(phone), body: JSON.stringify({ id: pcId }) });
assert.deepEqual(await r.json(), { ok: true, removed: 1, note: "That device is logged out." });
assert.equal(await status(pc), 401);
assert.equal(await status(phone), 200);

// a login from before device sessions keeps working until "log out every other device"
async function oldCookie(password) {
  const te = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", te.encode(password), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return "hq_session=" + Buffer.from(await crypto.subtle.sign("HMAC", key, te.encode("agent-hq-viewer:v1"))).toString("base64url");
}
const legacy = await oldCookie("view-secret");
assert.equal(await status(legacy), 200);
assert.equal((await (await call("/api/devices", as(legacy))).json()).old_logins, true);
const laptop = await logIn(WINDOWS);
r = await call("/api/devices/revoke", { method: "POST", ...as(phone), body: JSON.stringify({ others: true }) });
assert.equal((await r.json()).removed, 1);
assert.equal(await status(laptop), 401);
assert.equal(await status(legacy), 401, "old-style logins end too");
assert.equal(await status(phone), 200, "this phone stays logged in");
assert.equal((await (await call("/api/devices", as(phone))).json()).old_logins, false);

// changing the viewer password logs every device out; an expired session doesn't count
assert.equal(await status(phone), 200);
assert.equal((await call("/api/status", as(phone), { ...env, VIEW_PASSWORD: "new-secret" })).status, 401);
const short = await logIn(IPHONE);
env.DB.db.prepare("UPDATE devices SET expires = ? WHERE id = ?").run(Date.now() - 1, short.split(".")[1]);
assert.equal(await status(short), 401);

// logging out ends this device's session for good, even if the cookie was copied
const spare = await logIn(IPHONE);
r = await call("/api/logout", { method: "POST", ...as(spare) });
assert.match(r.headers.get("Set-Cookie"), /Max-Age=0/);
assert.equal(await status(spare), 401);

// ---------- what's waiting ----------
const auth = { Authorization: "Bearer agent-secret" };
const checkin = (body) => call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify(body) });
const K1 = "0123456789abcdef";
const K2 = "fedcba9876543210";
await checkin({ name: "GoodPicks scheduler", group: "Betting", status: "needs_approval", message: "2 picks to review",
  ask: { do: "Approve or decline each pick. Nothing is published until you publish it.",
    items: [{ t: "NBA: Flemings U12.5 points", s: "DK -115, A, 17.6%", a: "pick", k: K1 }, { t: "NHL: Jenner O1.5 shots", a: "pick", k: K2 }] } });
await checkin({ name: "Applications", group: "Jobs", status: "idle", message: "1 to submit",
  list: { title: "To submit", items: [{ t: "Acme: Intern", a: "applied", k: "aaaaaaaaaaaaaaaa" }, { t: "Just a note" }] } });
await checkin({ name: "Scanner", group: "Betting", status: "needs_approval", message: "3 price gaps", ask: { items: [{ t: "Rain in NYC: 12% gap" }] } });
await call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ session_id: "s1", cwd: "C:\\x\\agent-hq", hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" } }) });
// a scheduled bot that runs on Claude Code (Job Hunter) finished with a report: it is on the page like any bot
await checkin({ name: "Job Hunter", group: "Career", system: "Claude Code", status: "needs_approval", message: "17 new matches" });

assert.equal((await call("/api/waiting")).status, 401);
let w = await (await call("/api/waiting", as(phone))).json();
assert.deepEqual(w.waiting.map((x) => x.name).sort(), ["Applications", "GoodPicks scheduler", "Job Hunter", "Scanner"], "Claude Code session approvals stay in their session");
const gb = w.waiting.find((x) => x.name === "GoodPicks scheduler");
assert.deepEqual(gb.ask.items.map((it) => [it.a, it.k]), [["pick", K1], ["pick", K2]]);
assert.deepEqual(w.waiting.find((x) => x.name === "Applications").list.items, [{ t: "Acme: Intern", a: "applied", k: "aaaaaaaaaaaaaaaa" }]);
assert.deepEqual(w.missed, []);

// ---------- Approve / Decline a pick ----------
const jw = await jwt();
const item = (body, c = phone, extra = {}) => call("/api/item", { method: "POST", ...as(c, { "Cf-Access-Jwt-Assertion": jw, ...extra }), body: JSON.stringify(body) });
assert.equal((await item({ action: "pick", key: K1, decision: "publish" })).status, 400, "approve or decline only");
assert.equal((await item({ action: "pick", key: K1 })).status, 400);
assert.equal((await item({ action: "pick", key: "x; rm -rf", decision: "approve" })).status, 400);
assert.equal((await item({ action: "pick", key: K1, decision: "approve" }, phone, { "Cf-Access-Jwt-Assertion": "" })).status, 403, "needs the Access login too");
assert.equal((await item({ action: "pick", key: K1, decision: "approve" }, legacy)).status, 401, "a logged-out device can't");
assert.equal((await call("/api/item", { method: "POST", headers: { ...auth, "Cf-Access-Jwt-Assertion": jw }, body: JSON.stringify({ action: "pick", key: K1, decision: "approve" }) })).status, 401, "a bot's token can't approve");
assert.equal(tasks.length, 0, "none of those reached the PC");

// the PC says no (already decided, game started...): the pick stays on the list
reply = { ok: false, error: "That pick is already approved." };
r = await item({ action: "pick", key: K1, decision: "approve" });
assert.deepEqual(await r.json(), { pc: true, ok: false, error: "That pick is already approved." });
assert.equal((await (await call("/api/waiting", as(phone))).json()).waiting.find((x) => x.name === "GoodPicks scheduler").ask.items.length, 2);

reply = { ok: true, note: "Approved: Flemings U12.5 points. Publish it in the GoodPicks review queue." };
env.DISCORD_WEBHOOK = "https://discord.com/api/webhooks/9/x";
discordPosts.length = 0;
r = await item({ action: "pick", key: K1, decision: "approve" });
assert.equal((await r.json()).ok, true);
assert.equal(discordPosts.length, 1, "an approved pick goes to Discord");
assert.match(discordPosts[0].content, /Approved:\*\* NBA: Flemings U12\.5 points \(DK -115, A, 17\.6%\)/);
assert.deepEqual(tasks.at(-1), { action: "pick", key: K1, decision: "approve", email: "owner@example.com" });
w = await (await call("/api/waiting", as(phone))).json();
let desk = w.waiting.find((x) => x.name === "GoodPicks scheduler");
assert.deepEqual(desk.ask.items.map((it) => it.k), [K2], "the decided pick leaves the list");
assert.equal(desk.status, "needs_approval");

reply = { ok: true, note: "Declined: Jenner O1.5 shots." };
discordPosts.length = 0;
await item({ action: "pick", key: K2, decision: "decline" });
assert.equal(tasks.at(-1).decision, "decline");
assert.equal(discordPosts.filter((m) => /Jenner/.test(m.content)).length, 0, "a declined pick doesn't");
delete env.DISCORD_WEBHOOK;
w = await (await call("/api/waiting", as(phone))).json();
assert.equal(w.waiting.some((x) => x.name === "GoodPicks scheduler"), false, "nothing left: the desk is done");
const row = env.DB.db.prepare("SELECT status, message FROM agents WHERE id = 'goodpicks-scheduler'").get();
assert.deepEqual({ ...row }, { status: "idle", message: "All picks reviewed" });
const log = await (await call("/api/log/goodpicks-scheduler", as(phone))).json();
assert.ok(log.lines.some((l) => l.t === "Declined: Jenner O1.5 shots."), "each decision is in the desk's terminal");

// Mark applied from the phone: the job leaves "To submit"
reply = { ok: true, note: "Marked Acme applied in the tracker." };
await item({ action: "applied", key: "aaaaaaaaaaaaaaaa" });
assert.deepEqual(tasks.at(-1), { action: "applied", key: "aaaaaaaaaaaaaaaa", email: "owner@example.com" });
w = await (await call("/api/waiting", as(phone))).json();
assert.equal(w.waiting.some((x) => x.name === "Applications"), false);

// ---------- Job Hunter's New matches (type=side) and Draft application ----------
const side = (body, h = auth) => call("/api/checkin?type=side", { method: "POST", headers: h, body: JSON.stringify(body) });
const D1K = "1111aaaa2222bbbb", D2K = "3333cccc4444dddd";
const matches = { title: "New matches", more: 3, items: [
  { t: "Fabrikam: Security Intern", s: "High fit, found Dec 21", u: "https://example.com/f", a: "draft", k: D1K },
  { t: "Tailspin: ML Intern", s: "Medium fit, found Dec 20", u: "javascript:alert(1)", a: "draft", k: D2K }] };
assert.equal((await side({ name: "Job Hunter", list: matches }, {})).status, 401, "bots only");
assert.equal((await side({ name: "Nobody yet", list: matches })).status, 404, "only on a desk that exists");
assert.equal((await side({ name: "Job Hunter", list: "nope" })).status, 400);
assert.equal((await side({ list: matches })).status, 400);
assert.equal((await side({ name: "Job Hunter", list: matches })).status, 200);
const hunterRow = () => JSON.parse(env.DB.db.prepare("SELECT detail FROM agents WHERE id = 'job-hunter'").get().detail);
let hs = hunterRow().side;
assert.equal(hs.title, "New matches");
assert.deepEqual(hs.items.map((it) => [it.a, it.k]), [["draft", D1K], ["draft", D2K]]);
assert.equal(hs.items[1].u, undefined, "only http(s) links");
// Job Hunter's own check-ins keep the list (it's another bot's)
await checkin({ name: "Job Hunter", group: "Career", system: "Claude Code", status: "needs_approval", message: "18 new matches",
  ask: { do: "Read the report.", items: [{ t: "Report: 18 new matches" }] } });
assert.equal(hunterRow().side.items.length, 2, "a desk's own check-in doesn't touch its side list");

// Draft application from the phone: the PC starts the Career agent; the match leaves the list, the desk still waits
assert.equal((await item({ action: "draft", key: "../../etc" })).status, 400);
assert.equal((await item({ action: "draft", key: D1K }, phone, { "Cf-Access-Jwt-Assertion": "" })).status, 403, "needs the Access login too");
reply = { ok: true, note: "The Career agent is drafting Fabrikam: Security Intern. You submit it." };
r = await item({ action: "draft", key: D1K });
assert.deepEqual(await r.json(), { pc: true, ok: true, note: "The Career agent is drafting Fabrikam: Security Intern. You submit it." });
assert.deepEqual(tasks.at(-1), { action: "draft", key: D1K, email: "owner@example.com" });
hs = hunterRow().side;
assert.deepEqual(hs.items.map((it) => it.k), [D2K], "the drafted match leaves New matches");
let hunterNow = env.DB.db.prepare("SELECT status FROM agents WHERE id = 'job-hunter'").get();
assert.equal(hunterNow.status, "needs_approval", "the desk still waits on its report");
assert.equal(hunterRow().ask.items.length, 1);
// the PC says no (already started, Career agent busy): the match stays
reply = { ok: false, error: "The Career agent is busy with another draft. Try again in a few minutes." };
r = await item({ action: "draft", key: D2K });
assert.equal((await r.json()).ok, false);
assert.equal(hunterRow().side.items.length, 1);
// null clears it
assert.equal((await side({ name: "Job Hunter", list: null })).status, 200);
assert.equal(hunterRow().side, undefined);

// ---------- alerts open the approval page ----------
const urls = [];
const spy = { ...env, VAPID_PUBLIC: "x", VAPID_PRIVATE: "y", DB: { prepare: (sql) => ({ bind: (...a) => { if (/INSERT INTO push_msgs/.test(sql)) urls.push(a[3]); return { run: async () => ({}), all: async () => ({ results: [] }) }; }, all: async () => ({ results: [] }) }), batch: async (s) => s.map(() => ({ results: [] })) } };
await sendPush(spy, { id: "goodpicks-scheduler", name: "GoodPicks scheduler", system: "Bot", status: "needs_approval", message: "2 picks" }, base);
await sendPush(spy, { id: "cc-agent-hq", name: "agent-hq", system: "Claude Code", status: "needs_approval", message: "Wants Bash" }, base);
await sendPush(spy, { id: "money", name: "Money", system: "Bot", status: "error", message: "boom" }, base);
assert.deepEqual(urls, ["/approve.html?agent=goodpicks-scheduler", "/?agent=cc-agent-hq", "/?agent=money"]);

console.log("approve test passed");
