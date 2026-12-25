// Tests for bot reports and phone alerts (Web Push), without Cloudflare.
// Run:  node test/push.mjs
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { encryptPush, b64urlEncode, b64urlDecode, pushEndpointOk, _resetSchemaForTests, buildSummary, morningSummary } from "../src/index.js";

class Stmt {
  constructor(db, sql) { this.db = db; this.sql = sql; this.args = []; }
  bind(...args) { this.args = args; return this; }
  async first() { return this.db.prepare(this.sql).get(...this.args) ?? null; }
  async all() { return { results: this.db.prepare(this.sql).all(...this.args) }; }
  async run() { const r = this.db.prepare(this.sql).run(...this.args); return { meta: { changes: Number(r.changes) } }; }
  async exec() { return /^\s*(SELECT|WITH)/i.test(this.sql) || /RETURNING/i.test(this.sql) ? this.all() : this.run(); }
}
class D1 {
  constructor() { this.db = new DatabaseSync(":memory:"); }
  prepare(sql) { return new Stmt(this.db, sql); }
  async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.exec()); return out; }
}

const subtle = crypto.subtle;
const enc = (t) => new TextEncoder().encode(t);

// ---------- RFC 8291 Appendix A: the published example must come out byte for byte ----------
{
  const asPublic = b64urlDecode("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8");
  const jwk = { kty: "EC", crv: "P-256", x: b64urlEncode(asPublic.slice(1, 33)), y: b64urlEncode(asPublic.slice(33)), d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", ext: true };
  const privateKey = await subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const { d, ...pub } = jwk;
  const publicKey = await subtle.importKey("jwk", pub, { name: "ECDH", namedCurve: "P-256" }, true, []);
  const out = await encryptPush(
    { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" },
    enc("When I grow up, I want to be a watermelon"),
    { salt: b64urlDecode("DGv6ra1nlYgDCS1FRnbzlw"), senderKeys: { privateKey, publicKey } },
  );
  assert.equal(
    b64urlEncode(out),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  );
}

// ---------- a phone (user agent) that can decrypt what it receives ----------
async function makePhone() {
  const keys = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const pub = new Uint8Array(await subtle.exportKey("raw", keys.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const hk = async (salt, ikm, info, n) =>
    new Uint8Array(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]), n * 8));
  return {
    keys: { p256dh: b64urlEncode(pub), auth: b64urlEncode(auth) },
    async open(body) {
      const salt = body.slice(0, 16);
      assert.equal(new DataView(body.buffer, body.byteOffset).getUint32(16), 4096);
      const idlen = body[20];
      const sender = body.slice(21, 21 + idlen);
      const senderKey = await subtle.importKey("raw", sender, { name: "ECDH", namedCurve: "P-256" }, false, []);
      const shared = new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: senderKey }, keys.privateKey, 256));
      const ikm = await hk(auth, shared, new Uint8Array([...enc("WebPush: info\0"), ...pub, ...sender]), 32);
      const cek = await hk(salt, ikm, enc("Content-Encoding: aes128gcm\0"), 16);
      const nonce = await hk(salt, ikm, enc("Content-Encoding: nonce\0"), 12);
      const plain = new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: nonce }, await subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]), body.slice(21 + idlen)));
      assert.equal(plain.at(-1), 2); // last-record padding delimiter
      return JSON.parse(new TextDecoder().decode(plain.slice(0, -1)));
    },
  };
}

// ---------- VAPID keys like scripts/new-push-keys.mjs makes ----------
const vapid = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const vapidJwk = await subtle.exportKey("jwk", vapid.privateKey);
const vapidPublic = new Uint8Array(await subtle.exportKey("raw", vapid.publicKey));

const env = { DB: new D1(), HQ_TOKEN: "agent-secret", VIEW_PASSWORD: "view-secret", VAPID_PUBLIC: b64urlEncode(vapidPublic), VAPID_PRIVATE: vapidJwk.d };
_resetSchemaForTests();
const base = "https://hq.example.workers.dev";
let waits = [];
const ctx = { waitUntil: (p) => waits.push(p) };
const call = (path, init = {}) => worker.fetch(new Request(base + path, init), env, ctx);
const settle = async () => { const w = waits; waits = []; await Promise.all(w); };
const auth = { Authorization: "Bearer agent-secret", "Content-Type": "application/json" };

let r = await call("/api/login", { method: "POST", body: JSON.stringify({ password: "view-secret" }) });
const cookie = r.headers.get("Set-Cookie").split(";")[0];
const viewer = { Cookie: cookie };
// quiet hours hold alerts at night; this test checks alerts going out, whatever time it runs
r = await call("/api/quiet", { method: "POST", headers: { ...viewer, "Content-Type": "application/json" }, body: JSON.stringify({ on: false, from: 23, to: 7 }) });
if (r.status !== 200) throw new Error(`couldn't turn quiet hours off: ${r.status}`);
const page = { Cookie: cookie, Origin: base, "Content-Type": "application/json" };

// ---------- reports ----------
r = await call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ name: "Job Hunter", status: "working", message: "Searching" }) });
assert.equal(r.status, 200);
r = await call("/api/checkin?type=report", { method: "POST", headers: { ...auth, Authorization: "Bearer nope" }, body: "{}" });
assert.equal(r.status, 401);
r = await call("/api/checkin?type=report", { method: "POST", headers: auth, body: JSON.stringify({ name: "Job Hunter", body: "  " }) });
assert.equal(r.status, 400);
const report = "# Job Hunter, 2026-12-14\n\n| # | Fit |\n|---|---|\n| 1 | High |\n\nkey sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
r = await call("/api/checkin?type=report", { method: "POST", headers: auth, body: JSON.stringify({ name: "Job Hunter", title: "Job Hunter, 2026-12-14", body: report }) });
assert.equal(r.status, 200);
const { id: rid } = await r.json();
r = await call("/api/status", { headers: viewer });
const jh = (await r.json()).agents.find((a) => a.id === "job-hunter");
assert.equal(jh.detail.lastReport.id, rid);
assert.equal(jh.detail.lastReport.title, "Job Hunter, 2026-12-14");
r = await call(`/api/report/${rid}`);
assert.equal(r.status, 401); // viewers only
r = await call(`/api/report/${rid}`, { headers: viewer });
const got = await r.json();
assert.equal(got.agentId, "job-hunter");
assert.ok(got.body.includes("| 1 | High |"));
assert.ok(!got.body.includes("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"), "secrets hidden in reports");
assert.equal((await call("/api/report/999999", { headers: viewer })).status, 404);
// a later check-in keeps the Report button
await call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ name: "Job Hunter", status: "answered", message: "20 new", detail: "x" }) });
r = await call("/api/status", { headers: viewer });
assert.equal((await r.json()).agents.find((a) => a.id === "job-hunter").detail.lastReport.id, rid);
// keeps the last 10
for (let i = 0; i < 12; i++) {
  await call("/api/checkin?type=report", { method: "POST", headers: auth, body: JSON.stringify({ name: "Job Hunter", title: `run ${i}`, body: `report ${i}` }) });
}
r = await call("/api/reports/job-hunter", { headers: viewer });
const list = (await r.json()).reports;
assert.equal(list.length, 10);
assert.equal(list[0].title, "run 11");
assert.equal(list.at(-1).title, "run 2");
assert.equal((await call(`/api/report/${rid}`, { headers: viewer })).status, 404); // the first one aged out

// terminal lines through the bypassed path
r = await call("/api/checkin?type=log", { method: "POST", headers: auth, body: JSON.stringify({ name: "Job Hunter", lines: ["hello from the PC"] }) });
assert.equal(r.status, 200);
r = await call("/api/log/job-hunter", { headers: viewer });
assert.ok((await r.json()).lines.some((l) => l.t === "hello from the PC"));

// ---------- phone alerts ----------
assert.ok(pushEndpointOk("https://fcm.googleapis.com/fcm/send/abc"));
assert.ok(pushEndpointOk("https://web.push.apple.com/QOabc"));
assert.ok(pushEndpointOk("https://updates.push.services.mozilla.com/wpush/v2/abc"));
assert.ok(pushEndpointOk("https://wns2-bn3p.notify.windows.com/w/?token=abc"));
assert.ok(!pushEndpointOk("https://evil.example.com/push"));
assert.ok(!pushEndpointOk("https://fcm.googleapis.com.evil.com/x"));
assert.ok(!pushEndpointOk("http://fcm.googleapis.com/x"));
assert.ok(!pushEndpointOk("javascript:alert(1)"));

r = await call("/api/push/key");
assert.equal(r.status, 401);
r = await call("/api/push/key", { headers: viewer });
assert.equal((await r.json()).key, env.VAPID_PUBLIC);

const phone = await makePhone();
const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/phone-1", keys: phone.keys };
r = await call("/api/push/subscribe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(sub) });
assert.equal(r.status, 401);
r = await call("/api/push/subscribe", { method: "POST", headers: { ...page, Origin: "https://evil.example.com" }, body: JSON.stringify(sub) });
assert.equal(r.status, 403);
r = await call("/api/push/subscribe", { method: "POST", headers: { ...auth, Origin: base }, body: JSON.stringify(sub) });
assert.equal(r.status, 401); // the agent token can't subscribe
r = await call("/api/push/subscribe", { method: "POST", headers: page, body: JSON.stringify({ ...sub, endpoint: "https://evil.example.com/x" }) });
assert.equal(r.status, 400);
r = await call("/api/push/subscribe", { method: "POST", headers: page, body: JSON.stringify({ endpoint: sub.endpoint, keys: {} }) });
assert.equal(r.status, 400);
r = await call("/api/push/subscribe", { method: "POST", headers: page, body: JSON.stringify(sub) });
assert.equal(r.status, 200);

// capture what goes to the push service
const sent = [];
let reply = 201;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  sent.push({ url: String(url), init });
  return new Response(null, { status: reply });
};

async function checkPush(p, title) {
  assert.equal(p.url, sub.endpoint);
  const h = p.init.headers;
  assert.equal(h["Content-Encoding"], "aes128gcm");
  assert.equal(h.TTL, "86400");
  const [, t, k] = h.Authorization.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(k, env.VAPID_PUBLIC);
  const [h64, c64, s64] = t.split(".");
  const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(c64)));
  assert.equal(claims.aud, "https://fcm.googleapis.com");
  assert.equal(claims.sub, base);
  assert.ok(claims.exp > Date.now() / 1000 && claims.exp <= Date.now() / 1000 + 24 * 3600);
  assert.ok(await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, vapid.publicKey, b64urlDecode(s64), enc(`${h64}.${c64}`)), "VAPID signature verifies");
  const msg = await phone.open(new Uint8Array(p.init.body));
  assert.equal(msg.title, title);
  return msg;
}

r = await call("/api/push/test", { method: "POST", headers: page });
assert.deepEqual(await r.json(), { ok: true, sent: 1 });
let msg = await checkPush(sent.pop(), "Phone alerts are on");
assert.equal(msg.url, "/");

// an approval request pings the phone; a plain working update doesn't
await call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ name: "Job Hunter", status: "working", message: "again" }) });
await settle();
assert.equal(sent.length, 0);
await call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ name: "Job Hunter", status: "needs_approval", message: "20 new matches" }) });
await settle();
assert.equal(sent.length, 1);
msg = await checkPush(sent.pop(), "Job Hunter is waiting on you");
assert.equal(msg.body, "20 new matches. Tap to see what it needs.");
assert.equal(msg.url, "/approve.html?agent=job-hunter"); // the phone approval page

// the service worker's fallback asks for the newest alert
r = await call("/api/push/latest", { headers: viewer });
assert.equal((await r.json()).title, "Job Hunter is waiting on you");
assert.equal((await call("/api/push/latest")).status, 401);

// a phone that unsubscribed (410) is forgotten
reply = 410;
r = await call("/api/push/test", { method: "POST", headers: page });
assert.deepEqual(await r.json(), { ok: true, sent: 0 });
assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM push_subs").get().n, 0);
reply = 201;

// unsubscribe
await call("/api/push/subscribe", { method: "POST", headers: page, body: JSON.stringify(sub) });
r = await call("/api/push/unsubscribe", { method: "POST", headers: page, body: JSON.stringify({ endpoint: sub.endpoint }) });
assert.equal((await r.json()).removed, 1);

// no keys set: the page says so, nothing is sent
const noKeys = { ...env, VAPID_PUBLIC: "", VAPID_PRIVATE: "" };
r = await worker.fetch(new Request(base + "/api/push/key", { headers: viewer }), noKeys, ctx);
assert.equal((await r.json()).key, null);
r = await worker.fetch(new Request(base + "/api/push/test", { method: "POST", headers: page }), noKeys, ctx);
assert.equal(r.status, 503);

// deleting the agent deletes its reports
await call("/api/agents/job-hunter", { method: "DELETE", headers: viewer });
r = await call("/api/reports/job-hunter", { headers: viewer });
assert.equal((await r.json()).reports.length, 0);

// scheduled bots: next run and schedule reach the card; silly values are ignored
const tomorrow = Date.now() + 22 * 3600_000;
await call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ name: "Sched Bot", status: "answered", message: "done", next_run: tomorrow, schedule: "Weekdays at 8:12 AM" }) });
r = await call("/api/status", { headers: viewer });
let sb = (await r.json()).agents.find((a) => a.id === "sched-bot");
assert.equal(sb.detail.nextRun, tomorrow);
assert.equal(sb.detail.schedule, "Weekdays at 8:12 AM");
await call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ name: "Sched Bot", status: "working", message: "again", next_run: "soon" }) });
await call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ name: "Sched Bot", status: "answered", message: "x", next_run: Date.now() + 400 * 86400_000 }) });
r = await call("/api/status", { headers: viewer });
sb = (await r.json()).agents.find((a) => a.id === "sched-bot");
assert.equal(sb.detail.nextRun, tomorrow, "bad next_run values don't replace the good one");

// ---------- morning summary ----------
await call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ name: "Grader", status: "error", message: "ESPN didn't answer" }) });
await call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ name: "Writer", status: "working", message: "drafting" }) });
await call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ name: "Writer", status: "answered", message: "Draft ready" }) });
await call("/api/checkin?type=report", { method: "POST", headers: auth, body: JSON.stringify({ name: "Writer", title: "Tuesday draft", body: "# Tuesday draft\nhello" }) });
env.DB.db.prepare("INSERT INTO agents (id, name, grp, system, status, message, updated_at, detail) VALUES ('helper', 'Helper (subagent)', 'x', 'Claude Code', 'answered', 'x', ?, ?)").run(Date.now(), JSON.stringify({ kind: "subagent", parent: "writer" }));
env.DB.db.prepare("INSERT INTO events (agent_id, name, status, message, ts) VALUES ('helper', 'Helper (subagent)', 'answered', 'x', ?)").run(Date.now());
// a missed run: next run was 2 hours ago, last check-in before that
const late = Date.now() - 2 * 3600_000;
env.DB.db.prepare("UPDATE agents SET detail = ?, updated_at = ? WHERE id = 'sched-bot'").run(JSON.stringify({ nextRun: late, schedule: "Daily at 6:00 AM" }), late - 3600_000);
r = await call("/api/summary");
assert.equal(r.status, 401);
// the weekly bot review joins on REVIEW_DAY (Friday by default): pin it away from today, then to today
env.REVIEW_DAY = "No day";
let sum = await (await call("/api/summary", { headers: viewer })).json();
assert.deepEqual(sum.sections.map((x) => x.heading.replace(/Since .*/, "Since")), ["Needs you", "Missed runs", "Since", "New reports"]);
env.REVIEW_DAY = new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "America/New_York" }).format(new Date());
const weekly = await (await call("/api/summary", { headers: viewer })).json();
assert.equal(weekly.sections.at(-1).heading, "Weekly bot review");
const thisWeek = weekly.sections.find((x) => x.heading === "This week");
assert.ok(thisWeek, "Fridays also count the week's Done page");
assert.match(thisWeek.lines[0], /runs? finished.* in the last 7 days/);
assert.match(weekly.sections.at(-1).lines[0], /^- Last 14 days: \d+ active/);
delete env.REVIEW_DAY;
assert.match(sum.sections[0].lines.join("\n"), /\*\*Grader\*\* stopped with an error: ESPN didn't answer/);
assert.match(sum.sections[1].lines[0], /\*\*Sched Bot\*\* missed its .* run/);
assert.match(sum.sections[2].lines.join("\n"), /\*\*Writer\*\*: finished once\. Latest: Draft ready/);
assert.ok(!sum.markdown.includes("Helper"), "subagents stay out of the summary");
assert.equal(sum.reports[0].title, "Tuesday draft");
assert.equal(sum.headline, "1 needs you, 1 missed run");
assert.match(sum.markdown, /^# Morning summary, /);

// the cron sends it once, in the 8 o'clock hour of HQ_TZ
r = await call("/api/push/subscribe", { method: "POST", headers: page, body: JSON.stringify(sub) });
assert.equal(r.status, 200);
const cronEnv = { ...env, HQ_URL: base, HQ_TZ: "America/New_York", SUMMARY_HOUR: "8" };
const at = (iso) => new Date(iso).getTime();
sent.length = 0;
assert.equal(await morningSummary(cronEnv, at("2026-12-15T12:30:00Z")), "not now"); // 7:30 AM EST
assert.equal(await morningSummary(cronEnv, at("2026-12-15T13:30:00Z")), "sent to 1"); // 8:30 AM EST
assert.equal(await morningSummary(cronEnv, at("2026-12-15T13:45:00Z")), "already sent");
assert.equal(await morningSummary(cronEnv, at("2026-07-15T12:30:00Z")), "sent to 1", "8:30 AM EDT in summer");
assert.equal(await morningSummary({ ...cronEnv, SUMMARY_HOUR: "off" }, at("2026-12-16T13:30:00Z")), "off");
assert.equal(sent.length, 2);
const note = await checkPush(sent[0], "Morning summary: 1 thing needs you");
assert.equal(note.url, "/?summary=1");
assert.equal(note.tag, "summary-2026-12-15");
assert.equal(note.body, "Stopped with an error: Grader. Overnight: 3 bots ran, 1 new report.");
// Send now (from the page)
sent.length = 0;
r = await call("/api/summary/send", { method: "POST", headers: { ...page, Origin: "https://evil.example.com" } });
assert.equal(r.status, 403, "another site can't send it");
r = await call("/api/summary/send", { method: "POST", headers: auth });
assert.equal(r.status, 401, "the agent token can't send it");
r = await call("/api/summary/send", { method: "POST", headers: page });
assert.equal((await r.json()).sent, 1);
// the Worker has a scheduled() handler for the cron
let waited = null;
await worker.scheduled({ scheduledTime: at("2026-12-15T09:30:00Z") }, cronEnv, { waitUntil: (p) => (waited = p) });
assert.equal(await waited, "not now"); // 4:30 AM EST
// with nothing wrong, it says so
env.DB.db.prepare("DELETE FROM agents WHERE id IN ('grader', 'sched-bot')").run();
sum = await buildSummary(env);
assert.match(sum.headline, /^All quiet: \d+ bots? healthy$/);

// New reports: one line a bot. One with several gets its newest and how many; the page still lists each (sum.reports)
await call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify({ name: "Solo", status: "idle", message: "Done" }) });
await call("/api/checkin?type=report", { method: "POST", headers: auth, body: JSON.stringify({ name: "Solo", title: "Only one", body: "x" }) });
const hadReports = (await buildSummary(env)).reports.filter((x) => x.name === "Writer").length;
for (const k of [1, 2, 3]) {
  await call("/api/checkin?type=report", { method: "POST", headers: auth, body: JSON.stringify({ name: "Writer", title: `Scan ${k}`, body: "x" }) });
}
sum = await buildSummary(env);
const news = sum.sections.find((x) => x.heading === "New reports").lines;
assert.ok(hadReports >= 1);
assert.deepEqual(news.filter((l) => /^- \*\*(Writer|Solo)\*\*/.test(l)).map((l) => l.replace(/ \([^)]*\)$/, "")),
  [`- **Writer**: ${hadReports + 3} reports. Latest: Scan 3`, "- **Solo**: Only one"]);
assert.equal(new Set(news.map((l) => l.split("**")[1])).size, news.length, "no bot twice");
assert.equal(sum.reports.filter((x) => x.name === "Writer").length, hadReports + 3, "each one is still there for the page");
assert.match(sum.markdown, /\n## New reports\n- \*\*Writer\*\*: \d+ reports\. Latest: Scan 3 \(\w{3} \d{1,2}:\d{2}\s(AM|PM)\)\n/);

globalThis.fetch = realFetch;
console.log("push test passed");
