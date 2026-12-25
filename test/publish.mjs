// A video set to go public (My Channel's schedule command): the check-in's "publish" is kept, a quiet note says
// when, and the cron pings you in Discord once YouTube shows it to everyone. Run:  node test/publish.mjs
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, publishWatch, cleanPublish } from "../src/index.js";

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

// a fake Discord (messages land in posts) and a fake YouTube oEmbed (answers only once the video is public)
const posts = [];
const asked = [];
let isPublic = false;
globalThis.fetch = async (u, init = {}) => {
  const url = new URL(String(u));
  if (url.hostname === "www.youtube.com" && url.pathname === "/oembed") {
    asked.push(url.searchParams.get("url"));
    return isPublic ? Response.json({ title: "The First Cities" }) : new Response("Unauthorized", { status: 401 });
  }
  if (url.hostname === "discord.com" && (init.method || "GET") === "POST" && /\/messages$/.test(url.pathname)) {
    posts.push(JSON.parse(init.body));
    return new Response(null, { status: 204 });
  }
  return Response.json({ message: "Not found" }, { status: 404 });
};

const ME = "123456789012345678";
const CHANNEL = "111111111111111111";
const env = { DB: new D1(), HQ_TOKEN: "agent-secret", HQ_URL: "https://hq.example", HQ_TZ: "America/New_York",
  DISCORD_USER_ID: ME, DISCORD_CHANNEL_ID: CHANNEL, DISCORD_BOT_TOKEN: `${"x".repeat(24)}.${"y".repeat(6)}.${"z".repeat(38)}` };
_resetSchemaForTests();
const waits = [];
const ctx = { waitUntil: (p) => waits.push(p) };
const checkin = async (b) => {
  const r = await worker.fetch(new Request("https://agent-hq.example.workers.dev/api/checkin", { method: "POST",
    headers: { Authorization: "Bearer agent-secret", "Content-Type": "application/json" }, body: JSON.stringify(b) }), env, ctx);
  await Promise.all(waits.splice(0));
  return r;
};
const watching = () => env.DB.db.prepare("SELECT k, v FROM meta WHERE k LIKE 'yt_publish:%'").all();
const desk = () => env.DB.db.prepare("SELECT status, message FROM agents WHERE id = 'my-channel'").get();

// ---------- what a check-in may ask to watch ----------
const now = Date.now();
assert.equal(cleanPublish({ video: "short", at: now + 1000 }, now), null, "not a video ID");
assert.equal(cleanPublish({ video: "ptNZmKaI7hk", at: now - 3 * 86400_000 }, now), null, "long past");
assert.equal(cleanPublish({ video: "ptNZmKaI7hk", at: now + 90 * 86400_000 }, now), null, "too far ahead");
assert.equal(cleanPublish({ video: "ptNZmKaI7hk\"><x", at: now + 1000 }, now), null);
assert.deepEqual(cleanPublish({ video: "ptNZmKaI7hk", at: now + 1000.4, title: "" }, now), { video: "ptNZmKaI7hk", at: now + 1000, title: "A video" });

// ---------- schedule: it's kept, and a quiet note says when ----------
const AT = now + 5 * 86400_000;
const title = "The First Cities | Episode 1 | Mesopotamia";
assert.equal((await checkin({ name: "My Channel", group: "Acme Media", system: "Python", status: "idle",
  message: "Ep 1 goes public Sun Dec 27, 9:00 AM ET", publish: { video: "ptNZmKaI7hk", at: AT, title } })).status, 200);
assert.equal(watching().length, 1);
env.DB.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: false, from: 23, to: 7 }));
let p = posts.at(-1);
assert.ok(p.content.includes("scheduled") && p.content.includes("The First Cities") && p.content.includes("goes public"), p.content);
assert.equal(p.flags & 4096, 4096, "the note doesn't buzz");
assert.deepEqual(p.allowed_mentions, { parse: [] }, "and pings no one");
assert.equal(p.components[0].components[0].url, "https://studio.youtube.com/video/ptNZmKaI7hk/edit");
await checkin({ name: "Other bot", status: "idle", publish: { video: "nope", at: AT } });
assert.equal(watching().length, 1, "a bad publish is ignored");

// ---------- before the time: YouTube isn't even asked ----------
posts.length = 0;
assert.equal(await publishWatch(env, AT - 60_000), 0);
assert.equal(asked.length, 0);

// ---------- after: asked every run; still private means nothing to say yet ----------
assert.equal(await publishWatch(env, AT + 15 * 60_000), 0);
assert.equal(asked.at(-1), "https://www.youtube.com/watch?v=ptNZmKaI7hk");
assert.equal(posts.length, 0);

// ---------- three hours late: one ping to check Studio, not one every run ----------
await publishWatch(env, AT + 3.5 * 3600_000);
assert.equal(posts.length, 1);
assert.ok(posts[0].content.startsWith(`<@${ME}> `) && posts[0].content.includes("YouTube Studio"), posts[0].content);
assert.deepEqual(posts[0].allowed_mentions, { parse: [], users: [ME] });
await publishWatch(env, AT + 4 * 3600_000);
assert.equal(posts.length, 1, "warned once");

// ---------- live: a ping with the link, the desk says so, and the watch ends ----------
isPublic = true;
assert.equal(await publishWatch(env, AT + 4.25 * 3600_000), 1);
p = posts.at(-1);
assert.ok(p.content.startsWith(`<@${ME}> `), "you get a ping");
assert.ok(p.content.includes("is live on YouTube") && p.content.includes("https://youtu.be/ptNZmKaI7hk") && p.content.includes("Episode 1"));
assert.equal(p.flags & 4096, 0, "and it buzzes");
assert.equal(p.components[0].components[0].url, "https://youtu.be/ptNZmKaI7hk");
assert.deepEqual({ ...desk() }, { status: "answered", message: `Live on YouTube: ${title}` });
assert.equal(watching().length, 0);
const n = asked.length;
await publishWatch(env, AT + 5 * 3600_000);
assert.equal(asked.length, n, "a finished watch asks YouTube no more");

// ---------- quiet hours: the news still comes, without the buzz ----------
env.DB.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('quiet', ?)").run(JSON.stringify({ on: true, from: 0, to: 23 }));
// 14:00 UTC about three days out (9 or 10 AM Eastern): inside 0:00-23:00. A fixed date (Jan 3 2027) would have
// broken this test from Jan 5, once a publish time that far back is no longer kept.
const at2 = new Date(now + 3 * 86400_000);
at2.setUTCHours(14, 0, 0, 0);
const AT2 = at2.getTime();
await checkin({ name: "My Channel", group: "Acme Media", status: "idle", publish: { video: "AAAAAAAAAAA", at: AT2, title: "Ep 2" } });
env.DB.db.prepare("UPDATE meta SET v = json_set(v, '$.at', ?) WHERE k = 'yt_publish:AAAAAAAAAAA'").run(AT2);
await publishWatch(env, AT2 + 60_000);
p = posts.at(-1);
assert.ok(p.content.includes("Ep 2") && !p.content.includes(`<@${ME}>`) && (p.flags & 4096) === 4096, "quiet: no ping, no buzz");

// ---------- gone two days: it stops watching ----------
isPublic = false;
await checkin({ name: "My Channel", group: "Acme Media", status: "idle", publish: { video: "BBBBBBBBBBB", at: Date.now() + 60_000, title: "Ep 3" } });
await publishWatch(env, Date.now() + 3 * 86400_000);
assert.equal(watching().length, 0, "deleted from Studio, say: the watch ends");

console.log("publish: all tests passed");
