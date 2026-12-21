// Discord: alerts from the bot (buttons), Chief's briefs and answers, and talking back (/status, /ask, the buttons),
// with real Ed25519 signatures. Run:  node test/discord.mjs
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, sendAlert, quietCatchup, DISCORD_NOTE } from "../src/index.js";
import { plain, defang, verifyDiscord, botReady, talkOn } from "../src/discord.js";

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

// what reaches Discord
const posts = [];
globalThis.fetch = async (u, init) => { posts.push({ u: String(u), headers: init.headers, body: JSON.parse(init.body) }); return new Response("{}", { status: 200 }); };
// the PC, through the relay
const tasks = [];
const relayNs = { idFromName: (n) => n, get: () => ({ fetch: async (r, init) => {
  const req = r instanceof Request ? r : new Request(r, init);
  if (new URL(req.url).pathname === "/task") { tasks.push(await req.json()); return Response.json({ pc: true, ok: true }); }
  return new Response("relayed");
} }) };

const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const other = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const pub = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("hex");
const ME = "123456789012345678";
const CHANNEL = "111111111111111111";
const TOKEN = `${"x".repeat(24)}.${"y".repeat(6)}.${"z".repeat(38)}`;
const env = { DB: new D1(), HQ_TOKEN: "agent-secret", SHELL: "on", SHELL_RELAY: relayNs, HQ_URL: "https://hq.example", HQ_TZ: "America/New_York",
  DISCORD_PUBLIC_KEY: pub, DISCORD_USER_ID: ME, DISCORD_CHANNEL_ID: CHANNEL, DISCORD_BOT_TOKEN: TOKEN };
_resetSchemaForTests();
const base = "https://agent-hq.example.workers.dev";
const waits = [];
const ctx = { waitUntil: (p) => waits.push(p) };
const call = async (path, init = {}, e = env) => { const r = await worker.fetch(new Request(base + path, init), e, ctx); await Promise.all(waits.splice(0)); return r; };
const auth = { Authorization: "Bearer agent-secret", "Content-Type": "application/json" };
const checkin = (b) => call("/api/checkin", { method: "POST", headers: auth, body: JSON.stringify(b) });

async function discord(body, { key = keys.privateKey, ts = Math.floor(Date.now() / 1000), send, e = env } = {}) {
  const raw = JSON.stringify(body);
  const sig = Buffer.from(await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(String(ts) + raw))).toString("hex");
  return call("/api/checkin?type=discord", { method: "POST", body: send ?? raw,
    headers: { "Content-Type": "application/json", "X-Signature-Ed25519": sig, "X-Signature-Timestamp": String(ts) } }, e);
}
const by = (id) => ({ member: { user: { id } } });
const command = (name, options, id = ME) => discord({ type: 2, ...by(id), data: { name, options } });
const press = (custom_id, message) => discord({ type: 3, ...by(ME), data: { custom_id }, message });
const row = (id) => env.DB.db.prepare("SELECT status, message, detail FROM agents WHERE id = ?").get(id);
const labels = (p) => p.body.components[0].components.map((c) => c.label);

// ---------- the endpoint only answers Discord, for this application ----------
assert.equal(botReady(env) && talkOn(env), true);
assert.equal(botReady({ ...env, DISCORD_BOT_TOKEN: "MTU4NDcwODU5ODE5NjYwMDg3NA+abc/def=ghi.jklmnopqrstuvwxyz" }), true, "a token in another format");
assert.equal(botReady({ ...env, DISCORD_BOT_TOKEN: "has a space in it and is long enough" }), false);
assert.deepEqual(await (await discord({ type: 1 })).json(), { type: 1 }, "Discord's check of the endpoint");
assert.equal((await call("/api/checkin?type=discord", { method: "POST", body: JSON.stringify({ type: 1 }) })).status, 401, "unsigned");
assert.equal((await call("/api/checkin?type=discord", { method: "POST", headers: auth, body: JSON.stringify({ type: 1 }) })).status, 401, "the agent token isn't Discord");
assert.equal((await discord({ type: 1 }, { key: other.privateKey })).status, 401, "another application's key");
assert.equal((await discord({ type: 1 }, { ts: Math.floor(Date.now() / 1000) - 600 })).status, 401, "replayed later");
assert.equal((await discord({ type: 1 }, { send: JSON.stringify({ type: 2, ...by(ME), data: { name: "status" } }) })).status, 401, "changed on the way");
assert.equal((await discord({ type: 1 }, { e: { ...env, DISCORD_PUBLIC_KEY: "" } })).status, 404, "off until it's set up");
assert.equal(await verifyDiscord(pub, "00".repeat(64), "1700000000", "{}", 1700000000_000), false);

// ---------- alerts come from the bot, with buttons ----------
await checkin({ name: "Setup", status: "idle" }); // creates the tables
env.DB.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: false, from: 23, to: 7 }));
posts.length = 0;
await checkin({ name: "Inbox sorter", group: "Ops", status: "needs_approval", message: "Wants to send [3 emails](https://evil.example) @everyone" });
let p = posts.at(-1);
assert.equal(p.u, `https://discord.com/api/v10/channels/${CHANNEL}/messages`);
assert.equal(p.headers.Authorization, `Bot ${TOKEN}`);
assert.deepEqual(p.body.allowed_mentions, { parse: [] });
assert.ok(p.body.content.includes("\\[3 emails\\]") && !p.body.content.includes("[3 emails]("), "a bot's text can't hide a link");
assert.ok(p.body.content.includes("\\@everyone"));
assert.deepEqual(labels(p), ["Open", "Mark seen", "Snooze 1 hr"]);
assert.equal(p.body.components[0].components[0].url, "https://hq.example/approve.html?agent=inbox-sorter");
const inboxMsg = { content: p.body.content, components: p.body.components };

await checkin({ name: "GoodPicks scheduler", group: "Betting", status: "needs_approval", message: "2 picks to review",
  ask: { items: [{ t: "NBA: Flemings U12.5 points", a: "pick", k: "0123456789abcdef" }, { t: "NHL: Jenner O1.5 shots", a: "pick", k: "fedcba9876543210" }] } });
p = posts.at(-1);
assert.deepEqual(labels(p), ["Open to approve", "Snooze 1 hr"], "no Mark seen: it would clear the picks; approving stays in the HQ");
assert.ok(p.body.content.includes("NBA\\: Flemings") || p.body.content.includes("NBA: Flemings"));

await checkin({ name: "Thumb bot", group: "Acme", status: "error", message: "Stopped: 429 Too Many Requests" });
p = posts.at(-1);
assert.deepEqual(labels(p), ["Open", "Why did it fail?"]);
assert.equal(p.body.components[0].components[0].url, "https://hq.example/?agent=thumb-bot");
const thumbMsg = { content: p.body.content, components: p.body.components };

// ---------- only you ----------
let r = await (await command("status", undefined, "876543210987654321")).json();
assert.match(r.data.content, /only answers its owner/);
assert.equal(r.data.flags & 64, 64, "only that person sees it");

// /status
r = await (await command("status")).json();
assert.equal(r.type, 4);
assert.equal(r.data.flags & 64, 64);
assert.match(r.data.content, /2 waiting on you · 1 stopped/);
assert.match(r.data.content, /Inbox sorter/);
assert.match(r.data.content, /Thumb bot: Stopped/);

// ---------- the buttons ----------
r = await (await press("seen:inbox-sorter", inboxMsg)).json();
assert.equal(r.type, 7, "the alert itself changes");
assert.deepEqual(r.data.components.map((x) => x.components.map((c) => c.label)), [["Open"]], "only the link is left");
assert.match(r.data.content, /✓ Marked seen$/);
assert.equal(row("inbox-sorter").status, "idle");
assert.match(row("inbox-sorter").message, /^Seen: /);

r = await (await press("seen:goodpicks-scheduler", inboxMsg)).json();
assert.match(r.data.content, /open it in the HQ/);
assert.equal(row("goodpicks-scheduler").status, "needs_approval", "picks aren't cleared from Discord");

r = await (await press("snooze:goodpicks-scheduler", inboxMsg)).json();
assert.equal(r.type, 7);
assert.match(r.data.content, /Snoozed for an hour/);
let d = JSON.parse(row("goodpicks-scheduler").detail);
assert.equal(row("goodpicks-scheduler").status, "idle");
assert.equal(d.snooze.ask.items.length, 2, "the picks come back with it");

r = await (await press("seen:../../x", inboxMsg)).json();
assert.match(r.data.content, /doesn't do anything/);
r = await (await press("pick:goodpicks-scheduler", inboxMsg)).json();
assert.match(r.data.content, /doesn't do anything/, "no approving from Discord");

r = await (await press("why:thumb-bot", thumbMsg)).json();
assert.equal(r.type, 7);
assert.match(r.data.content, /Asked Chief why/);
let ask = env.DB.db.prepare("SELECT q, device, agent_id FROM chief_asks ORDER BY id DESC LIMIT 1").get();
assert.equal(ask.device, "Discord");
assert.equal(ask.agent_id, "thumb-bot");
assert.match(ask.q, /^Why did Thumb bot fail\?/);
assert.deepEqual(tasks.at(-1), { action: "run", name: "AgentHQ - Chief asks", email: "Discord" }, "only Chief's question run starts");
r = await (await press("why:thumb-bot", thumbMsg)).json();
assert.match(r.data.content, /already looking into it/);

// ---------- /ask: Chief answers here, and only answers ----------
r = await (await command("ask", [{ name: "question", type: 3, value: "How did GoodPicks do today?" }])).json();
assert.equal(r.data.flags & 64, 0, "in the channel, so the answer lands under it");
assert.match(r.data.content, /Asked Chief: How did GoodPicks do today\?/);
ask = env.DB.db.prepare("SELECT id, q, device FROM chief_asks ORDER BY id DESC LIMIT 1").get();
assert.equal(ask.q, `${DISCORD_NOTE}How did GoodPicks do today?`, "Chief is told: answer only");
assert.deepEqual(tasks.at(-1), { action: "run", name: "AgentHQ - Chief asks", email: "Discord" });
// the HQ's Chief tab shows the question as typed
const chiefTab = await (await call("/api/chief", { headers: auth })).json();
assert.equal(chiefTab.asks[0].q, "How did GoodPicks do today?");
r = await (await command("ask", [{ name: "question", type: 3, value: "  " }])).json();
assert.match(r.data.content, /Type a question/);

posts.length = 0;
const answer = (id, text) => call("/api/checkin?type=chief", { method: "POST", headers: auth, body: JSON.stringify({ action: "answer", id, text }) });
assert.equal((await answer(ask.id, "It went 3-1. [Details](https://x.example/y) <@99999999999999999>")).status, 200);
p = posts.at(-1);
assert.match(p.body.content, /Chief answered:\*\* How did GoodPicks do today\?/);
assert.ok(!p.body.content.includes("answer only"), "the note to Chief isn't shown back");
assert.ok(p.body.content.includes("Details (<https://x.example/y>)"), "a link shows where it goes");
assert.ok(p.body.content.includes("@someone"));
// a question asked in the HQ is answered in the HQ only
const hqAsk = env.DB.db.prepare("INSERT INTO chief_asks (q, asked, device, status, answer, updated, agent_id) VALUES ('From the HQ', 1, 'iPhone', 'waiting', '', 1, '') RETURNING id").get();
posts.length = 0;
await answer(hqAsk.id, "Answered in the HQ.");
assert.equal(posts.length, 0);

// ---------- Chief's brief ----------
await call("/api/checkin?type=report", { method: "POST", headers: auth,
  body: JSON.stringify({ name: "Chief", title: "Chief, Mon Dec 21 evening", body: "# Chief, Dec 21\n\nAll good. [Board](https://x.example)\nHQ-REPORT: done | brief" }) });
p = posts.at(-1);
assert.match(p.body.content, /Chief, Mon Dec 21 evening/);
assert.ok(p.body.content.includes("All good. Board (<https://x.example>)") && !p.body.content.includes("HQ-REPORT"));
assert.deepEqual(p.body.components[0].components[0], { type: 2, style: 5, label: "Read it in the HQ", url: "https://hq.example/?tab=chief" });
posts.length = 0;
await call("/api/checkin?type=report", { method: "POST", headers: auth, body: JSON.stringify({ name: "Job Hunter", title: "18 new matches", body: "..." }) });
assert.equal(posts.length, 0, "only Chief's reports");

// ---------- quiet hours: held, then one message after ----------
env.DB.db.prepare("DELETE FROM meta WHERE k = 'quiet'").run(); // the default: 11 PM to 7 AM
posts.length = 0;
const rec = { id: "thumb-bot", name: "Thumb bot", grp: "Acme", system: "Bot", status: "error", message: "boom" };
assert.equal(await sendAlert(env, rec, base, Date.UTC(2026, 11, 22, 7, 0)), false, "2 AM: held");
assert.equal(posts.length, 0);
assert.equal(await sendAlert(env, rec, base, Date.UTC(2026, 11, 22, 19, 0)), true, "2 PM: sent");
// after quiet hours: one Discord message about what still needs you (the phone gets the morning summary instead)
env.DB.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet_held', ?)").run(JSON.stringify([{ id: "thumb-bot", name: "Thumb bot", status: "error", t: Date.now() }]));
let t = Date.now();
while (!["9", "10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "20"].includes(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hour12: false }).format(t))) t += 3600_000;
posts.length = 0;
await quietCatchup(env, t);
assert.match(posts.at(-1)?.body.content || "", /While alerts were quiet: 1 thing needs you/);
assert.match(posts.at(-1).body.content, /Stopped with an error: Thumb bot/);

// ---------- without the bot: the webhook, text only ----------
posts.length = 0;
const hookEnv = { DB: env.DB, HQ_URL: "https://hq.example", DISCORD_WEBHOOK: "https://discord.com/api/webhooks/1/abc" };
assert.equal(await sendAlert(hookEnv, { ...rec, status: "needs_approval" }, base, Date.UTC(2026, 11, 22, 19, 0)), true);
p = posts.at(-1);
assert.equal(p.u, "https://discord.com/api/webhooks/1/abc");
assert.equal(p.body.components, undefined, "a webhook can't carry buttons");
assert.ok(p.body.content.endsWith("[Open in the HQ](<https://hq.example/approve.html?agent=thumb-bot>)"));
assert.equal(await sendAlert({ DISCORD_WEBHOOK: "https://evil.example/api/webhooks/1" }, rec, base), false);

// ---------- the text helpers ----------
assert.equal(plain("**x** [a](b) @everyone #h <@1>"), "\\*\\*x\\*\\* \\[a\\](b) \\@everyone \\#h \\<\\@1\\>");
assert.equal(plain("- list\nnext"), "\\- list next");
assert.equal(defang("see [a](https://e.x) and [b](<https://f.y>)"), "see a (<https://e.x>) and b (<https://f.y>)");

console.log("discord test passed");
