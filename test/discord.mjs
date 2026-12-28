// Discord: alerts from the bot (buttons), Chief's briefs and answers, and talking back (/status, /ask, the buttons),
// with real Ed25519 signatures. Run:  node test/discord.mjs
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, sendAlert, quietCatchup, discordCron, pcWatch, pcBackWatch, pcHealthWatch, missedWatch, alertSweep, dropItem, outputWatch, checkLimits, followUp, discordTasks, DISCORD_TASKS_DEFAULT, nextItems, DISCORD_NOTE, restartOffer, ASK_THREAD_MS, REPORT_SUMMARY_MAX } from "../src/index.js";
import { plain, defang, verifyDiscord, botReady, talkOn, roomChannel, posterName, postDiscord, postAs, pieces, RETRY_MS, COMMANDS, answerPost, tables, reportPost, briefPost } from "../src/discord.js";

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

// a fake Discord: messages (from the bot or a webhook) land in posts; the rest of its API in fake
const APP = "222222222222222222";
const GUILD = "333333333333333333";
const posts = [];
const edits = []; // messages changed afterwards (an alert that's been dealt with): {u, id, headers, body}
const fake = { calls: [], channels: [], hooks: {}, commands: null, canChannels: true, canHooks: true, canThreads: true, threads: [], dead: new Set(),
  fail: [], // what Discord answers the next posts with instead of taking them ("down": no answer at all)
  editFail: [], // the same, for the next changes to a message
  n: 400000000000000000n };
const ok = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
globalThis.fetch = async (u, init = {}) => {
  const url = new URL(String(u));
  const path = url.pathname.replace(/^\/api(\/v10)?/, "");
  const method = init.method || "GET";
  const body = init.body ? JSON.parse(init.body) : undefined;
  if (method === "POST" && (/^\/channels\/\d+\/messages$/.test(path) || /^\/webhooks\//.test(path))) {
    const hook = path.split("/")[2];
    if (fake.dead.has(hook)) return ok({ message: "Unknown Webhook" }, 404);
    const refuse = fake.fail.shift();
    if (refuse === "down") throw new TypeError("fetch failed");
    if (refuse) return refuse();
    const id = String(fake.n++);
    posts.push({ u: String(u), headers: init.headers, body, id });
    // the bot always gets its message back; a webhook only when asked to wait for it
    return path.startsWith("/channels/") || url.searchParams.get("wait") === "true" ? ok({ id }) : new Response(null, { status: 204 });
  }
  if (method === "PATCH" && /^\/webhooks\/\d+\/[\w.-]+\/messages\/@original$/.test(path)) { // a card changed after its press
    edits.push({ u: String(u), id: "@original", headers: init.headers, body });
    return ok({ id: "777777777777777777" });
  }
  const edited = /^\/webhooks\/\d+\/[\w.-]+\/messages\/(\d+)$/.exec(path) || /^\/channels\/\d+\/messages\/(\d+)$/.exec(path);
  if (method === "PATCH" && edited) {
    const refuse = fake.editFail.shift();
    if (refuse) return refuse();
    edits.push({ u: String(u), id: edited[1], headers: init.headers, body });
    return ok({ id: edited[1] });
  }
  fake.calls.push(`${method} ${path}`);
  if (path === "/applications/@me") return ok({ id: APP });
  if (method === "GET" && path === `/channels/${CHANNEL}`) return ok({ id: CHANNEL, guild_id: GUILD });
  if (path === `/guilds/${GUILD}/channels`) {
    if (method === "GET") return ok(fake.channels);
    if (!fake.canChannels) return ok({ message: "Missing Permissions" }, 403);
    const c = { id: String(fake.n++), name: body.name, type: 0, topic: body.topic };
    fake.channels.push(c);
    return ok(c, 201);
  }
  const hm = /^\/channels\/(\d+)\/webhooks$/.exec(path);
  if (hm) {
    if (!fake.canHooks) return ok({ message: "Missing Permissions" }, 403);
    if (method === "GET") return ok(fake.hooks[hm[1]] ? [fake.hooks[hm[1]]] : []);
    const h = { id: String(fake.n++), token: `tok${hm[1]}`, application_id: APP, channel_id: hm[1] };
    fake.hooks[hm[1]] = h;
    return ok(h, 200);
  }
  if (method === "PUT" && path === `/applications/${APP}/guilds/${GUILD}/commands`) { fake.commands = body; return ok(body); }
  if (method === "GET" && /^\/webhooks\/\d+\/[\w.-]+\/messages\/@original$/.test(path)) return ok({ id: "777777777777777777" });
  const tm = /^\/channels\/(\d+)\/messages\/(\d+)\/threads$/.exec(path);
  if (method === "POST" && tm) {
    if (!fake.canThreads) return ok({ message: "Missing Permissions" }, 403);
    const t = { id: String(fake.n++), parent: tm[1], from: tm[2], name: body.name };
    fake.threads.push(t);
    return ok(t, 201);
  }
  return ok({ message: "Not found" }, 404);
};
// the PC, through the relay
const tasks = [];
let pcList = null; // the scheduled tasks the PC lists, when a test gives it some
let pcSays = null; // what the PC answers the next request with, once (a refusal, say)
let presence = null; // what the relay says of the PC, {pc, seen}; null: it doesn't say
const relayNs = { idFromName: (n) => n, get: () => ({ fetch: async (r, init) => {
  const req = r instanceof Request ? r : new Request(r, init);
  if (presence && new URL(req.url).pathname === "/status") return Response.json(presence);
  if (new URL(req.url).pathname === "/task") {
    const asked = await req.json();
    tasks.push(asked);
    const says = pcSays;
    pcSays = null;
    return Response.json(says || (asked.action === "list" && pcList ? { ok: true, tasks: pcList } : { pc: true, ok: true }));
  }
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
assert.deepEqual(p.body.allowed_mentions, { parse: [], users: [ME] }, "it can mention you, and only you");
assert.ok(p.body.content.startsWith(`<@${ME}> \u{1F7E0}`), "waiting on you: it pings you");
assert.equal(p.body.flags & 4096, 0, "and buzzes");
assert.ok(p.body.content.includes("\\[3 emails\\]") && !p.body.content.includes("[3 emails]("), "a bot's text can't hide a link");
assert.ok(p.body.content.includes("\\@everyone"));
assert.deepEqual(labels(p), ["Open", "Mark seen", "Snooze 1 hr", "Snooze to morning"]);
assert.equal(p.body.components[0].components[0].url, "https://hq.example/approve.html?agent=inbox-sorter");
const inboxMsg = { content: p.body.content, components: p.body.components };

await checkin({ name: "GoodPicks scheduler", group: "Betting", status: "needs_approval", message: "2 picks to review",
  ask: { items: [{ t: "NBA: Flemings U12.5 points", a: "pick", k: "0123456789abcdef" }, { t: "NHL: Jenner O1.5 shots", a: "pick", k: "fedcba9876543210" }] } });
p = posts.at(-1);
assert.deepEqual(labels(p), ["Open to approve", "Snooze 1 hr", "Snooze to morning"], "no Mark seen: it would clear the picks; approving stays in the HQ");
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
await checkin({ name: "Chief", group: "Office", system: "Claude Code", status: "answered", message: "Brief sent" });
posts.length = 0;
await call("/api/checkin?type=report", { method: "POST", headers: auth,
  body: JSON.stringify({ name: "Chief", title: "Chief, Mon Dec 21 evening", body: "# Chief, Dec 21\n\nAll good. [Board](https://x.example)\nHQ-REPORT: done | brief" }) });
p = posts.at(-1);
assert.match(p.body.content, /Chief, Mon Dec 21 evening/);
assert.ok(p.body.content.includes("All good. Board (<https://x.example>)") && !p.body.content.includes("HQ-REPORT"));
assert.deepEqual(p.body.components[0].components[0], { type: 2, style: 5, label: "Read it in the HQ", url: "https://hq.example/?tab=chief" });
assert.equal(p.body.flags & 4096, 4096, "a brief posts quietly");
assert.deepEqual(p.body.allowed_mentions, { parse: [] });
posts.length = 0;
await checkin({ name: "Price gaps", group: "GoodPicks", status: "idle", message: "3 gaps" });
await call("/api/checkin?type=report", { method: "POST", headers: auth, body: JSON.stringify({ name: "Price gaps", title: "Price gaps, Dec 21", body: "| pick |" }) });
assert.equal(posts.length, 0, "GoodPicks's pick lists stay in the HQ");
await call("/api/checkin?type=report", { method: "POST", headers: auth, body: JSON.stringify({ name: "Nobody", title: "x", body: "..." }) });
assert.equal(posts.length, 0, "a report from no desk goes nowhere");

// ---------- quiet hours: held, then one message after ----------
env.DB.db.prepare("DELETE FROM meta WHERE k = 'quiet'").run(); // the default: 11 PM to 7 AM
posts.length = 0;
const rec = { id: "thumb-bot", name: "Thumb bot", grp: "Acme", system: "Bot", status: "error", message: "boom" };
assert.equal(await sendAlert(env, rec, base, Date.UTC(2026, 11, 22, 7, 0)), false, "2 AM: held");
assert.equal(posts.length, 0);
assert.equal(await sendAlert(env, rec, base, Date.UTC(2026, 11, 22, 19, 0)), true, "2 PM: sent");
// after quiet hours: one Discord message about what still needs you (the phone gets the morning summary instead)
env.DB.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet_held', ?)").run(JSON.stringify([{ id: "thumb-bot", name: "Thumb bot", status: "error", t: Date.now() }]));
// quiet hours that just ended: not quiet now, and the held desk is still fresh (moving the clock ahead instead made
// this fail after 9 PM, when the jump to daytime passed 12 hours and the error had gone idle)
const hourNow = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" }).format(Date.now())) % 24;
env.DB.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: true, from: (hourNow + 1) % 24, to: (hourNow + 3) % 24 }));
let t = Date.now();
posts.length = 0;
await quietCatchup(env, t);
assert.match(posts.at(-1)?.body.content || "", /While alerts were quiet: 1 thing needs you/);
assert.match(posts.at(-1).body.content, /Stopped with an error: Thumb bot/);
// back to the default quiet hours: the window set above moves with the clock, and from noon to 2 PM it covered
// the fixed 2 PM sends below, so they were held and this test failed for those two hours every day
env.DB.db.prepare("DELETE FROM meta WHERE k = 'quiet'").run();

// ---------- without the bot: the webhook, text only ----------
posts.length = 0;
const hookEnv = { DB: env.DB, HQ_URL: "https://hq.example", DISCORD_WEBHOOK: "https://discord.com/api/webhooks/1/abc" };
assert.equal(await sendAlert(hookEnv, { ...rec, status: "needs_approval" }, base, Date.UTC(2026, 11, 22, 19, 0)), true);
p = posts.at(-1);
assert.equal(p.u, "https://discord.com/api/webhooks/1/abc");
assert.equal(p.body.components, undefined, "a webhook can't carry buttons");
assert.ok(p.body.content.endsWith("[Open in the HQ](<https://hq.example/approve.html?agent=thumb-bot>)"));
assert.equal(await sendAlert({ DISCORD_WEBHOOK: "https://evil.example/api/webhooks/1" }, rec, base), false);

// ---------- rooms: a channel and a webhook each, every bot under its own name ----------
fake.channels.push({ id: CHANNEL, name: "general", type: 0 });
await checkin({ name: "Job Hunter", group: "Career", system: "Claude Code", status: "idle", message: "18 new matches" });
await checkin({ name: "GoodPicks model", group: "GoodPicks", status: "idle", message: "Model record updated" });
await checkin({ name: "Chief asks", group: "Office", system: "Claude Code", status: "idle", message: "No questions" });
await checkin({ name: "Money", group: "Money", status: "idle", message: "December: +$42.10 net, 3 bets open" });
env.DB.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: false, from: 23, to: 7 }));
const noon = Date.UTC(2026, 11, 22, 17, 0); // noon in New York: no daily lines yet
assert.match(await discordCron(env, noon), /room channels/);
const chan = (s) => fake.channels.find((c) => c.name === s)?.id;
for (const s of ["career", "goodpicks", "office", "money", "acme", "betting", "ops"]) assert.ok(chan(s), `#${s} made`);
assert.equal(fake.channels.filter((c) => c.name === "general").length, 1, "the existing channel is used, not made again");
assert.match(fake.channels.find((c) => c.name === "career").topic, /the Career room/);
assert.ok(fake.hooks[chan("career")] && fake.hooks[CHANNEL], "a webhook in each, the main channel too");
assert.deepEqual(fake.commands.map((c) => c.name), COMMANDS.map((c) => c.name), "the commands are registered by the HQ itself");
assert.ok(COMMANDS.some((c) => c.name === "report") && COMMANDS.some((c) => c.name === "log") && COMMANDS.some((c) => c.name === "bots"));
assert.ok(COMMANDS.some((c) => c.name === "spend"));
const made = fake.calls.filter((c) => c.startsWith("POST")).length;
fake.calls.length = 0;
await discordCron(env, noon + 15 * 60_000);
assert.equal(fake.calls.length, 0, "nothing to do the next time: no calls at all");
assert.ok(made >= 8);

const hookOf = (s) => fake.hooks[s === "general" ? CHANNEL : chan(s)].id;
posts.length = 0;
await checkin({ name: "Job Hunter", group: "Career", system: "Claude Code", status: "needs_approval", message: "18 new matches" });
p = posts.at(-1);
assert.ok(p.u.includes(`/webhooks/${hookOf("career")}/`) && p.u.endsWith("?with_components=true&wait=true"), "in #career, through its webhook");
assert.equal(p.body.username, "Job Hunter", "under its own name");
assert.deepEqual(labels(p), ["Open", "Mark seen", "Snooze 1 hr", "Snooze to morning"], "the buttons too");
posts.length = 0;
await call("/api/checkin?type=report", { method: "POST", headers: auth, body: JSON.stringify({ name: "Job Hunter", title: "Job Hunter, Dec 21", body: "# x\n\n18 new matches.\nHQ-REPORT: review | 18" }) });
p = posts.at(-1);
assert.ok(p.u.includes(`/webhooks/${hookOf("career")}/`) && p.body.username === "Job Hunter");
assert.match(p.body.content, /Job Hunter, Dec 21\*\*\n18 new matches\.$/);
assert.equal(p.body.components[0].components[0].url, "https://hq.example/?agent=job-hunter");
posts.length = 0;
await call("/api/checkin?type=report", { method: "POST", headers: auth, body: JSON.stringify({ name: "GoodPicks model", title: "Model record, 2026-12-21", body: "60-40" }) });
assert.ok(posts.at(-1).u.includes(`/webhooks/${hookOf("goodpicks")}/`) && posts.at(-1).body.username === "GoodPicks model", "GoodPicks's record goes");
posts.length = 0;
await call("/api/checkin?type=report", { method: "POST", headers: auth, body: JSON.stringify({ name: "Chief asks", title: "Chief asks", body: "answered 1" }) });
assert.equal(posts.length, 0, "Chief's question runs aren't posted");
await call("/api/checkin?type=report", { method: "POST", headers: auth, body: JSON.stringify({ name: "Chief", title: "Chief, Dec 21 evening", body: "Quiet day." }) });
assert.ok(posts.at(-1).u.includes(`/webhooks/${hookOf("office")}/`) && posts.at(-1).body.username === "Chief");

// /ask from #career: Chief's answer comes back to #career, from Chief
r = await (await discord({ type: 2, ...by(ME), channel_id: chan("career"), data: { name: "ask", options: [{ name: "question", type: 3, value: "Which match first?" }] } })).json();
ask = env.DB.db.prepare("SELECT id FROM chief_asks ORDER BY id DESC LIMIT 1").get();
posts.length = 0;
await answer(ask.id, "Fabrikam: it closes first.");
assert.ok(posts.at(-1).u.includes(`/webhooks/${hookOf("career")}/`) && posts.at(-1).body.username === "Chief");
assert.equal(env.DB.db.prepare("SELECT v FROM meta WHERE k = ?").get(`discord_ask:${ask.id}`), undefined, "forgotten once answered");
assert.match(env.DB.db.prepare("SELECT q FROM chief_asks WHERE id = ?").get(ask.id).q, /Asked in the Career room's channel, so it's about that room's bots: Job Hunter/);

// /ask a bot: Chief answers as that bot, and the answer comes under the bot's name
r = await (await discord({ type: 2, ...by(ME), channel_id: chan("career"),
  data: { name: "ask", options: [{ name: "question", type: 3, value: "What did you find today?" }, { name: "bot", type: 3, value: "job-hunter" }] } })).json();
assert.match(r.data.content, /Asked Job Hunter: What did you find today\?/);
ask = env.DB.db.prepare("SELECT id, q, agent_id FROM chief_asks ORDER BY id DESC LIMIT 1").get();
assert.ok(ask.q.startsWith(DISCORD_NOTE), "still answer only");
assert.match(ask.q, /\(Asked to Job Hunter, in the Career room: answer as Job Hunter would, in the first person.*log "Job Hunter".*\) What did you find today\?$/);
assert.equal(ask.agent_id, "", "doesn't block that bot's Why did it fail?");
posts.length = 0;
await answer(ask.id, "I found 18 new matches; 11 are High fit.");
p = posts.at(-1);
assert.ok(p.u.includes(`/webhooks/${hookOf("career")}/`) && p.body.username === "Job Hunter", "under the bot's name");
assert.match(p.body.content, /You asked:\*\* What did you find today\?\nI found 18 new matches/);
assert.match(p.body.content, /-# Chief answered for Job Hunter, from its desk, report, log and files$/);
r = await (await discord({ type: 2, ...by(ME), channel_id: chan("career"),
  data: { name: "ask", options: [{ name: "question", type: 3, value: "Hi?" }, { name: "bot", type: 3, value: "nobody-here" }] } })).json();
assert.match(r.data.content, /No bot by that name/);
// in #goodpicks, no bot named: about that room's bots
await discord({ type: 2, ...by(ME), channel_id: chan("goodpicks"), data: { name: "ask", options: [{ name: "question", type: 3, value: "How's the model doing?" }] } });
assert.match(env.DB.db.prepare("SELECT q FROM chief_asks ORDER BY id DESC LIMIT 1").get().q, /Asked in the GoodPicks room's channel, so it's about that room's bots: .*GoodPicks model/);
// in #general: plain Chief
await discord({ type: 2, ...by(ME), channel_id: CHANNEL, data: { name: "ask", options: [{ name: "question", type: 3, value: "Anything new?" }] } });
assert.equal(env.DB.db.prepare("SELECT q FROM chief_asks ORDER BY id DESC LIMIT 1").get().q, `${DISCORD_NOTE}Anything new?`);
// the names as you type, for /ask too
r = await (await discord({ type: 4, ...by(ME), data: { name: "ask", options: [{ name: "question", type: 3, value: "x" }, { name: "bot", type: 3, value: "goo", focused: true }] } })).json();
assert.ok(r.data.choices.some((c) => c.value === "goodpicks-model")); // "goo": the public copy renames this bot, and it still has to match

// a webhook someone deleted: the bot posts instead, and the cron looks again
fake.dead.add(hookOf("career"));
posts.length = 0;
await checkin({ name: "Job Hunter", group: "Career", system: "Claude Code", status: "error", message: "boom" });
assert.equal(posts.at(-1).u, `https://discord.com/api/v10/channels/${chan("career")}/messages`);
assert.equal(JSON.parse(env.DB.db.prepare("SELECT v FROM meta WHERE k = 'discord_map'").get().v).t, 0);
fake.dead.clear();

// answers in a thread under the question, pinging you (the cron has found the webhooks again)
await discordCron(env, noon + 30 * 60_000);
assert.ok(JSON.parse(env.DB.db.prepare("SELECT v FROM meta WHERE k = 'discord_map'").get().v).hooks[chan("career")]);
r = await (await discord({ type: 2, ...by(ME), channel_id: chan("career"), application_id: APP, token: "aW50ZXJhY3Rpb24tdG9rZW4tZm9yLXRlc3Rz",
  data: { name: "ask", options: [{ name: "question", type: 3, value: "Any closing this week?" }, { name: "bot", type: 3, value: "job-hunter" }] } })).json();
ask = env.DB.db.prepare("SELECT id FROM chief_asks ORDER BY id DESC LIMIT 1").get();
let th = fake.threads.at(-1);
assert.ok(th && th.parent === chan("career") && th.from === "777777777777777777", "a thread on the question's reply");
assert.equal(th.name, "Job Hunter: Any closing this week?");
assert.equal(JSON.parse(env.DB.db.prepare("SELECT v FROM meta WHERE k = ?").get(`discord_ask:${ask.id}`).v).t, th.id);
posts.length = 0;
await answer(ask.id, "Acme closes Friday.");
p = posts.at(-1);
assert.ok(p.u.includes(`/webhooks/${hookOf("career")}/`) && p.u.endsWith(`&thread_id=${th.id}`), `in the thread: ${p.u}`);
assert.ok(p.body.content.startsWith(`<@${ME}> `) && p.body.username === "Job Hunter", "you asked, so it pings you");
// Why did it fail?: the thread is on the alert itself (the earlier questions are done, so there's room for one)
env.DB.db.prepare("UPDATE chief_asks SET status = 'answered' WHERE status IN ('waiting', 'working')").run();
r = await (await discord({ type: 3, ...by(ME), channel_id: chan("career"), data: { custom_id: "why:job-hunter" },
  message: { id: "888888888888888888", content: "x", components: [] } })).json();
assert.equal(r.type, 7, JSON.stringify(r));
th = fake.threads.at(-1);
assert.ok(th.from === "888888888888888888" && th.name === "Why did Job Hunter fail?");
// without Create Public Threads: the answer goes in the channel
fake.canThreads = false;
await discord({ type: 2, ...by(ME), channel_id: chan("career"), application_id: APP, token: "aW50ZXJhY3Rpb24tdG9rZW4tZm9yLXRlc3Rz",
  data: { name: "ask", options: [{ name: "question", type: 3, value: "Again?" }] } });
ask = env.DB.db.prepare("SELECT id FROM chief_asks ORDER BY id DESC LIMIT 1").get();
posts.length = 0;
await answer(ask.id, "Yes.");
assert.ok(posts.at(-1).u.endsWith("?with_components=true&wait=true"), "no thread: in the channel");
fake.canThreads = true;

// the daily line: Money's P&L in #money at half past 8, once
posts.length = 0;
const morning = Date.UTC(2026, 11, 22, 13, 35); // 8:35 AM in New York
await discordCron(env, morning);
p = posts.find((x) => x.u.includes(`/webhooks/${hookOf("money")}/`));
assert.ok(p && p.body.username === "Money" && p.body.content.includes("December: +$42.10 net, 3 bets open"), JSON.stringify(p?.body));
const n1 = posts.length;
await discordCron(env, morning + 15 * 60_000);
assert.equal(posts.filter((x) => x.u.includes(`/webhooks/${hookOf("money")}/`)).length, 1, "once a day");
assert.equal(posts.find((x) => x.u.includes(`/webhooks/${hookOf("money")}/`)).body.flags & 4096, 4096, "quietly");
const digest = posts.filter((x) => x.body.username === "Morning summary");
assert.equal(digest.length, 1, "the morning digest, once");
assert.ok(digest[0].u.includes(`/webhooks/${hookOf("general")}/`), "in the main channel");
// it pings only when something waits on you (which depends on how old these test desks are by then)
if (/All quiet/.test(digest[0].body.content)) {
  assert.match(digest[0].body.content, /^\u2600\uFE0F \*\*Morning summary, /);
  assert.equal(digest[0].body.flags & 4096, 4096, "all quiet: no buzz");
} else {
  assert.match(digest[0].body.content, /^<@\d+> \u2600\uFE0F \*\*Morning summary, /, "something waits on you: it pings");
  assert.deepEqual(digest[0].body.allowed_mentions, { parse: [], users: [ME] });
}
assert.equal(digest[0].body.components[0].components[0].url, "https://hq.example/?summary=1");
assert.ok(n1 >= 1);

// /bots, /report, /log, and the names as you type
r = await (await command("bots")).json();
assert.equal(r.data.flags & 64, 64);
assert.match(r.data.content, /\*\*Career\*\*/);
assert.match(r.data.content, /Job Hunter/);
r = await (await command("report", [{ name: "bot", type: 3, value: "job-hunter" }])).json();
assert.equal(r.data.flags & 64, 64, "only you see a report");
assert.match(r.data.content, /Job Hunter, Dec 21/);
assert.match(r.data.content, /Read it all in the HQ/);
r = await (await command("report", [{ name: "bot", type: 3, value: "Price gaps" }])).json();
assert.match(r.data.content, /Price gaps, Dec 21/, "asked for, only to you: a pick list is fine");
r = await (await command("report", [{ name: "bot", type: 3, value: "nobody" }])).json();
assert.match(r.data.content, /No bot by that name/);
r = await (await command("log", [{ name: "bot", type: 3, value: "job-hunter" }, { name: "lines", type: 4, value: 5 }])).json();
assert.equal(r.data.flags & 64, 64);
assert.match(r.data.content, /Job Hunter\*\*, last \d+ lines|no terminal lines/);
assert.ok(r.data.content.length <= 2000);
r = await (await discord({ type: 4, ...by(ME), data: { name: "report", options: [{ name: "bot", type: 3, value: "job", focused: true }] } })).json();
assert.equal(r.type, 8);
assert.deepEqual(r.data.choices.map((c) => c.value), ["job-hunter"]);
assert.match(r.data.choices[0].name, /Job Hunter \(Career\)/);
r = await (await discord({ type: 4, ...by("876543210987654321"), data: { name: "report", options: [{ name: "bot", type: 3, value: "job", focused: true }] } })).json();
assert.deepEqual(r.data.choices, [], "no names for anyone else");

// no Manage Channels / Manage Webhooks: everything still goes to the main channel, from the bot
env.DB.db.prepare("DELETE FROM meta WHERE k = 'discord_map'").run();
fake.canChannels = false;
fake.canHooks = false;
fake.channels = fake.channels.filter((c) => c.name === "general");
fake.hooks = {};
await discordCron(env, noon);
const m2 = JSON.parse(env.DB.db.prepare("SELECT v FROM meta WHERE k = 'discord_map'").get().v);
assert.ok(m2.noChannels && m2.noHooks);
fake.calls.length = 0;
await discordCron(env, noon + 15 * 60_000);
assert.ok(!fake.calls.some((c) => c.startsWith("POST")), "doesn't keep asking for what Discord refused");
posts.length = 0;
await checkin({ name: "Job Hunter", group: "Career", system: "Claude Code", status: "needs_approval", message: "again" });
assert.equal(posts.at(-1).u, `https://discord.com/api/v10/channels/${CHANNEL}/messages`);

assert.equal(roomChannel("Acme Media"), "acme-media");
assert.equal(roomChannel("Dev sessions"), "dev-sessions");
assert.equal(posterName("Discord helper"), "D\u200biscord helper");
assert.equal(posterName(""), "Agent HQ");

// ---------- the text helpers ----------
assert.equal(plain("**x** [a](b) @everyone #h <@1>"), "\\*\\*x\\*\\* \\[a\\](b) \\@everyone \\#h \\<\\@1\\>");
assert.equal(plain("- list\nnext"), "\\- list next");
assert.equal(defang("see [a](https://e.x) and [b](<https://f.y>)"), "see a (<https://e.x>) and b (<https://f.y>)");

// ---------- a post Discord refuses is tried once more; one that still fails shows in /status ----------
{
  const limited = (after, extra = {}) => () => new Response(JSON.stringify({ message: "You are being rate limited.", global: false, ...extra }),
    { status: 429, headers: after === null ? {} : { "Retry-After": String(after) } });
  const failRow = () => JSON.parse(env.DB.db.prepare("SELECT v FROM meta WHERE k = 'discord_fail'").get()?.v ?? "null");
  const setFail = (v) => env.DB.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('discord_fail', ?)").run(JSON.stringify(v));
  const realError = console.error; // each failure below is logged: keep them out of the test's output
  const logged = [];
  console.error = (...a) => logged.push(a.join(" "));
  env.DB.db.prepare("DELETE FROM meta WHERE k = 'discord_fail'").run();
  posts.length = 0;
  fake.fail.push(limited(0.01));
  assert.equal(await postDiscord(env, { content: "one" }), true, "after the wait Discord asked for");
  fake.fail.push(limited(null, { retry_after: 0.01 }));
  assert.equal(await postDiscord(env, { content: "two" }), true, "the wait can come in the answer instead of the header");
  fake.fail.push(() => new Response("bad gateway", { status: 502, headers: { "Retry-After": "0.01" } }));
  assert.equal(await postDiscord(env, { content: "three" }), true, "a hiccup on Discord's side");
  fake.fail.push("down");
  let began = Date.now();
  assert.equal(await postDiscord(env, { content: "four" }), true, "no answer at all");
  assert.ok(Date.now() - began >= RETRY_MS - 100, "with no wait given, RETRY_MS");
  assert.deepEqual(posts.map((x) => x.body.content), ["one", "two", "three", "four"]);
  assert.equal(failRow(), null, "nothing to count: they all went through");
  assert.equal(logged.length, 0);

  // once more, not forever
  fake.fail.push(limited(0.01), limited(0.01));
  assert.equal(await postDiscord(env, { content: "five" }), false);
  assert.equal(fake.fail.length, 0);
  assert.equal(posts.length, 4);
  assert.equal(failRow().status, 429);
  assert.equal(failRow().n, 1);
  // a wait that's too long to hold a cron or a check-in for: no retry
  fake.fail.push(limited(65), limited(0.01));
  began = Date.now();
  assert.equal(await postDiscord(env, { content: "six" }), false);
  assert.ok(Date.now() - began < 500);
  assert.equal(fake.fail.length, 1, "the second answer was never asked for");
  fake.fail.length = 0;
  // no permission isn't something to try again
  fake.fail.push(() => ok({ message: "Missing Access" }, 403), limited(0.01));
  assert.equal(await postDiscord(env, { content: "seven" }), false);
  assert.equal(fake.fail.length, 1);
  fake.fail.length = 0;
  assert.equal(failRow().status, 403);
  assert.equal(failRow().n, 3);
  assert.equal(logged.length, 3);
  assert.match(logged[0], /^Discord didn't take a post: 429$/);

  // a bot's post has routes (its room's channel, then the main one): one retry for the message, not one for each
  const map = { channels: { career: "555555555555555555" }, hooks: {} };
  fake.fail.push(limited(0.01), limited(0.01));
  assert.deepEqual(await postAs(env, map, { content: "eight" }, { room: "Career", as: "Job Hunter" }), { ok: true, stale: true, id: posts.at(-1).id, channel: CHANNEL });
  assert.equal(posts.at(-1).u, `https://discord.com/api/v10/channels/${CHANNEL}/messages`, "refused twice in its room, so the main channel");
  assert.equal(failRow().n, 3, "it arrived, so it isn't counted");
  fake.fail.push(limited(0.01), limited(0.01), limited(0.01), limited(0.01));
  assert.deepEqual(await postAs(env, map, { content: "nine" }, { room: "Career", as: "Job Hunter" }), { ok: false, stale: true });
  assert.equal(fake.fail.length, 1);
  fake.fail.length = 0;
  assert.equal(failRow().n, 4, "counted once, not once a route");

  // /status says so, for a day
  r = await (await command("status")).json();
  assert.match(r.data.content, /\n-# \u26A0\uFE0F 4 Discord posts didn't go through in the last day \(the latest at \d{1,2}:\d{2} (AM|PM): Discord's rate limit\)\. They're still in the HQ\.\n/);
  setFail({ t: Date.now() - 3600_000, status: 0, n: 1 });
  r = await (await command("status")).json();
  assert.match(r.data.content, /\n-# \u26A0\uFE0F A Discord post didn't go through in the last day \(the latest at \d{1,2}:\d{2} (AM|PM): no answer from Discord\)\. It's still in the HQ\.\n/);
  setFail({ t: Date.now() - 25 * 3600_000, status: 429, n: 9 });
  r = await (await command("status")).json();
  assert.doesNotMatch(r.data.content, /didn't go through/);
  fake.fail.push(() => ok({ message: "Missing Access" }, 403));
  assert.equal(await postDiscord(env, { content: "ten" }), false);
  assert.equal(failRow().n, 1, "a new day's count starts at 1");
  env.DB.db.prepare("DELETE FROM meta WHERE k = 'discord_fail'").run();
  console.error = realError;
}

// ---------- when the PC is off: the HQ's own alerts come to Discord too, and /ask says so ----------
{
  const MIN = 60_000;
  const clock = (ts) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }).format(ts);
  const asks = (q) => discord({ type: 2, ...by(ME), channel_id: CHANNEL, data: { name: "ask", options: [{ name: "question", type: 3, value: q }] } });
  env.DB.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: false, from: 23, to: 7 }));
  env.DB.db.prepare("UPDATE chief_asks SET status = 'answered' WHERE status IN ('waiting', 'working')").run();
  env.DB.db.prepare("DELETE FROM meta WHERE k IN ('pc_alerted', 'pc_up')").run();

  // offline for 3 hours: one message in the main channel, from the bot, that mentions you
  const day = new Date(Date.now() + 10 * 86400_000); // always ahead of today, so no bot has checked in since
  day.setUTCHours(17, 14, 0, 0); // early afternoon in New York, summer or winter
  const left = day.getTime();
  presence = { pc: false, seen: left };
  posts.length = 0;
  assert.equal(await pcWatch(env, left + 2 * 3600_000), "not long");
  assert.equal(posts.length, 0);
  assert.equal(await pcWatch(env, left + 3 * 3600_000 + MIN), "sent to 0");
  p = posts.at(-1);
  assert.equal(p.u, `https://discord.com/api/v10/channels/${CHANNEL}/messages`, "the main channel, from the bot");
  assert.equal(p.body.content, `<@${ME}> \u{1F5A5}\uFE0F **Your PC has been offline for 3 hours**\n`
    + `Not connected since ${clock(left)}, so the bots on it aren't running. It may be asleep, off or without internet.`);
  assert.deepEqual(p.body.allowed_mentions, { parse: [], users: [ME] }, "it buzzes");
  assert.deepEqual(labels(p), ["Open the Inbox"]);
  assert.equal(p.body.components[0].components[0].url, "https://hq.example/?tab=checkup");
  assert.equal(await pcWatch(env, left + 5 * 3600_000), "already told");
  assert.equal(posts.length, 1, "once per time it goes offline");
  // quiet hours hold it, as they hold the phone's
  env.DB.db.prepare("DELETE FROM meta WHERE k = 'pc_alerted'").run();
  env.DB.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: true, from: 0, to: 23 }));
  assert.equal(await pcWatch(env, left + 4 * 3600_000), "quiet");
  assert.equal(posts.length, 1);
  env.DB.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: false, from: 23, to: 7 }));
  // and nothing without Discord
  env.DB.db.prepare("DELETE FROM meta WHERE k = 'pc_alerted'").run();
  assert.equal(await pcWatch({ ...env, DISCORD_BOT_TOKEN: "" }, left + 4 * 3600_000), "sent to 0");
  assert.equal(posts.length, 1);

  // a bot that missed its run while the PC is on
  presence = { pc: true, seen: Date.now() };
  const t0 = Date.now();
  const next = t0 + 60 * MIN;
  await checkin({ name: "Night owl", group: "Office", status: "idle", message: "All settled", next_run: next, schedule: "Hourly" });
  assert.equal(await missedWatch(env, t0), "pc just came back");
  posts.length = 0;
  assert.equal(await missedWatch(env, next + 31 * MIN), "sent to 0");
  assert.equal(posts.length, 1);
  p = posts.at(-1);
  assert.equal(p.body.content, `<@${ME}> \u23F0 **Night owl missed its ${clock(next)} run**\nYour PC is on, so it has probably stopped. Restart it from the HQ.`);
  assert.deepEqual(labels(p), ["Open to restart"]);
  assert.equal(p.body.components[0].components[0].url, "https://hq.example/approve.html?agent=night-owl");
  assert.equal(await missedWatch(env, next + 60 * MIN), "none");
  assert.equal(posts.length, 1, "once per missed run");

  // /ask with the PC off: it says so instead of "within a few minutes", and the question is kept
  env.DB.db.prepare("UPDATE agents SET updated_at = ? WHERE system = 'Python'").run(Date.now() - 6 * 3600_000);
  presence = { pc: false, seen: Date.now() - 2 * 3600_000 };
  r = await (await asks("Anyone there?")).json();
  assert.match(r.data.content, /Asked Chief: Anyone there\?\n-# Your PC has been offline since (\w{3} )?\d{1,2}:\d{2} (AM|PM), so nothing can answer yet\. The answer comes here once it's back on\.$/);
  ask = env.DB.db.prepare("SELECT q, status FROM chief_asks ORDER BY id DESC LIMIT 1").get();
  assert.equal(ask.q, `${DISCORD_NOTE}Anyone there?`);
  assert.equal(ask.status, "waiting", "Chief answers it when the PC is back");
  // so does Why did it fail?
  await checkin({ name: "Scraper", group: "Office", status: "error", message: "Stopped: timed out" });
  p = posts.at(-1);
  assert.deepEqual(labels(p), ["Open", "Why did it fail?"]);
  r = await (await press("why:scraper", { id: "888888888888888888", content: p.body.content, components: p.body.components })).json();
  assert.equal(r.type, 7);
  assert.match(r.data.content, /\u2713 Asked Chief why\. Your PC has been offline since (\w{3} )?\d{1,2}:\d{2} (AM|PM), so nothing can answer yet\. Its answer comes here once it's back on\.$/);
  // the PC is on (a Python bot of its just checked in) and only its helper is disconnected: Chief's own check answers
  env.DB.db.prepare("INSERT INTO agents (id, name, grp, system, status, message, updated_at) VALUES ('py-bot', 'Py bot', 'Office', 'Python', 'idle', '', ?)").run(Date.now());
  r = await (await asks("And now?")).json();
  assert.match(r.data.content, /\n-# The HQ can't reach your PC right now, though its bots are checking in\. The answer comes here at Chief's next check \(every 15 minutes\)\.$/);
  // connected, or the relay doesn't say: the usual line
  presence = { pc: true, seen: Date.now() };
  r = await (await asks("Back?")).json();
  assert.match(r.data.content, /\n-# The answer comes here, usually within a few minutes while your PC is on\.$/);
  presence = null;
  r = await (await asks("Sure?")).json();
  assert.match(r.data.content, /\n-# The answer comes here, usually within a few minutes while your PC is on\.$/);
}

// ---------- an alert you dealt with says so in Discord ----------
const LAB = "666666666666666666";
const HOOK = "777000000000000001";
const labMap = { app: APP, guild: GUILD, channels: { lab: LAB }, hooks: { [LAB]: { id: HOOK, token: "tokLab" } }, t: Date.now(), cmds: 3 };
const setMap = (m) => env.DB.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('discord_map', ?)").run(JSON.stringify(m));
{
  const kept = (id) => JSON.parse(env.DB.db.prepare("SELECT v FROM meta WHERE k = ?").get(`discord_alert:${id}`)?.v ?? "null");
  const lab = (name, status, message, more = {}) => checkin({ name, group: "Lab", status, message, ...more });
  const older = { id: "999999999999999999", content: "an older alert", components: [] }; // not the message the HQ keeps
  const buttons = (x) => x.body.components.map((row) => row.components.map((c) => c.label));
  setMap(labMap);
  env.DB.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: false, from: 23, to: 7 }));
  env.DB.db.prepare("DELETE FROM meta WHERE k LIKE 'discord_alert:%'").run();
  env.DB.db.prepare("UPDATE chief_asks SET status = 'answered' WHERE status IN ('waiting', 'working')").run();
  presence = null;
  posts.length = 0;
  edits.length = 0;

  // the bot moves on by itself: the cron changes its alert
  await lab("Lab A", "needs_approval", "Review 2 drafts");
  p = posts.at(-1);
  assert.ok(p.u.endsWith(`/webhooks/${HOOK}/tokLab?with_components=true&wait=true`), "its room's webhook, asked for the message it makes");
  assert.deepEqual(kept("lab-a"), { m: p.id, c: LAB, h: HOOK, s: "needs_approval", x: p.body.content, b: p.body.components, t: kept("lab-a").t });
  assert.equal(await alertSweep(env), "0 of 1 changed", "still waiting: left alone");
  await lab("Lab A", "working", "On it");
  assert.equal(edits.length, 0, "a check-in doesn't wait for Discord");
  assert.equal(await alertSweep(env), "1 of 1 changed");
  let e = edits.at(-1);
  assert.equal(e.u, `https://discord.com/api/v10/webhooks/${HOOK}/tokLab/messages/${p.id}?with_components=true`, "through the webhook that posted it");
  assert.equal(e.body.content, `${p.body.content}\n-# \u2713 It isn't waiting on you any more`);
  assert.deepEqual(buttons(p), [["Open", "Mark seen", "Snooze 1 hr", "Snooze to morning"]]);
  assert.deepEqual(buttons(e), [["Open"]], "only the link is left");
  assert.deepEqual(e.body.allowed_mentions, { parse: [] }, "a changed message pings nobody");
  assert.equal(kept("lab-a"), null);
  assert.equal(await alertSweep(env), "0 of 0 changed");

  // marked seen somewhere else (the HQ runs the same code): its alert changes at once
  await lab("Lab B", "needs_approval", "Read the report");
  p = posts.at(-1);
  r = await (await press("seen:lab-b", older)).json();
  assert.match(r.data.content, /\u2713 Marked seen$/);
  e = edits.at(-1);
  assert.equal(e.id, p.id);
  assert.match(e.body.content, /\n-# \u2713 It isn't waiting on you any more$/);
  assert.equal(kept("lab-b"), null);
  // pressed on the alert itself: the press changes it, so there's nothing more to change
  await lab("Lab C", "needs_approval", "Read this too");
  p = posts.at(-1);
  let n = edits.length;
  r = await (await press("seen:lab-c", { id: p.id, content: p.body.content, components: p.body.components })).json();
  assert.match(r.data.content, /\u2713 Marked seen$/);
  assert.equal(edits.length, n);
  assert.equal(kept("lab-c"), null);
  // snoozed
  await lab("Lab D", "needs_approval", "Pick a title");
  p = posts.at(-1);
  await press("snooze:lab-d", older);
  e = edits.at(-1);
  assert.equal(e.id, p.id);
  assert.match(e.body.content, /\n-# \u2713 Snoozed: it comes back at \d{1,2}:\d{2} (AM|PM)$/);
  assert.equal(kept("lab-d"), null);
  // its last item done in the HQ (Mark applied, Approve, Decline)
  await lab("Lab E", "needs_approval", "1 to submit", { ask: { items: [{ t: "Acme: Intern", a: "applied", k: "abababababababab" }] } });
  p = posts.at(-1);
  assert.deepEqual(buttons(p), [["Open to approve", "Snooze 1 hr", "Snooze to morning"]]);
  assert.equal(await dropItem(env, "abababababababab", "Marked applied: Acme"), 1);
  e = edits.at(-1);
  assert.equal(e.id, p.id);
  assert.match(e.body.content, /\n-# \u2713 It isn't waiting on you any more$/);
  assert.equal(await alertSweep(env), "0 of 0 changed");

  // an error you asked Chief about, on the alert itself: when the bot is back, both lines are there
  await lab("Lab F", "error", "Stopped: no network");
  p = posts.at(-1);
  r = await (await press("why:lab-f", { id: p.id, content: p.body.content, components: p.body.components })).json();
  assert.match(r.data.content, /\u2713 Asked Chief why\. Its answer comes here\.$/);
  assert.equal(kept("lab-f").x, r.data.content, "the alert's new text is kept");
  await lab("Lab F", "idle", "Back");
  assert.equal(await alertSweep(env), "1 of 1 changed");
  assert.equal(edits.at(-1).body.content, `${r.data.content}\n-# \u2713 It isn't stopped any more`);

  // a new alert for the same desk: the one before steps back
  await lab("Lab G", "needs_approval", "Approve the plan");
  const first = posts.at(-1);
  await lab("Lab G", "error", "Stopped: crashed");
  const second = posts.at(-1);
  assert.equal(edits.at(-1).id, first.id);
  assert.match(edits.at(-1).body.content, /\n-# \u2713 It isn't waiting on you any more$/);
  assert.deepEqual([kept("lab-g").m, kept("lab-g").s], [second.id, "error"], "the new one is the one kept");
  await lab("Lab G", "working", "Restarted");
  env.DB.db.prepare("UPDATE agents SET detail = json_set(detail, '$.alert.t', 0) WHERE id = 'lab-g'").run(); // past the once-a-minute limit
  await lab("Lab G", "error", "Stopped: crashed again");
  assert.notEqual(posts.at(-1).id, second.id);
  assert.equal(edits.at(-1).id, second.id);
  assert.match(edits.at(-1).body.content, /\n-# \u2713 A newer alert follows$/);
  assert.equal(kept("lab-g").m, posts.at(-1).id);
  // the desk leaves the office
  env.DB.db.prepare("DELETE FROM agents WHERE id = 'lab-g'").run();
  assert.equal(await alertSweep(env), "1 of 1 changed");
  assert.match(edits.at(-1).body.content, /\n-# \u2713 That desk isn't in the office any more$/);

  // Discord is busy: the cron asks again. A message that's gone (you deleted it) is forgotten
  await lab("Lab H", "needs_approval", "One thing");
  await lab("Lab H", "idle", "Never mind");
  n = edits.length;
  fake.editFail.push(() => new Response("busy", { status: 503 }));
  assert.equal(await alertSweep(env), "0 of 1 changed");
  assert.ok(kept("lab-h"));
  assert.equal(await alertSweep(env), "1 of 1 changed");
  assert.equal(edits.length, n + 1);
  await lab("Lab I", "needs_approval", "Another");
  await lab("Lab I", "idle", "Never mind");
  fake.editFail.push(() => ok({ message: "Unknown Message" }, 404));
  assert.equal(await alertSweep(env), "0 of 1 changed");
  assert.equal(kept("lab-i"), null);
  // the webhooks are being looked up again: later. Another webhook in that channel now: that message can't be reached
  await lab("Lab J", "needs_approval", "A third");
  await lab("Lab J", "idle", "Never mind");
  setMap({ ...labMap, hooks: {} });
  assert.equal(await alertSweep(env), "0 of 1 changed");
  assert.ok(kept("lab-j"));
  setMap({ ...labMap, hooks: { [LAB]: { id: "777000000000000002", token: "tokNew" } } });
  n = edits.length;
  assert.equal(await alertSweep(env), "0 of 1 changed");
  assert.equal(kept("lab-j"), null);
  assert.equal(edits.length, n);

  // an alert from the bot itself (no channel for its room): changed by the bot
  setMap({ ...labMap, channels: {}, hooks: {} });
  await lab("Lab K", "error", "Stopped");
  p = posts.at(-1);
  assert.equal(p.u, `https://discord.com/api/v10/channels/${CHANNEL}/messages`);
  assert.deepEqual([kept("lab-k").c, kept("lab-k").h], [CHANNEL, ""]);
  await lab("Lab K", "idle", "Fine now");
  assert.equal(await alertSweep(env), "1 of 1 changed");
  e = edits.at(-1);
  assert.equal(e.u, `https://discord.com/api/v10/channels/${CHANNEL}/messages/${p.id}`);
  assert.equal(e.headers.Authorization, `Bot ${TOKEN}`);
  assert.match(e.body.content, /\n-# \u2713 It isn't stopped any more$/);
  // quiet hours hold the alert, so there's no message to keep
  env.DB.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: true, from: 0, to: 0 }));
  setMap(labMap);
}

// ---------- a long report: the rest of it in a thread under its message ----------
{
  const report = (name, title, body) => call("/api/checkin?type=report", { method: "POST", headers: auth, body: JSON.stringify({ name, title, body }) });
  const body = Array.from({ length: 70 }, (_, k) => `${k + 1}. ${"lorem ipsum ".repeat(7).trim()}`).join("\n"); // about 6,000 characters
  env.DB.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: false, from: 23, to: 7 }));
  setMap(labMap);
  await checkin({ name: "Lab L", group: "Lab", status: "idle", message: "Ready" });
  fake.canThreads = true;
  posts.length = 0;
  await report("Lab L", "Lab L, Dec 24", body);
  const first = posts[0];
  assert.ok(first.u.endsWith(`/webhooks/${HOOK}/tokLab?with_components=true&wait=true`));
  assert.match(first.body.content, /\n\u2026$/);
  assert.deepEqual(labels(first), ["Read it in the HQ"]);
  th = fake.threads.at(-1);
  assert.deepEqual([th.parent, th.from, th.name], [LAB, first.id, "Lab L, Dec 24"], "a thread under that message");
  const rest = posts.slice(1);
  assert.ok(rest.length >= 2 && rest.length <= 5, `${rest.length} more`);
  for (const x of rest) {
    assert.ok(x.u.endsWith(`&thread_id=${th.id}`) && x.body.username === "Lab L", "in the thread, under the bot's name");
    assert.ok(x.body.content.length <= 1900);
    assert.equal(x.body.flags & 4096, 4096, "silently");
    assert.equal(x.body.components, undefined);
  }
  const shown = first.body.content.split("\n").slice(1, -1).join("\n"); // without its title line and the "…"
  assert.equal([shown, ...rest.map((x) => x.body.content)].join("\n"), body, "all of it, nothing twice");

  // one that fits: no thread
  let had = fake.threads.length;
  posts.length = 0;
  await report("Lab L", "Lab L, short", "All quiet.");
  assert.equal(posts.length, 1);
  assert.equal(fake.threads.length, had);
  // no Create Public Threads permission: it ends with "…" as before
  fake.canThreads = false;
  posts.length = 0;
  await report("Lab L", "Lab L, again", body);
  assert.equal(posts.length, 1);
  assert.match(posts[0].body.content, /\n\u2026$/);
  fake.canThreads = true;
  // Chief's brief, from the bot in the main channel (no webhook there in this map): the same
  posts.length = 0;
  await report("Chief", "Chief, Dec 24 evening", `# Chief, Dec 24 evening\n\n${body}`);
  assert.equal(posts[0].u, `https://discord.com/api/v10/channels/${CHANNEL}/messages`);
  th = fake.threads.at(-1);
  assert.equal(th.from, posts[0].id);
  assert.ok(posts.length > 1 && posts.slice(1).every((x) => x.u === `https://discord.com/api/v10/channels/${th.id}/messages`), "from the bot, in the thread");

  assert.deepEqual(pieces("a\nb\nc", 3), ["a\nb", "c"], "between lines");
  assert.deepEqual(pieces("x".repeat(10), 4), ["xxxx", "xxxx", "xx"], "one long line: where it must be");
  assert.deepEqual(pieces("\n\n"), []);
}

// ---------- /spend, Snooze to morning, "producing nothing" in Discord, and /status lines that stop at a word ----------
{
  const db = env.DB.db;
  env.DB.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: false, from: 23, to: 7 }));
  setMap(labMap);
  presence = null;

  // /spend: nothing coming in yet, then today's cost by bot, most first; only you see it
  db.prepare("DELETE FROM token_usage").run();
  r = await (await command("spend")).json();
  assert.equal(r.data.flags & 64, 64);
  assert.match(r.data.content, /Token counts aren't coming in yet.*`python scripts\\enable_usage\.py` turns them on\.\n\[Usage in the HQ\]\(<https:\/\/hq\.example\/\?tab=usage>\)$/s);
  await checkin({ name: "Lab M", group: "Lab", status: "idle", message: "Ready" });
  await checkin({ name: "Lab N", group: "Lab", status: "idle", message: "Ready" });
  const day = (ts) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(ts);
  const use = (ts, session, agent, cost) => {
    db.prepare("INSERT OR REPLACE INTO sessions (session_id, agent_id, ts) VALUES (?, ?, ?)").run(session, agent, ts);
    db.prepare("INSERT OR REPLACE INTO token_usage (day, session_id, kind, amount) VALUES (?, ?, 'cost', ?)").run(day(ts), session, cost);
    db.prepare("INSERT OR REPLACE INTO token_usage (day, session_id, kind, amount) VALUES (?, ?, 'input', 1000)").run(day(ts), session);
  };
  use(Date.now(), "s-m", "lab-m", 0.25);
  use(Date.now(), "s-n", "lab-n", 1.5);
  use(Date.now() - 3 * 86400_000, "s-old", "lab-m", 2);
  r = await (await command("spend")).json();
  assert.match(r.data.content, /^\*\*Spend today\*\* · \$1\.75 at API prices\n• Lab N: \$1\.50( \(\d+ runs?\))?\n• Lab M: \$0\.25( \(\d+ runs?\))?\n-# What the tokens would cost at API prices\./);
  r = await (await command("spend", [{ name: "days", type: 4, value: 7 }])).json();
  assert.match(r.data.content, /^\*\*Spend the last 7 days\*\* · \$3\.75 at API prices\n• Lab M: \$2\.25/);
  db.prepare("INSERT OR REPLACE INTO limits (agent_id, daily_usd, updated) VALUES ('lab-n', 1, ?)").run(Date.now());
  r = await (await command("spend")).json();
  assert.match(r.data.content, /• Lab N: \$1\.50( \(\d+ runs?\))? · past its \$1\.00 daily limit\n/);
  r = await (await command("spend", undefined, "876543210987654321")).json();
  assert.match(r.data.content, /only answers its owner/);

  // Snooze to morning: it comes back at half past SUMMARY_HOUR (8:30 AM), with the morning summary
  await checkin({ name: "Lab O", group: "Lab", status: "needs_approval", message: "Pick a thumbnail" });
  p = posts.at(-1);
  assert.deepEqual(labels(p), ["Open", "Mark seen", "Snooze 1 hr", "Snooze to morning"]);
  assert.equal(p.body.components[0].components[3].custom_id, "morning:lab-o");
  r = await (await press("morning:lab-o", { id: p.id, content: p.body.content, components: p.body.components })).json();
  assert.equal(r.type, 7);
  assert.match(r.data.content, /\n-# \u2713 Snoozed to morning: it comes back at 8:30\sAM$/);
  d = JSON.parse(row("lab-o").detail);
  assert.equal(row("lab-o").status, "idle");
  assert.equal(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }).format(d.snooze.until).replace(/\s/g, " "), "8:30 AM");
  assert.ok(d.snooze.until > Date.now() && d.snooze.until < Date.now() + 25 * 3600_000);
  r = await (await press("snooze:lab-o", { id: p.id, content: p.body.content, components: p.body.components })).json();
  assert.match(r.data.content, /It isn't waiting on you any more/, "already snoozed");

  // "running but producing nothing" (the cron's watch) says so in Discord too, once
  await checkin({ name: "Lab P", group: "Lab", status: "answered", message: "Ran", output: { count: 0, what: "picks", days: 1 } });
  db.prepare("UPDATE agents SET detail = json_set(detail, '$.output.since', ?) WHERE id = 'lab-p'").run(Date.now() - 3 * 86400_000);
  posts.length = 0;
  assert.equal(await outputWatch(env), "sent to 0");
  p = posts.at(-1);
  assert.equal(p.u, `https://discord.com/api/v10/channels/${CHANNEL}/messages`, "the main channel, from the bot");
  assert.equal(p.body.content, `<@${ME}> \u{1F4ED} **Lab P has made no picks in 3 days**\nIt keeps running and checking in, so something upstream is probably blocking it.`);
  assert.deepEqual(labels(p), ["Open the Inbox"]);
  assert.equal(await outputWatch(env), "none");
  assert.equal(posts.length, 1);

  // /status: a long message stops at a word, with "…"
  await checkin({ name: "Lab Q", group: "Lab", status: "needs_approval",
    message: "19 new matches; best: Northwind Power - Security Intern (Blue Team), Hooli - GTM AI Engineer Intern, Cyberdyne - Software Engineer Intern" });
  r = await (await command("status")).json();
  assert.match(r.data.content, /\n• Lab Q: 19 new matches; best: Northwind Power - Security Intern \(Blue Team\), Hooli - GTM AI Engineer Intern, Cyberdyne\u2026\n/);
  await checkin({ name: "Lab R", group: "Lab", status: "needs_approval", message: "Short one" });
  r = await (await command("status")).json();
  assert.match(r.data.content, /\n• Lab R: Short one\n/);
}

// ---------- /status says what its lists can't; a passed limit in Discord; follow-up questions ----------
{
  const db = env.DB.db;
  const quiet = (q) => db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify(q));
  quiet({ on: false, from: 23, to: 7 });
  setMap(labMap);
  db.prepare("UPDATE chief_asks SET status = 'answered' WHERE status IN ('waiting', 'working')").run();

  // /status: a bot producing nothing (Lab P, above), one that missed its run, the PC offline
  presence = null;
  r = await (await command("status")).json();
  assert.doesNotMatch(r.data.content, /PC has been offline|can't reach your PC|Missed a run/);
  assert.match(r.data.content, /\n\u{1F4ED} \*\*Running but producing nothing:\*\* Lab P \(no picks in 3 days\)\n/u);
  await checkin({ name: "Lab S", group: "Lab", status: "idle", message: "Until 6 AM" });
  db.prepare("UPDATE agents SET updated_at = ?, detail = json_set(detail, '$.nextRun', ?) WHERE id = 'lab-s'").run(Date.now() - 3 * 3600_000, Date.now() - 2 * 3600_000);
  db.prepare("UPDATE agents SET updated_at = ? WHERE system = 'Python'").run(Date.now() - 6 * 3600_000);
  presence = { pc: false, seen: Date.now() - 2 * 3600_000 };
  r = await (await command("status")).json();
  let lines = r.data.content.split("\n");
  assert.match(lines[0], /^\*\*Agent HQ\*\* · \d+ waiting on you/);
  assert.match(lines[1], /^\u{1F5A5}\uFE0F \*\*Your PC has been offline\*\* since (\w{3} )?\d{1,2}:\d{2}\s(AM|PM), so the bots on it aren't running\.$/u, "right under the counts");
  assert.match(lines[2], /^\u23F0 \*\*Missed a run:\*\* (.*, )?Lab S(, .*)?$/);
  assert.match(lines[3], /^\u{1F4ED} \*\*Running but producing nothing:\*\* /u);
  // the PC is on (a Python bot just checked in) and only its helper is disconnected
  db.prepare("UPDATE agents SET updated_at = ? WHERE id = 'py-bot'").run(Date.now());
  r = await (await command("status")).json();
  assert.match(r.data.content.split("\n")[1], /^\u{1F5A5}\uFE0F \*\*The HQ can't reach your PC\*\* since .*, though its bots are checking in: Run now and PowerShell won't work\.$/u);
  // "Nothing needs you right now." only when that's so
  const waitingRows = db.prepare("SELECT id, status FROM agents WHERE status IN ('needs_approval', 'error')").all();
  db.prepare("UPDATE agents SET status = 'idle' WHERE status IN ('needs_approval', 'error')").run();
  r = await (await command("status")).json();
  assert.match(r.data.content, /0 waiting on you · 0 stopped/);
  assert.doesNotMatch(r.data.content, /Nothing needs you right now/, "the PC can't be reached");
  presence = null;
  db.prepare("DELETE FROM agents WHERE id IN ('lab-s', 'lab-p')").run();
  r = await (await command("status")).json();
  assert.match(r.data.content, /\nNothing needs you right now\.\n/);
  for (const w of waitingRows) db.prepare("UPDATE agents SET status = ? WHERE id = ?").run(w.status, w.id);

  // a bot past its daily limit (Lab N: $1.50 against $1, from the /spend test): in Discord too, once a day
  posts.length = 0;
  db.prepare("DELETE FROM meta WHERE k LIKE 'limit:%'").run();
  assert.deepEqual((await checkLimits(env, ["s-n"], Date.now(), "https://hq.example")).map((x) => x.id), ["lab-n"]);
  p = posts.at(-1);
  assert.equal(p.u, `https://discord.com/api/v10/channels/${CHANNEL}/messages`);
  assert.equal(p.body.content, `<@${ME}> \u{1F4B8} **Lab N passed its daily limit**\n$1.50 today at API prices (limit $1.00). It keeps running: stop it from its session if you want.`);
  assert.deepEqual(labels(p), ["Open"]);
  assert.equal(p.body.components[0].components[0].url, "https://hq.example/?agent=lab-n");
  assert.deepEqual(await checkLimits(env, ["s-n"], Date.now(), "https://hq.example"), []);
  assert.equal(posts.length, 1);
  // in quiet hours it's there to read but doesn't buzz
  db.prepare("DELETE FROM meta WHERE k LIKE 'limit:%'").run();
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" }).format(Date.now()));
  quiet({ on: true, from: hour, to: (hour + 2) % 24 });
  await checkLimits(env, ["s-n"], Date.now(), "https://hq.example");
  p = posts.at(-1);
  assert.match(p.body.content, /^\u{1F4B8} \*\*Lab N passed its daily limit\*\*/u, "no mention");
  assert.deepEqual(p.body.allowed_mentions, { parse: [] });
  assert.equal(p.body.flags & 4096, 4096);
  quiet({ on: false, from: 23, to: 7 });

  // follow-up questions: an answer has a button, the button opens a box, and what's typed goes to Chief with what came before
  const THREAD = "888000000000000001";
  const box = (value) => [{ type: 18, component: { type: 4, custom_id: "text", value } }];
  const submit = (custom_id, components, extra = {}, who = ME) => discord({ type: 5, ...by(who), channel_id: LAB, application_id: APP,
    token: "aW50ZXJhY3Rpb24tdG9rZW4tZm9yLXRlc3Rz", data: { custom_id, components }, ...extra });
  const lastAsk = () => db.prepare("SELECT id, q, status FROM chief_asks ORDER BY id DESC LIMIT 1").get();
  await discord({ type: 2, ...by(ME), channel_id: LAB, data: { name: "ask", options: [{ name: "question", type: 3, value: "How many drafts?" }, { name: "bot", type: 3, value: "lab-m" }] } });
  ask = lastAsk();
  posts.length = 0;
  await answer(ask.id, "Two drafts (one is late.) Both need you.");
  p = posts.at(-1);
  assert.deepEqual(labels(p), ["Open Chief", "Ask a follow-up"]);
  const more = p.body.components[0].components[1].custom_id;
  assert.equal(more, `more:${ask.id}:lab-m`);
  r = await (await press(more, { id: p.id, content: p.body.content, components: p.body.components })).json();
  assert.equal(r.type, 9, "a box to type in");
  assert.equal(r.data.custom_id, more);
  assert.deepEqual(r.data.components.map((c) => [c.type, c.component.type, c.component.style, c.component.required, c.component.max_length]), [[18, 4, 2, true, 1000]]);
  assert.ok(r.data.title.length <= 45 && r.data.components[0].label.length <= 45 && r.data.components[0].component.placeholder.length <= 100);
  // typed in the answer's thread: asked to the same bot, with the question and answer before it; its answer comes in that thread
  r = await (await submit(more, box("Which one is late?"), { channel_id: THREAD, channel: { id: THREAD, type: 11, parent_id: LAB } })).json();
  assert.equal(r.type, 4);
  assert.equal(r.data.flags & 64, 0, "in the channel, like /ask");
  assert.match(r.data.content, /Asked Lab M a follow-up: Which one is late\?\n-# The answer comes here, usually within a few minutes while your PC is on\.$/);
  const second = lastAsk();
  assert.ok(second.id > ask.id && second.q.startsWith(DISCORD_NOTE), "still answer only");
  assert.match(second.q, /\(Asked to Lab M, in the Lab room: answer as Lab M would.*guess\.\) \(A follow-up\. Before this you were asked: "How many drafts\?" and you answered: "Two drafts \(one is late\.\) Both need you\."\.\) Which one is late\?$/);
  assert.equal(tasks.at(-1).name, "AgentHQ - Chief asks", "Chief is started for it");
  posts.length = 0;
  await answer(second.id, "The cover letter.");
  p = posts.at(-1);
  assert.ok(p.u.includes(`/webhooks/${HOOK}/tokLab`) && p.u.endsWith(`&thread_id=${THREAD}`) && p.body.username === "Lab M", `in that thread, under the bot's name: ${p.u}`);
  assert.equal(p.body.components[0].components[1].custom_id, `more:${second.id}:lab-m`, "which can be followed up again");
  // a follow-up to a follow-up carries the last exchange, not the whole chain; asked in the channel, it gets a thread of its own
  const threadsBefore = fake.threads.length;
  r = await (await submit(`more:${second.id}`, [{ type: 1, components: [{ type: 4, custom_id: "text", value: "And for Chief?" }] }])).json();
  assert.match(r.data.content, /Asked Chief a follow-up: And for Chief\?/);
  assert.match(lastAsk().q, /\(Asked in the Lab room's channel, so it's about that room's bots: .*\) \(A follow-up\. Before this you were asked: "Which one is late\?" and you answered: "The cover letter\."\.\) And for Chief\?$/);
  assert.equal(fake.threads.length, threadsBefore + 1);
  // nothing typed, a button that isn't one, somebody else
  r = await (await submit(more, box("   "))).json();
  assert.match(r.data.content, /Type a question first/);
  r = await (await submit("more:abc", box("Hi"))).json();
  assert.match(r.data.content, /Type a question first/);
  r = await (await submit(more, box("Hi"), {}, "876543210987654321")).json();
  assert.match(r.data.content, /only answers its owner/);
  assert.equal(followUp(null), "");
}

// ---------- acting from Discord, within limits: /run and /next ----------
{
  const db = env.DB.db;
  const press2 = (custom_id, { who = ME, e = env } = {}) => discord({ type: 3, ...by(who), channel_id: LAB, application_id: APP,
    token: "aW50ZXJhY3Rpb24tdG9rZW4tZm9yLXRlc3Rz", data: { custom_id }, message: { id: "999999999999999998", content: "", components: [] } }, { e });
  const rowOf = (x) => (x.data.components[0]?.components || []).map((c) => c.label);
  presence = null;
  db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: false, from: 23, to: 7 }));

  // which tasks: a short list, kept in code
  assert.deepEqual(discordTasks(env), DISCORD_TASKS_DEFAULT);
  assert.ok(!DISCORD_TASKS_DEFAULT.some((n) => /GoodPicks|Chief|PowerShell/.test(n)), "nothing that spends odds credits; not Chief, not the helper");
  assert.ok(DISCORD_TASKS_DEFAULT.includes("AgentHQ - Price scanner"), "the scanner only reads public prices: its restart is on the list");
  assert.deepEqual(discordTasks({ DISCORD_TASKS: "off" }), []);
  assert.deepEqual(discordTasks({ DISCORD_TASKS: "AgentHQ - Money, AgentHQ - Chief asks, not a task" }), ["AgentHQ - Money"]);

  // /run: names as you type, then a card only you see that asks first
  r = await (await discord({ type: 4, ...by(ME), data: { name: "run", options: [{ name: "task", type: 3, value: "job", focused: true }] } })).json();
  assert.deepEqual(r.data.choices, [{ name: "Job Hunter", value: "AgentHQ - Job Hunter" }, { name: "Job deadlines", value: "AgentHQ - Job deadlines" }]);
  r = await (await command("run", [{ name: "task", type: 3, value: "AgentHQ - GoodPicks scheduler" }])).json();
  assert.equal(r.data.content, "That one can't be started from Discord. These can: Job Hunter, Job deadlines, Inbox, Money, Boards, Price scanner. The rest stay in the HQ.");
  assert.deepEqual(r.data.components, []);
  tasks.length = 0;
  edits.length = 0;
  r = await (await command("run", [{ name: "task", type: 3, value: "AgentHQ - Job Hunter" }])).json();
  assert.equal(r.data.flags & 64, 64);
  assert.equal(r.data.content, "Run **Job Hunter** on your PC now?");
  assert.deepEqual(rowOf(r), ["Yes, run it", "Cancel"]);
  assert.equal(r.data.components[0].components[0].custom_id, "go:run:AgentHQ - Job Hunter");
  assert.equal(tasks.length, 0, "nothing runs before you say yes");
  // Yes: the PC is asked, as Discord; the card says so at once and is changed when the PC has answered
  r = await (await press2("go:run:AgentHQ - Job Hunter")).json();
  assert.equal(r.type, 7);
  assert.match(r.data.content, /Asking your PC to run Job Hunter/);
  assert.deepEqual(r.data.components, []);
  assert.deepEqual(tasks, [{ action: "run", name: "AgentHQ - Job Hunter", email: "Discord" }]);
  assert.equal(edits.at(-1).id, "@original");
  assert.equal(edits.at(-1).body.content, "\u2713 Started Job Hunter.");
  r = await (await command("run", [{ name: "task", type: 3, value: "AgentHQ - Inbox" }, { name: "action", type: 3, value: "restart" }])).json();
  assert.equal(r.data.content, "Restart **Inbox** on your PC now?");
  assert.equal(r.data.components[0].components[0].custom_id, "go:restart:AgentHQ - Inbox");
  // a made-up press for a task off the list, a press by somebody else, the list turned off, Cancel: the PC is never asked
  tasks.length = 0;
  r = await (await press2("go:run:AgentHQ - GoodPicks scheduler")).json();
  assert.match(r.data.content, /can't be started from Discord/);
  r = await (await press2("go:run:AgentHQ - Job Hunter", { who: "876543210987654321" })).json();
  assert.match(r.data.content, /only answers its owner/);
  r = await (await press2("go:run:AgentHQ - Job Hunter", { e: { ...env, DISCORD_TASKS: "off" } })).json();
  assert.match(r.data.content, /can't be started from Discord/);
  r = await (await press2("cancel")).json();
  assert.equal(r.data.content, "Cancelled. Nothing was done.");
  assert.equal(tasks.length, 0);

  // /next: an application to submit comes first, then a match to draft; picks and plain notes never
  db.prepare("UPDATE agents SET detail = json_remove(detail, '$.list', '$.ask', '$.side')").run();
  r = await (await command("next")).json();
  assert.equal(r.data.content, "Nothing left on your lists.");
  await checkin({ name: "Lab Apps", group: "Lab", status: "idle", message: "1 to submit", list: { title: "To submit",
    items: [{ t: "Acme: Intern", s: "closes Jan 5", a: "applied", k: "1111111111111111", u: "https://jobs.example/acme" }, { t: "A note only" }] } });
  await checkin({ name: "Lab Hunter", group: "Lab", status: "needs_approval", message: "1 match",
    ask: { items: [{ t: "Globex: Security Intern", a: "draft", k: "2222222222222222" }, { t: "Lakers -3", a: "pick", k: "3333333333333333" }] } });
  assert.deepEqual((await nextItems(env)).map((x) => [x.a, x.t]), [["applied", "Acme: Intern"], ["draft", "Globex: Security Intern"]]);
  r = await (await command("next")).json();
  assert.equal(r.data.flags & 64, 64);
  assert.equal(r.data.content, "**Next (1 of 2):** Acme: Intern (closes Jan 5)\n-# Lab Apps \u00b7 submit it, then mark it applied");
  assert.deepEqual(rowOf(r), ["Open", "Read it", "Mark applied", "Skip"]);
  assert.equal(r.data.components[0].components[0].url, "https://jobs.example/acme");
  r = await (await press2("next:1")).json();
  assert.equal(r.data.content, "**Next (2 of 2):** Globex: Security Intern\n-# Lab Hunter \u00b7 have its application drafted");
  assert.deepEqual(rowOf(r), ["Open", "Draft application", "Skip"]);
  assert.equal(r.data.components[0].components[0].url, "https://hq.example/?agent=lab-hunter", "no link of its own: its desk");
  // Mark applied asks first; Yes asks the PC, the item leaves the list, and the card moves to the next one
  tasks.length = 0;
  edits.length = 0;
  r = await (await press2("item:applied:1111111111111111")).json();
  assert.equal(r.data.content, "Mark **Acme: Intern** applied? Do this once you've submitted it.");
  assert.deepEqual(rowOf(r), ["Yes, mark it applied", "Back"]);
  assert.equal(tasks.length, 0);
  r = await (await press2("yes:applied:1111111111111111")).json();
  assert.match(r.data.content, /Asking your PC to mark it applied: Acme: Intern/);
  assert.deepEqual(tasks, [{ action: "applied", key: "1111111111111111", email: "Discord" }]);
  assert.deepEqual((await nextItems(env)).map((x) => x.t), ["Globex: Security Intern"]);
  assert.equal(edits.at(-1).id, "@original");
  assert.equal(edits.at(-1).body.content, "\u2713 Marked applied: Acme: Intern\n**Next (1 of 1):** Globex: Security Intern\n-# Lab Hunter \u00b7 have its application drafted");
  assert.deepEqual(edits.at(-1).body.components[0].components.map((c) => c.label), ["Open", "Draft application"]);
  await press2("yes:draft:2222222222222222");
  assert.deepEqual(tasks.at(-1), { action: "draft", key: "2222222222222222", email: "Discord" });
  assert.equal(edits.at(-1).body.content, "\u2713 Draft started: Globex: Security Intern\nNothing left on your lists.");
  // approving a pick can't be done from here, even with a made-up button
  tasks.length = 0;
  r = await (await press2("yes:pick:3333333333333333")).json();
  assert.match(r.data.content, /doesn't do anything any more/);
  r = await (await press2("yes:applied:3333333333333333")).json();
  assert.match(r.data.content, /no longer on your lists/);
  assert.equal(tasks.length, 0);
  // the PC can't be reached: the card says so, and nothing changed
  await checkin({ name: "Lab Apps", group: "Lab", status: "idle", message: "1 to submit", list: { title: "To submit",
    items: [{ t: "Initech: Intern", a: "applied", k: "4444444444444444" }] } });
  await press2("yes:applied:4444444444444444", { e: { ...env, SHELL: "off" } });
  assert.equal(edits.at(-1).body.content, "\u2717 The link to your PC is off, so Discord can't reach it.\n**Next (1 of 1):** Initech: Intern\n-# Lab Apps \u00b7 submit it, then mark it applied");
  assert.deepEqual((await nextItems(env)).map((x) => x.t), ["Initech: Intern"]);
}

// ---------- a missed run's alert has Restart on it, when its task is on the /run list ----------
{
  const db = env.DB.db;
  const MIN = 60_000;
  const press3 = (custom_id, who = ME) => discord({ type: 3, ...by(who), channel_id: LAB, application_id: APP,
    token: "aW50ZXJhY3Rpb24tdG9rZW4tZm9yLXRlc3Rz", data: { custom_id }, message: { id: "999999999999999997", content: "", components: [] } });
  db.prepare("UPDATE agents SET detail = json_remove(detail, '$.nextRun') WHERE json_valid(detail)").run(); // only this block's bot is due
  db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: false, from: 23, to: 7 }));
  presence = { pc: true, seen: Date.now() };
  const due = Date.now() + 60 * MIN;
  db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('pc_up', ?)").run(String(due - 3 * 3600_000));
  await checkin({ name: "Money", group: "Money", status: "idle", message: "All settled", next_run: due, schedule: "Hourly" });
  pcList = [{ name: "AgentHQ - Money", bot: "Money", bots: ["Money"], state: "Ready", control: true }];
  posts.length = 0;
  assert.equal(await missedWatch(env, due + 31 * MIN), "sent to 0");
  const p = posts.at(-1);
  assert.match(p.body.content, /^<@123456789012345678> \u23F0 \*\*Money missed its \d{1,2}:\d{2}\s(AM|PM) run\*\*\nYour PC is on, so it has probably stopped\. Restart it here or from the HQ\.$/);
  assert.deepEqual(labels(p), ["Open to restart", "Restart"]);
  assert.equal(p.body.components[0].components[1].custom_id, "ask:restart:AgentHQ - Money");
  // the press asks first, on a card only you see; nothing has been asked of the PC yet
  tasks.length = 0;
  let r = await (await press3("ask:restart:AgentHQ - Money")).json();
  assert.equal(r.type, 4, "a new card: the alert stays as it is");
  assert.ok(r.data.flags & 64, "only you see it");
  assert.equal(r.data.content, "Restart **Money** on your PC now?");
  assert.equal(r.data.components[0].components[0].custom_id, "go:restart:AgentHQ - Money");
  assert.deepEqual(tasks, []);
  // a task that isn't on the list: no button, and a made-up press gets nowhere; nor does anyone else's
  r = await (await press3("ask:restart:AgentHQ - GoodPicks scheduler")).json();
  assert.match(r.data.content, /can't be started from Discord/);
  assert.equal(r.data.components.length, 0);
  r = await (await press3("ask:restart:AgentHQ - Money", "876543210987654321")).json();
  assert.match(r.data.content, /only answers its owner/);
  // a bot whose task isn't on the /run list: the alert has no Restart, only the way into the HQ
  const due3 = Date.now() + 3 * 3600_000;
  await checkin({ name: "Edge scanner", group: "Trading", status: "idle", message: "Scan done", next_run: due3, schedule: "Hourly" });
  pcList.push({ name: "AgentHQ - Edge scanner", bot: "Edge scanner", bots: ["Edge scanner"], state: "Ready", control: true });
  posts.length = 0;
  assert.equal(await missedWatch(env, due3 + 31 * MIN), "sent to 0");
  assert.deepEqual(labels(posts.at(-1)), ["Open to restart"]);
  assert.match(posts.at(-1).body.content, /\*\*Edge scanner missed its .* run\*\*\nYour PC is on, so it has probably stopped\. Restart it from the HQ\.$/);
  // its task still running on the PC: no alert in Discord either
  const due2 = Date.now() + 5 * 3600_000;
  await checkin({ name: "Money", group: "Money", status: "idle", message: "All settled", next_run: due2, schedule: "Hourly" });
  pcList[0].state = "Running";
  posts.length = 0;
  assert.equal(await missedWatch(env, due2 + 31 * MIN), "running");
  assert.equal(posts.length, 0);
  pcList = null;
}

// ---------- under Chief's brief: your next item, with /next's buttons; /run on a task that's already running ----------
{
  const db = env.DB.db;
  const press4 = (custom_id) => discord({ type: 3, ...by(ME), channel_id: LAB, application_id: APP,
    token: "aW50ZXJhY3Rpb24tdG9rZW4tZm9yLXRlc3Rz", data: { custom_id }, message: { id: "999999999999999996", content: "", components: [] } });
  const report = (name, title, body) => call("/api/checkin?type=report", { method: "POST", headers: auth, body: JSON.stringify({ name, title, body }) });
  assert.deepEqual((await nextItems(env)).map((x) => x.t), ["Initech: Intern"]); // left on the lists by the /next block above
  // Chief in a room with its own channel and webhook, as on the real server
  await checkin({ name: "Chief", group: "Lab", system: "Claude Code", status: "answered", message: "Brief sent" });
  setMap({ ...labMap, t: Date.now() });
  posts.length = 0;
  edits.length = 0;
  await report("Chief", "Chief, Dec 24 evening", "# Chief, Dec 24 evening\n\nAll quiet.");
  assert.equal(posts.length, 2, "the brief, then the card");
  const first = posts[1];
  assert.ok(posts[0].u.includes(`/webhooks/${HOOK}/tokLab`) && posts[0].body.username === "Chief", "the brief, in Chief's room as Chief");
  assert.equal(first.u.split("?")[0], posts[0].u.split("?")[0], "the card in the same channel");
  assert.equal(first.body.username, "Chief");
  assert.equal(first.body.content, "**Next (1 of 1):** Initech: Intern\n-# Lab Apps \u00b7 submit it, then mark it applied");
  assert.deepEqual(labels(first), ["Open", "Read it", "Mark applied"]);
  assert.equal(first.body.components[0].components[1].custom_id, "read:4444444444444444");
  assert.equal(first.body.components[0].components[2].custom_id, "item:applied:4444444444444444");
  assert.equal(first.body.flags & 4096, 4096, "quietly, like the brief");
  assert.equal(edits.length, 0);
  // its button asks first, as /next's does, and nothing has been asked of the PC
  tasks.length = 0;
  let r = await (await press4("item:applied:4444444444444444")).json();
  assert.equal(r.type, 7);
  assert.equal(r.data.flags & 64, 0, "the card changes in place and isn't asked to become one only you see");
  assert.match(r.data.content, /^Mark \*\*Initech: Intern\*\* applied\?/);
  assert.deepEqual(tasks, []);
  // the next brief brings a new card, and the one before gives way to it
  await report("Chief", "Chief, Dec 25 morning", "# Chief, Dec 25 morning\n\nStill quiet.");
  assert.equal(posts.length, 4);
  assert.equal(posts[3].body.content, first.body.content);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].id, first.id);
  assert.ok(edits[0].u.includes(`/webhooks/${HOOK}/tokLab/messages/${first.id}`), "changed through the webhook that posted it");
  assert.equal(edits[0].body.content, "-# A newer card is under the latest brief.");
  assert.deepEqual(edits[0].body.components, []);
  // another desk's report brings no card; nor does a brief when nothing is left on your lists
  await report("Job Hunter", "Job Hunter, Dec 25", "# x\n\n3 new matches.");
  assert.ok(!posts.slice(4).some((p) => /\*\*Next \(/.test(p.body.content)));
  db.prepare("UPDATE agents SET detail = json_remove(detail, '$.list', '$.ask', '$.side') WHERE json_valid(detail)").run();
  assert.deepEqual(await nextItems(env), []);
  posts.length = 0;
  edits.length = 0;
  await report("Chief", "Chief, Dec 25 evening", "# Chief, Dec 25 evening\n\nQuiet.");
  assert.equal(posts.length, 1, "the brief alone");
  assert.equal(edits.length, 0, "and the last card stays as it is");

  // /run on a task that's already running (Boards never stops): Restart is offered, not a dead end
  tasks.length = 0;
  pcSays = { ok: false, error: "Boards is already running." };
  r = await (await press4("go:run:AgentHQ - Boards")).json();
  assert.match(r.data.content, /Asking your PC to run Boards/);
  assert.equal(edits.at(-1).body.content, "\u2717 Boards is already running. Restart it instead?");
  assert.deepEqual(edits.at(-1).body.components[0].components.map((c) => c.custom_id), ["go:restart:AgentHQ - Boards", "cancel"]);
  assert.deepEqual(edits.at(-1).body.components[0].components.map((c) => c.label), ["Yes, restart it", "Cancel"]);
  // any other refusal reads as it did, and a Restart that's refused doesn't offer itself again
  pcSays = { ok: false, error: "Boards is turned off in Task Scheduler." };
  await press4("go:run:AgentHQ - Boards");
  assert.equal(edits.at(-1).body.content, "\u2717 Boards is turned off in Task Scheduler.");
  assert.deepEqual(edits.at(-1).body.components, []);
  pcSays = { ok: false, error: "Boards is already running." };
  await press4("go:restart:AgentHQ - Boards");
  assert.equal(edits.at(-1).body.content, "\u2717 Boards is already running.");
  assert.deepEqual(edits.at(-1).body.components, []);
  assert.deepEqual(tasks.map((x) => x.action), ["run", "run", "restart"]);
}

// ---------- Read it: the cover letter drafted for an application, from the PC, on a card only you see ----------
{
  const press5 = (custom_id, who = ME) => discord({ type: 3, ...by(who), channel_id: LAB, application_id: APP,
    token: "aW50ZXJhY3Rpb24tdG9rZW4tZm9yLXRlc3Rz", data: { custom_id }, message: { id: "999999999999999995", content: "", components: [] } });
  const K = "5555555555555555";
  await checkin({ name: "Lab Apps", group: "Lab", status: "idle", message: "1 to submit", list: { title: "To submit",
    items: [{ t: "Hooli: Intern", a: "applied", k: K, u: "https://jobs.example/hooli" }] } });
  let r = await (await command("next")).json();
  assert.deepEqual(r.data.components[0].components.map((c) => c.label), ["Open", "Read it", "Mark applied"]);
  assert.equal(r.data.components[0].components[1].custom_id, `read:${K}`);
  // the press answers at once on a new card only you see, and the PC is asked to read: nothing else
  tasks.length = 0;
  edits.length = 0;
  posts.length = 0;
  pcSays = { ok: true, title: "Hooli: Intern", note: "Read cover_letters/cover_hooli.tex",
    text: "Dear Hooli Team,\n\n- **Agents:** [a link](https://evil.example) @everyone\n\nKind regards,\n\nPat" };
  r = await (await press5(`read:${K}`)).json();
  assert.equal(r.type, 4, "a new card: the one it was pressed on stays");
  assert.equal(r.data.flags & 64, 64, "only you see it");
  assert.match(r.data.content, /Getting the cover letter from your PC/);
  assert.deepEqual(tasks, [{ action: "letter", key: K, email: "Discord" }]);
  assert.equal(edits.at(-1).id, "@original");
  assert.equal(edits.at(-1).body.content,
    "**Cover letter: Hooli: Intern**\n\nDear Hooli Team,\n\n- **Agents:** a link (<https://evil.example>) @everyone\n\nKind regards,\n\nPat",
    "its bold and bullets as written; a link shows where it goes");
  assert.deepEqual(edits.at(-1).body.allowed_mentions, { parse: [] }, "a letter can't ping anyone");
  assert.equal(posts.length, 0, "one message was enough");
  // a longer letter goes on in the next message, also only for you, with nothing lost between them
  const para = "A sentence of a paragraph that goes on for a while. ".repeat(12).trim();
  const long = Array(5).fill(para).join("\n\n"); // about 3,100 characters: two messages
  pcSays = { ok: true, title: "Hooli: Intern", text: long };
  edits.length = 0;
  await press5(`read:${K}`);
  assert.ok(edits.at(-1).body.content.length <= 1900);
  assert.equal(posts.length, 1);
  assert.ok(posts[0].u.endsWith(`/webhooks/${APP}/aW50ZXJhY3Rpb24tdG9rZW4tZm9yLXRlc3Rz`), "after the same press");
  assert.equal(posts[0].body.flags & 64, 64);
  assert.equal(`${edits.at(-1).body.content}\n\n${posts[0].body.content}`, `**Cover letter: Hooli: Intern**\n\n${long}`);
  // far too long: three messages of it, and where the rest is
  pcSays = { ok: true, title: "Hooli: Intern", text: Array(14).fill(para).join("\n\n") };
  posts.length = 0;
  await press5(`read:${K}`);
  assert.equal(posts.length, 3);
  assert.equal(posts.at(-1).body.content, "-# It's longer than this. The rest is in the HQ, under Read it.");
  // the PC says why not, in its words; an older helper and an empty answer are said plainly
  pcSays = { ok: false, error: "Can't find cover_letters/cover_hooli.tex. Has it been drafted yet?" };
  await press5(`read:${K}`);
  assert.match(edits.at(-1).body.content, /^\u2717 Can't find cover.+hooli\.tex\. Has it been drafted yet\?$/);
  pcSays = { ok: false, error: "Unknown request." };
  await press5(`read:${K}`);
  assert.match(edits.at(-1).body.content, /^\u2717 The helper on your PC is older than the HQ/);
  pcSays = { ok: true, title: "Hooli: Intern", text: "  " };
  await press5(`read:${K}`);
  assert.equal(edits.at(-1).body.content, "\u2717 Your PC didn't answer.");
  // somebody else's press, or a key that isn't one: the PC is never asked
  tasks.length = 0;
  r = await (await press5(`read:${K}`, "876543210987654321")).json();
  assert.match(r.data.content, /only answers its owner/);
  r = await (await press5("read:../../etc/passwd")).json();
  assert.match(r.data.content, /doesn't do anything any more/);
  assert.deepEqual(tasks, []);

  // ---- Ask for a change, under the letter you've just read ----
  pcSays = { ok: true, title: "Hooli: Intern", text: "Dear Hooli Team," };
  edits.length = 0;
  await press5(`read:${K}`);
  assert.deepEqual(edits.at(-1).body.components[0].components.map((c) => [c.label, c.custom_id]), [["Ask for a change", `fix:${K}`]]);
  pcSays = { ok: false, error: "Can't find it." };
  await press5(`read:${K}`);
  assert.deepEqual(edits.at(-1).body.components, [], "no letter, nothing to change");
  // the press opens a box to type in; the PC hasn't been asked anything
  tasks.length = 0;
  r = await (await press5(`fix:${K}`)).json();
  assert.equal(r.type, 9);
  assert.equal(r.data.custom_id, `fix:${K}`);
  assert.equal(r.data.title, "Ask for a change");
  assert.deepEqual(tasks, []);
  // what's typed goes to the PC as one clean line; the answer comes on a card only you see
  const submit5 = (custom_id, value, who = ME) => discord({ type: 5, ...by(who), channel_id: LAB, application_id: APP,
    token: "aW50ZXJhY3Rpb24tdG9rZW4tZm9yLXRlc3Rz", data: { custom_id, components: [{ type: 18, component: { type: 4, custom_id: "text", value } }] } });
  const started = "The Career agent is changing the Hooli cover letter. It reports on its desk in the Career room in a few minutes. Then Read it again before you submit.";
  pcSays = { ok: true, note: started };
  edits.length = 0;
  r = await (await submit5(`fix:${K}`, "  Say where I study,\nnot where I live.\u0007 ")).json();
  assert.equal(r.type, 4);
  assert.equal(r.data.flags & 64, 64, "only you see it");
  assert.match(r.data.content, /Asking the Career agent on your PC/);
  assert.deepEqual(tasks, [{ action: "revise", key: K, note: "Say where I study, not where I live.", email: "Discord" }]);
  assert.equal(edits.at(-1).id, "@original");
  assert.equal(edits.at(-1).body.content, `\u2713 ${started}\n-# You asked: Say where I study, not where I live.`);
  // nothing typed, a no from the PC, somebody else, a key that isn't one: the PC is asked only when there's something to ask
  tasks.length = 0;
  r = await (await submit5(`fix:${K}`, " \n ")).json();
  assert.equal(r.data.content, "Say what to change first.");
  assert.deepEqual(tasks, []);
  pcSays = { ok: false, error: "The Career agent is still on another task. Try again when it reports." };
  await submit5(`fix:${K}`, "Shorter opening.");
  assert.equal(edits.at(-1).body.content, "\u2717 The Career agent is still on another task. Try again when it reports.");
  tasks.length = 0;
  r = await (await submit5(`fix:${K}`, "Shorter opening.", "876543210987654321")).json();
  assert.match(r.data.content, /only answers its owner/);
  await submit5("fix:not-a-key", "Shorter opening.");
  r = await (await press5("fix:not-a-key")).json();
  assert.match(r.data.content, /doesn't do anything any more/);
  assert.deepEqual(tasks, []);
  pcSays = { ok: true, note: "ok" };
  await submit5(`fix:${K}`, "word ".repeat(200));
  assert.equal(tasks.at(-1).note.length, 500, "a change, not an essay");
}

// ---------- one thing, one ping: Chief's brief doesn't ping you for what another desk already has ----------
{
  const db = env.DB.db;
  db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: false, from: 23, to: 7 }));
  const fresh = (id) => db.prepare("UPDATE agents SET detail = json_remove(detail, '$.alert') WHERE id = ?").run(id); // past the once-a-minute limit
  await checkin({ name: "Job Hunter", group: "Lab", system: "Claude Code", status: "answered", message: "No new matches" });
  fresh("job-hunter");
  posts.length = 0;
  await checkin({ name: "Job Hunter", group: "Lab", system: "Claude Code", status: "needs_approval", message: "19 new matches" });
  assert.equal(posts.length, 1);
  assert.match(posts[0].body.content, /\*\*Job Hunter\*\* is waiting on you\n19 new matches/);
  // Chief's brief finishes a minute later with the same thing: its desk says the brief is ready, and nothing is posted
  fresh("chief");
  await checkin({ name: "Chief", group: "Lab", system: "Claude Code", status: "needs_approval", message: "1 thing needs you: 19 new Job Hunter matches to look over" });
  assert.equal(posts.length, 1, "no second ping for the same matches");
  assert.equal(db.prepare("SELECT status FROM agents WHERE id = 'chief'").get().status, "answered");
  // the brief itself still goes to Discord, all of it
  await call("/api/checkin?type=report", { method: "POST", headers: auth,
    body: JSON.stringify({ name: "Chief", title: "Chief, Dec 24 evening", body: "**Needs you**\n- 19 new Job Hunter matches to look over.\n\nHQ-REPORT: review | 1 thing needs you: 19 new Job Hunter matches to look over" }) });
  assert.ok(posts.some((p) => /19 new Job Hunter matches to look over\./.test(p.body.content)), "the brief is posted as before");
  // a brief with something of its own pings you as it always has
  posts.length = 0;
  await checkin({ name: "Chief", group: "Lab", system: "Claude Code", status: "needs_approval", message: "2 things need you: 19 new Job Hunter matches; 7 drafted applications to submit" });
  assert.equal(posts.length, 1);
  assert.match(posts[0].body.content, /\*\*Chief\*\* is waiting on you\n2 things need you: /);
}

// ---------- "Your PC is back", and why it was off: there to read, without a ping ----------
{
  const db = env.DB.db;
  const MIN = 60_000;
  db.prepare("DELETE FROM meta WHERE k IN ('pc_gone', 'pc_outages')").run();
  db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: false, from: 23, to: 7 }));
  const off = Date.parse("2026-12-25T02:35:00Z"); // 9:35 PM in New York, Dec 24
  const back = off + 69 * MIN;
  const now = back + 5 * MIN;
  presence = { pc: false, seen: off };
  posts.length = 0;
  assert.equal(await pcBackWatch(env, off + 15 * MIN), "offline");
  assert.equal(posts.length, 0, "going offline is pcWatch's to say, after 3 hours");
  presence = { pc: true, seen: now };
  tasks.length = 0;
  pcSays = { ok: true, events: [{ t: off + 56_000, kind: "off", by: "start_menu", user: "sam" }, { t: off + 30 * MIN, kind: "restart", by: "update", user: "sam" }],
    started: back - 20_000, linked: back };
  assert.equal(await pcBackWatch(env, now), "told");
  assert.deepEqual(tasks, [{ action: "why", since: off - 10 * MIN, email: "HQ" }]);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.content, "\u{1F5A5}\uFE0F **Your PC is back**\nOff from 9:35 PM to 10:44 PM (1 hour 9 minutes). "
    + "It was shut down from the Start menu, signed in as sam. It went off or restarted 1 more time before it stayed up.");
  assert.equal(posts[0].body.flags & 4096, 4096, "quietly");
  assert.ok(!posts[0].body.content.includes("<@") && !posts[0].body.allowed_mentions?.users?.length, "nobody is pinged");
  assert.deepEqual(labels(posts[0]), ["Open the Inbox"]);
  // an outage that ran overnight names the day it began
  const off2 = Date.parse("2026-12-24T02:29:00Z"); // Wed 9:29 PM
  presence = { pc: false, seen: off2 };
  await pcBackWatch(env, off2 + 15 * MIN);
  presence = { pc: true, seen: now };
  pcSays = { ok: true, events: [{ t: off2 + 45_000, kind: "off", by: "start_menu", user: "sam" }], linked: Date.parse("2026-12-24T21:41:00Z") };
  posts.length = 0;
  assert.equal(await pcBackWatch(env, Date.parse("2026-12-24T21:45:00Z")), "told");
  assert.match(posts[0].body.content, /\nOff from Wed 9:29 PM to 4:41 PM \(19 hours 12 minutes\)\. It was shut down from the Start menu, signed in as sam\.$/);
  presence = { pc: true, seen: Date.now() };
}

// ---------- PC health: a new finding is said once, quietly, and without a name a device or disk gave itself ----------
{
  const db = env.DB.db;
  db.prepare("DELETE FROM meta WHERE k IN ('pc_gone', 'pc_outages', 'pc_health', 'pc_health_seen')").run();
  db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: false, from: 23, to: 7 }));
  const now = Date.parse("2026-12-25T13:00:00Z"); // Fri 8:00 AM in New York
  const crash = Date.parse("2026-12-24T07:19:00Z"); // Thu 2:19 AM
  const ALL = ["dev", "disk", "vol", "ev", "reboot"];
  const found = (extra = {}) => ({ ok: true, health: { days: 7, parts: ALL, devices: [{ name: "Microsoft Basic Display Adapter", code: 10, n: 1 }, { name: "UCM-UCSI ACPI Device", code: 31, n: 2 }],
    disks: [], low: [], crashes: { n: 2, last: crash }, reboot: false, ...extra } });
  presence = { pc: true, seen: now };
  tasks.length = 0;
  posts.length = 0;
  pcSays = found();
  assert.equal(await pcHealthWatch(env, now), "told 2");
  assert.deepEqual(tasks, [{ action: "health", email: "HQ" }]);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.content, "\u{1FA7A} **PC health: 2 new things to look at**\n3 devices have a problem with their driver or setup. "
    + "It went down without warning 2 times in the last 7 days: a crash, a power cut or the power button held down. Windows noted the last one when it next started, on Thu at 2:19 AM.");
  assert.equal(posts[0].body.flags & 4096, 4096, "quietly");
  assert.ok(!posts[0].body.content.includes("<@") && !posts[0].body.allowed_mentions?.users?.length, "nobody is pinged");
  assert.deepEqual(labels(posts[0]), ["Open the Inbox"]);
  assert.ok(!/Display Adapter|UCM/.test(JSON.stringify(posts[0].body)), "the names stay on your own Inbox line");
  // the same findings tomorrow: nothing is said again
  pcSays = found();
  assert.equal(await pcHealthWatch(env, now + 24 * 3600_000), "nothing new");
  assert.equal(posts.length, 1);
  // a disk that reports a problem pings you; its name still doesn't leave the HQ page
  posts.length = 0;
  pcSays = found({ disks: [{ name: "Example NVMe 1TB", health: "Warning" }] });
  assert.equal(await pcHealthWatch(env, now + 48 * 3600_000), "told 1");
  assert.equal(posts[0].body.content, `<@${env.DISCORD_USER_ID}> \u{1FA7A} **PC health: 1 new thing to look at**\nA disk reports a problem: back up what's on it.`);
  assert.deepEqual(posts[0].body.allowed_mentions?.users, [env.DISCORD_USER_ID]);
  assert.equal(posts[0].body.flags & 4096, 0, "this one buzzes");
  assert.ok(!JSON.stringify(posts[0].body).includes("Example NVMe"));
  // in quiet hours even that waits in the Inbox without a buzz
  db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: true, from: 0, to: 23 }));
  posts.length = 0;
  pcSays = found({ disks: [{ name: "Example NVMe 1TB", health: "Unhealthy" }] });
  assert.equal(await pcHealthWatch(env, now + 72 * 3600_000), "told 1");
  assert.ok(!posts[0].body.content.includes("<@") && (posts[0].body.flags & 4096) === 4096);
  db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: false, from: 23, to: 7 }));
  db.prepare("DELETE FROM meta WHERE k IN ('pc_health', 'pc_health_seen')").run();
  presence = { pc: true, seen: Date.now() };
}

// ---------- a PC you turned off yourself (Dec 25 2026): one line that doesn't buzz, and /status and /ask say so ----------
{
  const db = env.DB.db;
  const MIN = 60_000;
  const H = 60 * MIN;
  setMap(labMap);
  db.prepare("DELETE FROM meta WHERE k = 'pc_alerted'").run();
  db.prepare("UPDATE chief_asks SET status = 'answered' WHERE status IN ('waiting', 'working')").run();
  db.prepare("UPDATE agents SET status = 'idle' WHERE status IN ('needs_approval', 'error')").run();
  db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: true, from: 23, to: 7 }));
  const off = Date.parse("2026-12-25T06:04:00Z"); // 1:04 AM in New York
  db.prepare("UPDATE agents SET updated_at = ? WHERE system = 'Python'").run(off - 10 * MIN);
  // its helper said "bye" as Windows closed, nine seconds after the last key press
  presence = { pc: false, seen: off - 20_000, bye: { at: off, why: "off", idle: 9 } };
  posts.length = 0;
  assert.equal(await pcWatch(env, off + 11 * MIN), "you turned it off", "at the next check, in the middle of quiet hours");
  assert.equal(posts.length, 1);
  assert.match(posts[0].body.content, /^\u{1F5A5}\uFE0F \*\*You turned your PC off\*\*\nOff since 1:04 AM \(shut down or restarted\)\. Its (\d+ scheduled bots? (is|are)|bots are) paused until you sign in again\. No alert follows this: those are for a crash, sleep or a lost connection\.$/u);
  assert.equal(posts[0].u, `https://discord.com/api/v10/channels/${CHANNEL}/messages`, "the main channel, as the offline alert would be");
  assert.equal(posts[0].body.flags & 4096, 4096, "it doesn't buzz");
  assert.ok(!posts[0].body.content.includes("<@") && !posts[0].body.allowed_mentions?.users?.length, "nobody is pinged");
  assert.deepEqual(labels(posts[0]), ["Open the Inbox"]);
  for (const later of [3 * H + MIN, 6 * H + MIN, 14 * H]) assert.equal(await pcWatch(env, off + later), "you turned it off");
  assert.equal(posts.length, 1, "said once: no ping at 3 hours, none when quiet hours end at 7 AM, none in the afternoon");
  // signing out reads as that
  db.prepare("DELETE FROM meta WHERE k = 'pc_alerted'").run();
  presence = { pc: false, seen: off - 20_000, bye: { at: off, why: "logoff", idle: 2 } };
  posts.length = 0;
  await pcWatch(env, off + 11 * MIN);
  assert.match(posts[0].body.content, /\*\*You signed out of your PC\*\*\nOff since 1:04 AM \(signed out\)\. /);
  // the same PC with nobody at the keyboard (an update at 3 AM), or one that said nothing: the alert, with its ping
  for (const bye of [{ at: off, why: "off", idle: 5 * 3600 }, null]) {
    db.prepare("DELETE FROM meta WHERE k = 'pc_alerted'").run();
    presence = { pc: false, seen: off - 20_000, ...(bye ? { bye } : {}) };
    posts.length = 0;
    assert.equal(await pcWatch(env, off + 11 * MIN), "not long");
    assert.equal(await pcWatch(env, off + 6 * H + MIN), "sent to 0", "after quiet hours, as always");
    assert.match(posts.at(-1).body.content, new RegExp(`^<@${ME}> .*\\*\\*Your PC has been offline for 6 hours\\*\\*`, "u"));
  }
  db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: false, from: 23, to: 7 }));

  // /status and /ask, asked now of a PC you turned off two hours ago: a bot whose run came due since is paused
  const off2 = Date.now() - 2 * H;
  db.prepare("UPDATE agents SET updated_at = ? WHERE system = 'Python'").run(off2 - 10 * MIN);
  await checkin({ name: "Sleeper", group: "Lab", status: "idle", message: "Until later" });
  db.prepare("UPDATE agents SET updated_at = ?, detail = json_set(detail, '$.nextRun', ?) WHERE id = 'sleeper'").run(off2 - 30 * MIN, off2 + 30 * MIN);
  presence = { pc: false, seen: off2 - 20_000, bye: { at: off2, why: "off", idle: 9 } };
  r = await (await command("status")).json();
  let lines = r.data.content.split("\n");
  assert.match(lines[1], /^\u{1F5A5}\uFE0F \*\*Your PC is off\*\* since (\w{3} )?\d{1,2}:\d{2}\s(AM|PM): you turned it off\. \d+ bots? paused until you sign in again\.$/u);
  assert.doesNotMatch(r.data.content, /Missed a run|has been offline/);
  r = await (await discord({ type: 2, ...by(ME), channel_id: CHANNEL, data: { name: "ask", options: [{ name: "question", type: 3, value: "Anything waiting?" }] } })).json();
  assert.match(r.data.content, /Asked Chief: Anything waiting\?\n-# Your PC has been off since (\w{3} )?\d{1,2}:\d{2}\s(AM|PM) \(you turned it off\), so nothing can answer yet\. The answer comes here once it's back on\.$/);
  // without the goodbye it's the lines it always was
  presence = { pc: false, seen: off2 - 20_000 };
  r = await (await command("status")).json();
  lines = r.data.content.split("\n");
  assert.match(lines[1], /\*\*Your PC has been offline\*\* since /);
  assert.match(lines[2], /^\u23F0 \*\*Missed a run:\*\* (.*, )?Sleeper(, .*)?$/);
  db.prepare("DELETE FROM agents WHERE id = 'sleeper'").run();
  db.prepare("DELETE FROM meta WHERE k = 'pc_alerted'").run();
  db.prepare("UPDATE chief_asks SET status = 'answered' WHERE status IN ('waiting', 'working')").run();
  presence = null;
}

// ---------- a quick /ask after an answer goes to Chief with that question and answer (Dec 25 2026) ----------
{
  const db = env.DB.db;
  const MIN = 60_000;
  setMap(labMap);
  presence = null;
  db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: false, from: 23, to: 7 }));
  db.prepare("UPDATE chief_asks SET status = 'answered' WHERE status IN ('waiting', 'working')").run();
  db.prepare("DELETE FROM meta WHERE k = 'discord_answered'").run();
  const lastAsk = () => db.prepare("SELECT id, q, status FROM chief_asks ORDER BY id DESC LIMIT 1").get();
  const kept = (id) => JSON.parse(db.prepare("SELECT v FROM meta WHERE k = ?").get(`discord_ask:${id}`)?.v ?? "null");
  const slash = (q, where = {}, bot) => discord({ type: 2, ...by(ME), channel_id: LAB, application_id: APP, token: "aW50ZXJhY3Rpb24tdG9rZW4tZm9yLXRlc3Rz", ...where,
    data: { name: "ask", options: [{ name: "question", type: 3, value: q }, ...(bot ? [{ name: "bot", type: 3, value: bot }] : [])] } });
  const answered = (id, text, more = {}) => call("/api/checkin?type=chief", { method: "POST", headers: auth, body: JSON.stringify({ action: "answer", id, text, ...more }) });
  const usual = /\n-# The answer comes here, usually within a few minutes while your PC is on\.$/;

  // the first question stands alone
  r = await (await slash("Restart Applications")).json();
  assert.match(r.data.content, /^\u{1F4AC} Asked Chief: Restart Applications\n-# The answer comes here/u);
  const first = lastAsk();
  assert.doesNotMatch(first.q, /A follow-up/);
  const T1 = fake.threads.at(-1).id; // its answer's thread, under the question
  assert.equal(kept(first.id).t, T1);
  await answered(first.id, "It's healthy, so I didn't. To restart it anyway, use its card in the HQ.");
  // "OK, do it then.", typed as a new /ask in the same channel a few minutes later: Chief gets what it follows
  r = await (await slash("OK, do it then.")).json();
  assert.match(r.data.content, /^\u{1F4AC} Asked Chief: OK, do it then\.\n-# Sent with your last question and Chief's answer, so it knows what this follows\. The answer comes here, usually within a few minutes while your PC is on\.$/u);
  const second = lastAsk();
  assert.ok(second.q.startsWith(DISCORD_NOTE), "still answer only");
  assert.match(second.q, /\(Asked in the Lab room's channel, [^)]*\) \(A follow-up\. It was sent 1 minute after your last answer in the same place, so the HQ attached that exchange: it most likely continues it, and if it plainly stands on its own, answer it on its own\. Before this you were asked: "Restart Applications" and you answered: "It's healthy, so I didn't\. To restart it anyway, use its card in the HQ\."\.\) OK, do it then\.$/);
  assert.equal(kept(second.id).q, "OK, do it then.", "Discord and the HQ show it as you typed it");
  assert.equal(tasks.at(-1).name, "AgentHQ - Chief asks", "Chief is started for it");
  // typed in that answer's thread instead: no new thread, and the answer comes back into the thread
  await answered(second.id, "Tap Restart on its card.");
  const threadsBefore = fake.threads.length;
  r = await (await slash("Which card?", { channel_id: fake.threads.at(-1).id, channel: { id: fake.threads.at(-1).id, type: 11, parent_id: LAB } })).json();
  const T2 = fake.threads.at(-1).id; // the thread under "OK, do it then.", where its answer went
  assert.match(r.data.content, /Sent with your last question and Chief's answer/);
  const third = lastAsk();
  assert.match(third.q, /\(Asked in the Lab room's channel, [^)]*\) \(A follow-up\. It was sent 1 minute after .* Before this you were asked: "OK, do it then\." and you answered: "Tap Restart on its card\."\.\) Which card\?$/, "the last exchange, not the whole chain; the room is the thread's channel");
  assert.equal(fake.threads.length, threadsBefore, "no thread inside a thread");
  assert.deepEqual([kept(third.id).c, kept(third.id).t], [LAB, T2]);
  posts.length = 0;
  await answered(third.id, "The Applications card, in the Career room.");
  assert.ok(posts.at(-1).u.includes(`/webhooks/${HOOK}/tokLab`) && posts.at(-1).u.endsWith(`&thread_id=${T2}`), `in that thread: ${posts.at(-1).u}`);
  // an older thread in the same channel isn't where that answer went: a question there stands alone
  r = await (await slash("Unrelated, in an old thread", { channel_id: T1, channel: { id: T1, type: 11, parent_id: LAB } })).json();
  assert.match(r.data.content, usual);
  assert.doesNotMatch(lastAsk().q, /A follow-up/);
  await answered(lastAsk().id, "Noted.");
  // another channel: alone
  r = await (await slash("Something else", { channel_id: CHANNEL })).json();
  assert.match(r.data.content, usual);
  assert.doesNotMatch(r.data.content, /Sent with/);
  assert.equal(lastAsk().q, `${DISCORD_NOTE}Something else`);
  await answered(lastAsk().id, "Done.");
  // half an hour after the answer, in the same channel: alone again
  const mark = JSON.parse(db.prepare("SELECT v FROM meta WHERE k = 'discord_answered'").get().v);
  assert.deepEqual([mark.id, mark.c], [lastAsk().id, CHANNEL]);
  db.prepare("UPDATE meta SET v = ? WHERE k = 'discord_answered'").run(JSON.stringify({ ...mark, at: Date.now() - ASK_THREAD_MS - 1000 }));
  await slash("Much later", { channel_id: CHANNEL });
  assert.equal(lastAsk().q, `${DISCORD_NOTE}Much later`);
  await answered(lastAsk().id, "Yes.");
  // 19 minutes after (your own "OK, do it then." came that long after its answer): it still goes along
  const mark2 = JSON.parse(db.prepare("SELECT v FROM meta WHERE k = 'discord_answered'").get().v);
  db.prepare("UPDATE meta SET v = ? WHERE k = 'discord_answered'").run(JSON.stringify({ ...mark2, at: Date.now() - 19 * MIN }));
  await slash("And then?", { channel_id: CHANNEL });
  assert.match(lastAsk().q, /\(A follow-up\. It was sent 19 minutes after your last answer in the same place, .* Before this you were asked: "Much later" and you answered: "Yes\."\.\) And then\?$/);
  // a question still waiting for its answer isn't something to follow
  await slash("Straight after", { channel_id: CHANNEL });
  assert.match(lastAsk().q, /Before this you were asked: "Much later"/, "the last one answered, since \"And then?\" hasn't been");
  db.prepare("UPDATE chief_asks SET status = 'answered' WHERE status IN ('waiting', 'working')").run();
  // an answer to a question asked in the HQ leaves no mark for Discord
  db.prepare("DELETE FROM meta WHERE k = 'discord_answered'").run();
  db.prepare("INSERT INTO chief_asks (q, asked, device, status, answer, updated, agent_id) VALUES ('From the HQ', ?, 'Phone', 'working', '', ?, '')").run(Date.now(), Date.now());
  await answered(lastAsk().id, "Answered in the HQ.");
  assert.equal(db.prepare("SELECT v FROM meta WHERE k = 'discord_answered'").get(), undefined);
  // the note says who attached it, and the button's own follow-up keeps its wording
  assert.equal(followUp({ q: `${DISCORD_NOTE}Old question`, answer: "Old answer" }), '(A follow-up. Before this you were asked: "Old question" and you answered: "Old answer".) ');
  assert.match(followUp({ q: "Q", answer: "A" }, 90_000), /^\(A follow-up\. It was sent 2 minutes after your last answer in the same place, so the HQ attached that exchange: .*Before this you were asked: "Q" and you answered: "A"\.\) $/);
  // and a follow-up to an attached one is cut back to the question itself, as any follow-up is
  assert.equal(followUp({ q: `${DISCORD_NOTE}${followUp({ q: "First", answer: "One." }, 60_000)}Second`, answer: "Two." }),
    '(A follow-up. Before this you were asked: "Second" and you answered: "Two.".) ');
}

// ---------- a Restart button under Chief's answer, when Chief says a restart is the fix (Dec 25 2026) ----------
{
  const db = env.DB.db;
  setMap(labMap);
  presence = null;
  db.prepare("UPDATE chief_asks SET status = 'answered' WHERE status IN ('waiting', 'working')").run();
  db.prepare("DELETE FROM meta WHERE k = 'discord_answered'").run();
  const lastAsk = () => db.prepare("SELECT id, q, status FROM chief_asks ORDER BY id DESC LIMIT 1").get();
  const slash = (q) => discord({ type: 2, ...by(ME), channel_id: LAB, application_id: APP, token: "aW50ZXJhY3Rpb24tdG9rZW4tZm9yLXRlc3Rz",
    data: { name: "ask", options: [{ name: "question", type: 3, value: q }] } });
  const answered = async (id, text, restart) => (await call("/api/checkin?type=chief", { method: "POST", headers: auth,
    body: JSON.stringify({ action: "answer", id, text, ...(restart === undefined ? {} : { restart }) }) })).json();
  const ids = (x) => x.body.components[0].components.map((c) => c.custom_id ?? c.url);
  const press5 = (custom_id, who = ME) => discord({ type: 3, ...by(who), channel_id: LAB, application_id: APP, token: "aW50ZXJhY3Rpb24tdG9rZW4tZm9yLXRlc3Rz",
    data: { custom_id }, message: { id: "999999999999999996", content: "", components: [] } });

  // what Chief may offer: a task on Discord's list, by its roster name; anything else is no button
  assert.deepEqual(restartOffer(env, { task: "AgentHQ - Money", bot: "Money" }), { button: { type: 2, style: 2, label: "Restart Money", custom_id: "ask:restart:AgentHQ - Money" } });
  assert.equal(restartOffer(env, { task: "AgentHQ - Job deadlines", bot: "Applications" }).button.label, "Restart Job deadlines (runs Applications)");
  assert.equal(restartOffer(env, { task: "AgentHQ - Inbox", bot: "<@everyone> [x](http://evil)" }).button.label, "Restart Inbox", "a name that isn't plain is left off");
  for (const bad of [undefined, null, "AgentHQ - Money", {}, { task: "AgentHQ - GoodPicks scheduler" }, { task: "AgentHQ - Chief asks" }, { task: "AgentHQ - PowerShell helper" },
    { task: "Money" }, { task: "AgentHQ - Money; shutdown /s" }, { task: ["AgentHQ - Money"] }]) {
    assert.equal(restartOffer(env, bad), null, JSON.stringify(bad));
  }
  assert.equal(restartOffer({ ...env, DISCORD_TASKS: "off" }, { task: "AgentHQ - Money" }), null, "DISCORD_TASKS off: nothing can be started from Discord");
  assert.equal(restartOffer({ ...env, DISCORD_TASKS: "AgentHQ - Inbox" }, { task: "AgentHQ - Money" }), null);

  // Chief answers a Discord question and says a restart is the fix: the answer carries the button
  await slash("Inbox looks stuck. Restart it?");
  let a = lastAsk();
  posts.length = 0;
  tasks.length = 0;
  assert.deepEqual(await answered(a.id, "Inbox hasn't checked in for 3 hours. A restart should fix it.", { task: "AgentHQ - Inbox", bot: "Inbox" }), { ok: true, restart: "button" });
  let post = posts.at(-1);
  assert.deepEqual(labels(post), ["Open Chief", "Ask a follow-up", "Restart Inbox"]);
  assert.deepEqual(ids(post).slice(1), [`more:${a.id}`, "ask:restart:AgentHQ - Inbox"]);
  assert.match(post.body.content, /A restart should fix it\.\n-# Restart asks you first, then your PC does it\. Chief only suggested it\.$/);
  assert.deepEqual(tasks, [], "Chief's answer restarts nothing by itself");
  // the press asks first, on a card only you see; Yes has the PC do it; Chief isn't in it
  r = await (await press5("ask:restart:AgentHQ - Inbox")).json();
  assert.deepEqual([r.type, r.data.flags & 64, r.data.content], [4, 64, "Restart **Inbox** on your PC now?"]);
  assert.deepEqual(r.data.components[0].components.map((c) => c.custom_id), ["go:restart:AgentHQ - Inbox", "cancel"]);
  assert.deepEqual(tasks, []);
  edits.length = 0;
  pcSays = { ok: true, pc: true, note: "Restarted." };
  r = await (await press5("go:restart:AgentHQ - Inbox")).json();
  assert.deepEqual(tasks, [{ action: "restart", name: "AgentHQ - Inbox", email: "Discord" }]);
  assert.match(edits.at(-1).body.content, /^\u2713 Restarted Inbox\.$/);
  r = await (await press5("ask:restart:AgentHQ - Inbox", "876543210987654321")).json();
  assert.match(r.data.content, /only answers its owner/);
  // a bot whose task has another name: the button says both
  await slash("Restart Applications");
  a = lastAsk();
  posts.length = 0;
  await answered(a.id, "It's healthy, but here you go.", { task: "AgentHQ - Job deadlines", bot: "Applications" });
  assert.deepEqual(labels(posts.at(-1)), ["Open Chief", "Ask a follow-up", "Restart Job deadlines (runs Applications)"]);
  // a task Discord may not start (the GoodPicks scheduler), or something that isn't a task: the answer as it always was
  for (const [restart, says] of [[{ task: "AgentHQ - GoodPicks scheduler", bot: "GoodPicks scheduler" }, "not on Discord's list"], [{ task: "rm -rf" }, "not on Discord's list"], ["Inbox", "not on Discord's list"]]) {
    await slash("And this one?");
    a = lastAsk();
    posts.length = 0;
    assert.deepEqual(await answered(a.id, "Restart it from its card in the HQ.", restart), { ok: true, restart: says });
    assert.deepEqual(labels(posts.at(-1)), ["Open Chief", "Ask a follow-up"]);
    assert.doesNotMatch(posts.at(-1).body.content, /Restart asks you first/);
  }
  // no restart suggested: no button, and the reply to chief.py says nothing of one
  await slash("How many drafts?");
  a = lastAsk();
  posts.length = 0;
  assert.deepEqual(await answered(a.id, "Seven."), { ok: true });
  assert.deepEqual(labels(posts.at(-1)), ["Open Chief", "Ask a follow-up"]);
  // a question from the HQ: Chief may restart there itself, so no button anywhere, and chief.py is told why
  db.prepare("INSERT INTO chief_asks (q, asked, device, status, answer, updated, agent_id) VALUES ('Restart Inbox', ?, 'Phone', 'working', '', ?, '')").run(Date.now(), Date.now());
  posts.length = 0;
  assert.deepEqual(await answered(lastAsk().id, "Restarted it.", { task: "AgentHQ - Inbox", bot: "Inbox" }), { ok: true, restart: "asked from the HQ" });
  assert.equal(posts.length, 0);
  // the post itself: at most three more buttons, and the small line under the answer is plain text
  const ap = answerPost("Q", "A", "https://hq.example/?tab=chief", "", "more:1", [1, 2, 3, 4].map((n) => ({ type: 2, style: 2, label: `B${n}`, custom_id: `b${n}` })), "A *note* <@1>");
  assert.equal(ap.components[0].components.length, 5, "Discord allows five in a row");
  assert.match(ap.content, /\n-# A \\\*note\\\* \\<\\@1\\>$/);
  db.prepare("UPDATE chief_asks SET status = 'answered' WHERE status IN ('waiting', 'working')").run();
  db.prepare("DELETE FROM meta WHERE k = 'discord_answered'").run();
}

// ---------- a table in a report reads as lines in Discord, which draws no tables (Dec 25 2026) ----------
{
  const table = ["Found 5 new positions.", "",
    "| # | Fit | Title | Company | Location | Deadline | URL |",
    "|---|-----|-------|---------|----------|----------|-----|",
    "| 1 | High | AI Software Development Intern (Summer 2027) | Initech | Mason, OH (hybrid) | not stated | [Link](https://jobs.example/531443) |",
    "| 2 | High | Software Engineer Intern | Globex |  | Jan 4 | [Link](https://jobs.example/2) |",
    "", "All five are saved."].join("\n");
  const read = tables(defang(table)).split("\n");
  assert.deepEqual(read, ["Found 5 new positions.", "",
    "- **1.** Fit: High \u00b7 Title: AI Software Development Intern (Summer 2027) \u00b7 Company: Initech \u00b7 Location: Mason, OH (hybrid) \u00b7 Deadline: not stated \u00b7 URL: Link (<https://jobs.example/531443>)",
    "- **2.** Fit: High \u00b7 Title: Software Engineer Intern \u00b7 Company: Globex \u00b7 Deadline: Jan 4 \u00b7 URL: Link (<https://jobs.example/2>)",
    "", "All five are saved."], "each row one line, an empty cell left out, the text around it untouched");
  // a first column with a name of its own leads the line; alignment colons, no outer pipes, a row that's short or long
  assert.equal(tables("Bot | Runs | Last\n:--- | ---: | :---:\nMoney | 12 | Fri\n**Inbox** | 3\nBoards | 1 | Thu | extra"),
    "- **Money** \u00b7 Runs: 12 \u00b7 Last: Fri\n- **Inbox** \u00b7 Runs: 3\n- **Boards** \u00b7 Runs: 1 \u00b7 Last: Thu \u00b7 extra");
  assert.equal(tables("| Pick | Price |\n|---|---|\n| Over 4.5 \\| alt | -110 |"), "- **Over 4.5 | alt** \u00b7 Price: -110", "an escaped pipe is part of the cell");
  assert.equal(tables("| A | B |\n|---|---|"), "A \u00b7 B", "a header with no rows");
  assert.equal(tables("| A | B |\n|---|---|\n|  |  |\n| x |  |"), "- **x**", "empty rows and cells say nothing");
  // what isn't a table stays as it is: pipes with no rule under them, a rule with no pipes, and anything in a code block
  for (const same of ["| pick |", "a | b\nc | d", "Results\n---\nNone", "```\n| A | B |\n|---|---|\n| 1 | 2 |\n```", "", "plain text"]) assert.equal(tables(same), same, same);
  assert.equal(tables("```\n| A |\n|---|\n| 1 |\n```\n\n| A | B |\n|---|---|\n| 1 | 2 |"), "```\n| A |\n|---|\n| 1 |\n```\n\n- **1** \u00b7 B: 2", "after the block, tables are read again");
  assert.equal(tables(null), "");
  // a report, a brief and Chief's answer all go out that way, and the part that goes to the thread splits between rows
  for (const post of [reportPost("Job Hunter, Dec 25", table, "https://hq.example/"), briefPost("Chief, Dec 25", table, "https://hq.example/"),
    answerPost("Which matches?", table, "https://hq.example/")]) {
    assert.ok(post.content.includes("\n- **1.** Fit: High \u00b7 Title: AI Software Development Intern") && !post.content.includes("|---"), post.content);
  }
  const long = `| # | Title | Company |\n|---|---|---|\n${Array.from({ length: 60 }, (_, n) => `| ${n + 1} | Software Engineer Intern, team ${n + 1} | Company number ${n + 1} |`).join("\n")}`;
  const big = reportPost("Job Hunter", long, "https://hq.example/");
  assert.ok(big.more.length >= 1 && big.content.length <= 2000);
  for (const part of [big.content.split("\n").slice(1, -1).join("\n"), ...big.more]) {
    assert.ok(part.split("\n").every((l) => /^- \*\*\d+\.\*\* Title: Software Engineer Intern, team \d+ \u00b7 Company: Company number \d+$/.test(l)), part.slice(0, 200));
  }
  // through the HQ: Job Hunter's report lands in its room as lines
  posts.length = 0;
  await call("/api/checkin?type=report", { method: "POST", headers: auth, body: JSON.stringify({ name: "Job Hunter", title: "Job Hunter, Dec 25", body: table }) });
  const sent = posts.find((x) => x.body.content.includes("Job Hunter, Dec 25"));
  assert.ok(sent && sent.body.content.includes("- **2.** Fit: High \u00b7 Title: Software Engineer Intern \u00b7 Company: Globex") && !/\|\s*-{3}/.test(sent.body.content), sent?.body.content);
}

// ---------- streamlined (Dec 26 2026): a short version for Discord, and refreshes that stay in the HQ ----------
{
  await checkin({ name: "Kalshi paper desk", group: "Trading", system: "Python", status: "idle", message: "None of the 5 rules has earned real money yet" });
  const whole = `## Each rule's record\n\n| Rule | Picks |\n|---|---|\n${Array.from({ length: 80 }, (_, n) => `| Rule number ${n + 1} with a long name | ${n} |`).join("\n")}`;
  const kept = () => env.DB.db.prepare("SELECT COUNT(*) AS n FROM reports WHERE title LIKE 'Paper record%'").get().n;
  const report = (more) => call("/api/checkin?type=report", { method: "POST", headers: auth,
    body: JSON.stringify({ name: "Kalshi paper desk", title: "Paper record, Dec 26", body: whole, ...more }) });
  // a refresh of the last report: kept in the HQ, not posted
  posts.length = 0;
  assert.equal((await report({ discord: false })).status, 200);
  assert.equal(posts.length, 0, "discord: false stays in the HQ");
  assert.equal(kept(), 1, "and the HQ keeps it");
  // with a summary: those few lines in place of the report, in one message, however long the report is
  const threads = fake.threads.length;
  const summary = "None of the 5 rules has earned real money yet (70 city-days graded).\n- **Long-shot rule**: 93-3, -0.3\u00a2 a contract, not proven\nToday on paper, 2 picks: NO on Chicago 56\u00b0 to 57\u00b0 at 59\u00a2";
  await report({ summary });
  assert.equal(posts.length, 1, "one message");
  assert.equal(posts[0].body.content, `\u{1F4C4} **Paper record, Dec 26**\n${summary}`);
  assert.equal(posts[0].body.components[0].components[0].label, "Read it in the HQ");
  assert.equal(posts[0].body.flags & 4096, 4096, "quietly, like every report");
  assert.equal(fake.threads.length, threads, "no thread: the rest is a press away");
  assert.ok(env.DB.db.prepare("SELECT body FROM reports WHERE title LIKE 'Paper record%' ORDER BY id DESC LIMIT 1").get().body.includes("Rule number 80"),
    "the HQ's copy is the whole report");
  // a summary is cut at REPORT_SUMMARY_MAX and has its secrets hidden, like the report
  posts.length = 0;
  await report({ summary: "word ".repeat(600) });
  assert.ok(posts[0].body.content.length <= REPORT_SUMMARY_MAX + 40 && posts[0].body.content.endsWith("word"), String(posts[0].body.content.length));
  posts.length = 0;
  await report({ summary: "Set with: setx HQ_TOKEN abcdef123456" });
  assert.ok(posts[0].body.content.endsWith("setx HQ_TOKEN [hidden]"), posts[0].body.content);
  // only a text summary counts, and only false keeps a report out: anything else posts the report as before
  for (const more of [{ summary: 42 }, { summary: "   " }, { discord: "false" }, { discord: 0 }, {}]) {
    posts.length = 0;
    await report(more);
    assert.ok(posts.length >= 1 && posts[0].body.content.includes("- **Rule number 1 with a long name** \u00b7 Picks: 0"), JSON.stringify(more));
  }
  // a summary doesn't replace Chief's brief: the brief is the news
  posts.length = 0;
  await call("/api/checkin?type=report", { method: "POST", headers: auth,
    body: JSON.stringify({ name: "Chief", title: "Chief, Dec 26 morning", body: "# Chief\n\nTwo things need you.", summary: "short" }) });
  assert.ok(posts[0].body.content.includes("Two things need you."), posts[0].body.content);
}

console.log("discord test passed");
