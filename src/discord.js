// Discord (Dec 21 2026): alerts, Chief's briefs and Chief's answers in your Discord, and a private bot you can talk
// back to: /status, /ask, and Mark seen, Snooze 1 hr or Why did it fail? under an alert.
//
// Posting, one of two ways:
//   a bot   DISCORD_BOT_TOKEN and DISCORD_CHANNEL_ID: messages with buttons (an Open link, and the actions below)
//   a webhook   DISCORD_WEBHOOK: text only, as before the bot
// Talking back needs DISCORD_PUBLIC_KEY (every request's Ed25519 signature is checked, and it must be under 5 minutes
// old) and DISCORD_USER_ID (only you: anyone else gets "This bot only answers its owner").
// What Discord can do is small on purpose: read (/status, /bots, /report, /log, /spend), Mark seen, Snooze, and ask Chief
// (answer only). Approve / Decline, Draft application, Mark applied, Run now and PowerShell stay behind the HQ login.
//
// Rooms (Dec 21 2026): with the bot's Manage Channels and Manage Webhooks permissions, the cron gives each room of the
// office its own channel (#goodpicks, #career, ...) and each of those channels a webhook owned by this application, so
// every bot posts in its room's channel under its own name, buttons included (provision, below). Without them,
// everything goes to DISCORD_CHANNEL_ID from the bot, as before.

export const API = "https://discord.com/api/v10";
const WEBHOOK = /^https:\/\/(discord\.com|discordapp\.com|canary\.discord\.com|ptb\.discord\.com)\/api\/webhooks\//;
const SNOWFLAKE = /^\d{15,22}$/;
const UA = "DiscordBot (https://github.com/a0merr/agent-hq-public, 1.0)";
export const MAX = 1900; // Discord's limit is 2,000 characters a message
const EPHEMERAL = 64;
const NO_PREVIEWS = 4; // SUPPRESS_EMBEDS: links don't unfurl into cards
const SILENT = 4096; // SUPPRESS_NOTIFICATIONS: it's in the channel, but your phone doesn't buzz
const NO_PINGS = { parse: [] }; // a bot's text can never ping @everyone or anyone

// What goes to Discord for one message. Only msg.ping (your user ID, added by the HQ for what needs you) can mention
// anyone; msg.silent posts without a notification (reports, briefs, the daily lines).
function sendBody(msg) {
  const ping = SNOWFLAKE.test(String(msg.ping || "")) ? String(msg.ping) : "";
  const body = { content: cut(msg.content, 2000), allowed_mentions: ping ? { parse: [], users: [ping] } : NO_PINGS,
    flags: NO_PREVIEWS | (msg.silent ? SILENT : 0) };
  if (msg.components?.length) body.components = msg.components;
  return body;
}

// the token's format isn't assumed (Discord has changed it before): any 30 to 200 visible characters, no spaces
export const botReady = (env) => SNOWFLAKE.test(String(env.DISCORD_CHANNEL_ID || "")) && /^[!-~]{30,200}$/.test(String(env.DISCORD_BOT_TOKEN || ""));
export const talkOn = (env) => /^[0-9a-f]{64}$/i.test(String(env.DISCORD_PUBLIC_KEY || "")) && SNOWFLAKE.test(String(env.DISCORD_USER_ID || ""));
export const discordOn = (env) => botReady(env) || WEBHOOK.test(String(env.DISCORD_WEBHOOK || ""));

const cut = (s, n) => {
  const t = String(s ?? "");
  return t.length > n ? `${t.slice(0, n - 1)}\u2026` : t;
};

// A bot's own words (names, messages, items): no markdown, so a message can't hide a link behind other text,
// fake a heading or reach out of its line.
export function plain(s, n = 300) {
  return cut(String(s ?? "").replace(/[\r\n]+/g, " "), n).replace(/[\\`*_~|[\]<>@#]/g, "\\$&").replace(/^-/, "\\-");
}

// Chief's brief keeps its markdown, but a link always shows where it goes: [text](url) becomes text (<url>).
export function defang(md) {
  return String(md ?? "").replace(/\[([^\]\n]{0,300})\]\(\s*<?([^)\s>]{1,500})>?\s*\)/g, (_, t, u) => `${t} (<${u}>)`)
    .replace(/<@[!&]?\d+>/g, "@someone");
}

// Discord draws no tables: a Markdown table arrives as rows of pipes, which nobody can read on a phone (Job Hunter's
// matches, Dec 25 2026). Each row becomes one line that reads by itself: its first cell in bold, then every other
// cell with its column's name ("- **1.** Fit: High · Title: ... · Company: ..."). A first column that only numbers
// the rows gives the number. Lines of pipes with no header rule under them aren't a table, and a table inside a
// ``` block is left alone: there it's shown as typed. The HQ page still draws the real table.
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const NUMBER_COLUMN = /^(#|no\.?|rank|)$/i;
const tableCells = (line) => {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
  return t.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, "|").trim());
};
export function tables(md) {
  const lines = String(md ?? "").split("\n");
  const out = [];
  const isRow = (l) => typeof l === "string" && l.includes("|") && !/^\s*(```|~~~)/.test(l);
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) fenced = !fenced;
    const rule = lines[i + 1];
    if (fenced || !isRow(lines[i]) || !isRow(rule) || !TABLE_RULE.test(rule)) { out.push(lines[i]); continue; }
    const head = tableCells(lines[i]);
    const numbered = NUMBER_COLUMN.test(head[0]);
    let j = i + 2;
    for (; j < lines.length && isRow(lines[j]); j++) {
      const row = tableCells(lines[j]);
      const first = (row[0] || "").replace(/^\*\*(.+)\*\*$/, "$1");
      const rest = row.slice(1).map((c, k) => (c ? `${head[k + 1] ? `${head[k + 1]}: ` : ""}${c}` : "")).filter(Boolean);
      const lead = first ? `**${first}${numbered ? "." : ""}**` : "";
      if (lead || rest.length) out.push(`- ${numbered ? [lead, rest.join(" \u00b7 ")].filter(Boolean).join(" ") : [lead, ...rest].filter(Boolean).join(" \u00b7 ")}`);
    }
    if (j === i + 2) out.push(head.filter(Boolean).join(" \u00b7 ")); // a header and no rows: its names, as a line
    i = j - 1;
  }
  return out.join("\n");
}

const linkButton = (label, url) => ({ type: 2, style: 5, label, url });
const button = (label, id) => ({ type: 2, style: 2, label, custom_id: id });

const STATUS = {
  needs_approval: ["\u{1F7E0}", "is waiting on you"],
  error: ["\u{1F534}", "stopped with an error"],
  answered: ["\u{1F7E2}", "finished"],
  working: ["\u{1F535}", "started working"],
  idle: ["\u26AA", "went idle"],
};

// An alert: who, what, what it waits on, and (from the bot) an Open button plus what you can do from Discord.
// url: the HQ page to open (the approval page for a desk waiting on you). canSeen: false when the desk lists things
// only the HQ can act on (picks to approve, applications to mark), since Mark seen would clear that list.
export function alertPost(rec, url, { canSeen = true, ping = "" } = {}) {
  const [icon, verb] = STATUS[rec.status] ?? ["\u2022", plain(rec.status, 30)];
  // waiting on you or stopped: it mentions you, so your phone buzzes; anything else posts quietly
  const loud = SNOWFLAKE.test(String(ping)) && (rec.status === "needs_approval" || rec.status === "error");
  const lines = [`${loud ? `<@${ping}> ` : ""}${icon} **${plain(rec.name, 60)}** ${verb}`];
  if (rec.message) lines.push(plain(rec.message, 300));
  const items = Array.isArray(rec.ask?.items) ? rec.ask.items : [];
  for (const it of items.slice(0, 5)) lines.push(`\u2022 ${plain(it.t, 120)}${it.s ? ` (${plain(it.s, 80)})` : ""}`);
  const more = items.length - 5 + (Number(rec.ask?.more) || 0);
  if (more > 0) lines.push(`\u2026and ${more} more`);
  lines.push(`-# ${plain(rec.grp || "General", 40)} \u00b7 ${plain(rec.system || "Bot", 24)}`);
  const row = [linkButton(rec.status === "needs_approval" && !canSeen ? "Open to approve" : "Open", url)];
  if (rec.id && rec.status === "needs_approval") {
    if (canSeen) row.push(button("Mark seen", `seen:${rec.id}`));
    row.push(button("Snooze 1 hr", `snooze:${rec.id}`));
    row.push(button("Snooze to morning", `morning:${rec.id}`)); // back with the morning summary (snoozeUntil)
  }
  if (rec.id && rec.status === "error") row.push(button("Why did it fail?", `why:${rec.id}`));
  return { content: lines.join("\n"), url, components: [{ type: 1, components: row }], ...(loud ? { ping } : { silent: true }) };
}

// A long text as messages of at most `max` characters, split between lines where it can be.
export function pieces(text, max = MAX) {
  const out = [];
  let t = String(text ?? "").replace(/^\n+/, "").trimEnd();
  while (t.length > max) {
    let at = t.lastIndexOf("\n", max);
    if (at < max / 2) at = max; // one very long line: cut where it must be
    const piece = t.slice(0, at).trimEnd();
    if (piece) out.push(piece);
    t = t.slice(at).replace(/^\n+/, "");
  }
  if (t) out.push(t);
  return out;
}

// What a brief or a report shows in its own message (with `used` characters already in it), and the rest of it in
// pieces (Dec 24 2026): the HQ posts those in a thread under the message, so all of it can be read in Discord.
export const MORE_MAX = 5;
function fit(body, used) {
  const text = tables(defang(body)).trim();
  const room = MAX - used - 40;
  if (text.length <= room) return { text, more: [] };
  const shown = text.slice(0, room).replace(/\n[^\n]*$/, "");
  return { text: `${shown}\n\u2026`, more: pieces(text.slice(shown.length)).slice(0, MORE_MAX) };
}

// Chief's brief (or any report from Chief's desk), with a button to read the rest in the HQ.
export function briefPost(title, body, url) {
  const head = `\u{1F4CB} **${plain(title, 120)}**\n`;
  const { text, more } = fit(body, head.length);
  return { content: head + text, url, components: [{ type: 1, components: [linkButton("Read it in the HQ", url)] }], silent: true, more };
}

// The morning digest in the main channel (the HQ's morning summary): it buzzes only when something waits on you.
export function digestPost(title, body, url, ping = "") {
  const p = briefPost(title, body, url);
  p.content = `${ping ? `<@${ping}> ` : ""}\u2600\uFE0F${p.content.slice(2)}`;
  if (ping) { p.ping = ping; delete p.silent; }
  return p;
}

// Chief's answer to a question asked from Discord. bot: the bot it was asked to (Chief answers for it, from its desk,
// report, log and files, and the message says so).
// more: the custom_id of an "Ask a follow-up" button under it (the HQ answers that press with a box to type in).
export function answerPost(q, answer, url, bot = "", more = "", extra = [], note = "") {
  const head = bot ? `\u{1F4AC} **You asked:** ${plain(q, 200)}\n` : `\u{1F4AC} **Chief answered:** ${plain(q, 200)}\n`;
  const foot = (bot ? `\n-# Chief answered for ${plain(bot, 60)}, from its desk, report, log and files` : "")
    + (note ? `\n-# ${plain(note, 160)}` : ""); // what an extra button does (Restart, when Chief's answer says to restart a bot)
  let text = tables(defang(answer)).trim();
  const room = MAX - head.length - foot.length - 40;
  if (text.length > room) text = `${text.slice(0, room).replace(/\n[^\n]*$/, "")}\n\u2026`;
  const row = [linkButton("Open Chief", url)];
  if (more) row.push(button("Ask a follow-up", cut(more, 100)));
  row.push(...extra.slice(0, 3)); // a row holds 5 buttons
  return { content: head + text + foot, url, components: [{ type: 1, components: row }] };
}

// One more try (Dec 24 2026) when Discord says "slow down" (429), has a hiccup (5xx) or doesn't answer: after the wait
// Discord asks for (Retry-After, or retry_after in its answer, in seconds), else RETRY_MS. A wait over RETRY_MAX_MS
// isn't worth holding a cron or a check-in for, so that post fails instead; anything else (no permission, a webhook
// that's gone) isn't tried again. `tries` is shared by a message's routes (its webhook, then the bot), so a message
// gets one retry in all. Returns {ok, status, id}: status 0 when Discord didn't answer; id, the message Discord made
// (from the bot, and from a webhook asked to wait for it).
export const RETRY_MS = 1000;
export const RETRY_MAX_MS = 5000;
async function send(url, init, tries = { left: 1 }) {
  for (;;) {
    let res = null;
    try { res = await fetch(url, init); } catch { /* no answer */ }
    if (res?.ok) {
      const id = String((await Promise.resolve().then(() => res.json()).catch(() => null))?.id || "");
      return { ok: true, status: res.status, id: SNOWFLAKE.test(id) ? id : "" };
    }
    const status = Number(res?.status) || 0;
    if (tries.left < 1 || !(status === 0 || status === 429 || status >= 500)) return { ok: false, status };
    let wait = Number(res?.headers?.get?.("Retry-After"));
    if (!(wait > 0) && status === 429) wait = Number((await Promise.resolve().then(() => res.json()).catch(() => null))?.retry_after);
    wait = wait > 0 ? wait * 1000 : RETRY_MS;
    if (wait > RETRY_MAX_MS) return { ok: false, status };
    tries.left--;
    await new Promise((r) => setTimeout(r, wait));
  }
}

// A post that didn't go through, even after its retry, is counted for /status (in the HQ's database, under
// discord_fail: {t: when, status: what Discord answered, 0 for no answer, n: how many in the last day}).
export async function lastFail(env, now = Date.now()) {
  try {
    const f = JSON.parse((await env.DB.prepare("SELECT v FROM meta WHERE k = 'discord_fail'").first())?.v || "null");
    return f && now - Number(f.t) < DAY ? f : null;
  } catch {
    return null; // no database, or no table yet
  }
}
async function failed(env, status) {
  console.error(`Discord didn't take a post: ${status || "no answer"}`);
  try {
    const now = Date.now();
    const n = (Number((await lastFail(env, now))?.n) || 0) + 1;
    await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('discord_fail', ?)").bind(JSON.stringify({ t: now, status, n })).run();
  } catch { /* the count is a courtesy: never the reason a check-in or a cron fails */ }
}

// One message from the bot (to `channel`, or DISCORD_CHANNEL_ID), else through the webhook (text, and the link as
// text): {ok, status}, status -1 when neither is set up.
async function post(env, msg, channel = "", tries = { left: 1 }) {
  const body = sendBody(msg);
  if (botReady(env)) {
    const to = SNOWFLAKE.test(String(channel)) ? channel : env.DISCORD_CHANNEL_ID;
    return send(`${API}/channels/${to}/messages`, {
      method: "POST",
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json", "User-Agent": UA },
      body: JSON.stringify(body),
    }, tries);
  }
  const hook = String(env.DISCORD_WEBHOOK || "");
  if (!WEBHOOK.test(hook)) return { ok: false, status: -1 };
  delete body.components; // a webhook you made in Discord can't carry buttons
  if (msg.url) body.content = cut(`${body.content}\n[Open in the HQ](<${msg.url}>)`, 2000);
  return send(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "Agent HQ", ...body }) }, tries);
}

// Posts one message: from the bot when it's set up (with its buttons; to `channel`, or DISCORD_CHANNEL_ID), else through
// the webhook (text, and the link as text). Returns whether Discord took it.
export async function postDiscord(env, msg, channel = "") {
  const res = await post(env, msg, channel);
  if (!res.ok && res.status >= 0) await failed(env, res.status);
  return res.ok;
}

// ---------- rooms: a channel and a webhook for each room of the office ----------
export const MAX_ROOMS = 15;
const DAY = 86_400_000;
const HOUR = 3_600_000;

// a room's channel name: "Acme Media" -> acme-media (Discord's own style)
export const roomChannel = (room) => String(room || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-")
  .replace(/^-+|-+$/g, "").slice(0, 90);

// the name a bot posts under (Discord refuses webhook names with "discord" or "clyde" in them)
export const posterName = (name) => cut(String(name || "Agent HQ").replace(/[\r\n]+/g, " ").replace(/(d)(iscord)|(c)(lyde)/gi,
  (m, a, b, c, d) => `${a || c}\u200b${b || d}`), 80) || "Agent HQ";

export class DiscordApiError extends Error {
  constructor(status, path) { super(`Discord answered ${status} for ${path}`); this.status = status; }
}

async function dapi(env, method, path, body) {
  const res = await fetch(API + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json", "User-Agent": UA } });
  if (!res.ok) throw new DiscordApiError(res.status, path.replace(/\/webhooks\/\d+\/[^/?]+/, "/webhooks/..."));
  return res.status === 204 ? null : res.json().catch(() => null);
}

// Called by the cron. map (kept in the HQ's database): {app, guild, channels: {slug: id}, hooks: {channelId: {id,
// token}}, t, noChannels, noHooks}. Finds or makes a channel for each room (at most MAX_ROOMS), and a webhook of this
// application in each (and in DISCORD_CHANNEL_ID). A permission Discord refuses is tried again an hour later.
export async function provision(env, rooms, map = {}, now = Date.now()) {
  if (!botReady(env)) return map;
  const m = { channels: {}, hooks: {}, ...map };
  if (!SNOWFLAKE.test(m.app || "")) m.app = String((await dapi(env, "GET", "/applications/@me"))?.id || "");
  if (!SNOWFLAKE.test(m.guild || "")) m.guild = String((await dapi(env, "GET", `/channels/${env.DISCORD_CHANNEL_ID}`))?.guild_id || "");
  if (!SNOWFLAKE.test(m.guild)) return m;
  const names = {};
  for (const r of rooms) { const s = roomChannel(r); if (s && !names[s] && Object.keys(names).length < MAX_ROOMS) names[s] = String(r); }
  const want = Object.keys(names);
  if (want.some((s) => !m.channels[s]) || now - (m.t || 0) > DAY) {
    const list = (await dapi(env, "GET", `/guilds/${m.guild}/channels`)) || [];
    const found = {};
    for (const c of Array.isArray(list) ? list : []) if (c?.type === 0 && c.name && !found[c.name]) found[c.name] = String(c.id);
    m.channels = {};
    for (const s of want) if (found[s]) m.channels[s] = found[s];
    for (const s of want.filter((x) => !m.channels[x])) {
      if (m.noChannels && now - m.noChannels < HOUR) break;
      try {
        const c = await dapi(env, "POST", `/guilds/${m.guild}/channels`, { name: s, type: 0, topic: cut(`Agent HQ: the ${names[s]} room`, 1000) });
        if (c?.id) m.channels[s] = String(c.id);
      } catch (e) {
        if (e.status !== 403) throw e;
        m.noChannels = now; // the bot can't make channels (no Manage Channels): its posts go to the main channel
        break;
      }
    }
    m.t = now;
  }
  const live = new Set([String(env.DISCORD_CHANNEL_ID), ...Object.values(m.channels)]);
  for (const id of Object.keys(m.hooks)) if (!live.has(id)) delete m.hooks[id];
  for (const id of live) {
    if (m.hooks[id]) continue;
    if (m.noHooks && now - m.noHooks < HOUR) break;
    try {
      const hooks = (await dapi(env, "GET", `/channels/${id}/webhooks`)) || [];
      let h = (Array.isArray(hooks) ? hooks : []).find((w) => String(w?.application_id) === m.app && w.token);
      if (!h) h = await dapi(env, "POST", `/channels/${id}/webhooks`, { name: "Agent HQ" });
      if (h?.id && h?.token) m.hooks[id] = { id: String(h.id), token: String(h.token) };
    } catch (e) {
      if (e.status !== 403) throw e;
      m.noHooks = now; // no Manage Webhooks: the bot posts (as Agent HQ, not as each bot)
      break;
    }
  }
  return m;
}

// The slash commands go on the server from here too, whenever they change (the cron), so new ones need no setup run.
export async function registerCommands(env, m) {
  if (!m?.app || !m?.guild || m.cmds === COMMANDS_VERSION) return m;
  await dapi(env, "PUT", `/applications/${m.app}/guilds/${m.guild}/commands`, COMMANDS);
  return { ...m, cmds: COMMANDS_VERSION };
}

// Posts as a bot, in a room's channel (or a thread in it): through that channel's webhook (the bot's own name, buttons
// too), else from the bot there, else in the main channel. Returns {ok, stale}: stale when the map points at something
// gone. And where it landed, {id: the message, channel, hook: the webhook that posted it}, for a message that's changed
// later (editPost) or gets a thread (startThread).
export async function postAs(env, m, msg, { room = "", as = "", channel = "", thread = "" } = {}) {
  if (!botReady(env)) return { ok: await postDiscord(env, msg) };
  const main = String(env.DISCORD_CHANNEL_ID);
  const to = SNOWFLAKE.test(String(channel)) ? String(channel) : (m?.channels?.[roomChannel(room)] || main);
  const th = SNOWFLAKE.test(String(thread)) ? String(thread) : "";
  const hook = m?.hooks?.[to];
  const tries = { left: 1 }; // one retry for the message, whichever route it's on
  let stale = false;
  let res = { ok: false, status: 0 };
  if (hook) {
    const body = { ...sendBody(msg), username: posterName(as) };
    res = await send(`${API}/webhooks/${hook.id}/${hook.token}?with_components=true&wait=true${th ? `&thread_id=${th}` : ""}`,
      { method: "POST", headers: { "Content-Type": "application/json", "User-Agent": UA }, body: JSON.stringify(body) }, tries);
    if (res.ok) return { ok: true, id: res.id, channel: to, hook: hook.id };
    stale = !th && (res.status === 404 || res.status === 401);
  }
  if (th && (res = await post(env, msg, th, tries)).ok) return { ok: true, stale, id: res.id, channel: th };
  if ((res = await post(env, msg, to, tries)).ok) return { ok: true, stale, id: res.id, channel: to };
  if (to !== main && (res = await post(env, msg, main, tries)).ok) return { ok: true, stale: true, id: res.id, channel: main };
  await failed(env, res.status);
  return { ok: false, stale: true };
}

// Changes a message the HQ posted (an alert that's been dealt with): through the webhook that posted it, else as the
// bot. at: {m: the message, c: its channel, h: that webhook}; data: {content, components}. "ok", "gone" (the message or
// the way to it is no more) or "later" (Discord is busy, or the webhooks are being looked up again): no retry here,
// the cron asks again.
export async function editPost(env, m, at, data) {
  if (!botReady(env) || !SNOWFLAKE.test(String(at?.m || "")) || !SNOWFLAKE.test(String(at?.c || ""))) return "gone";
  const body = JSON.stringify({ content: cut(data?.content, 2000), components: data?.components || [], allowed_mentions: NO_PINGS });
  let res;
  if (at.h) {
    const hook = m?.hooks?.[at.c];
    if (!hook || hook.id !== at.h) return m?.hooks?.[at.c] ? "gone" : "later";
    res = await send(`${API}/webhooks/${hook.id}/${hook.token}/messages/${at.m}?with_components=true`,
      { method: "PATCH", headers: { "Content-Type": "application/json", "User-Agent": UA }, body }, { left: 0 });
  } else {
    res = await send(`${API}/channels/${at.c}/messages/${at.m}`, { method: "PATCH", body,
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json", "User-Agent": UA } }, { left: 0 });
  }
  return res.ok ? "ok" : res.status === 0 || res.status === 429 || res.status >= 500 ? "later" : "gone";
}

// A thread under a message (an answer goes there, so the channel stays readable). "" when Discord says no (the bot
// needs Create Public Threads): the answer then goes in the channel.
export async function startThread(env, channel, messageId, name) {
  if (!botReady(env) || !SNOWFLAKE.test(String(channel)) || !SNOWFLAKE.test(String(messageId))) return "";
  try {
    const t = await dapi(env, "POST", `/channels/${channel}/messages/${messageId}/threads`,
      { name: cut(String(name || "").replace(/[\r\n]+/g, " ").trim(), 100) || "Answer", auto_archive_duration: 1440 });
    return SNOWFLAKE.test(String(t?.id || "")) ? String(t.id) : "";
  } catch {
    return "";
  }
}

// The message a slash command's reply became (Discord gives its ID only on request, for 15 minutes).
export async function originalId(appId, token) {
  if (!SNOWFLAKE.test(String(appId || "")) || !/^[\w.-]{20,500}$/.test(String(token || ""))) return "";
  const res = await fetch(`${API}/webhooks/${appId}/${token}/messages/@original`, { headers: { "User-Agent": UA } });
  if (!res.ok) return "";
  return String((await res.json().catch(() => null))?.id || "");
}

// A report from a desk (Chief's brief has its own look), with a button to read it all in the HQ.
export function reportPost(title, body, url) {
  const head = `\u{1F4C4} **${plain(title, 120)}**\n`;
  const { text, more } = fit(body, head.length);
  return { content: head + text, url, components: [{ type: 1, components: [linkButton("Read it in the HQ", url)] }], silent: true, more };
}

// ---------- talking back: Discord's signed requests ----------
const hexBytes = (h) => new Uint8Array(String(h).match(/../g).map((b) => parseInt(b, 16)));

// Discord signs timestamp + body with the application's key (Ed25519). Old requests (over 5 minutes) are refused too.
export async function verifyDiscord(publicKey, sig, ts, raw, now = Date.now()) {
  if (!/^[0-9a-f]{128}$/i.test(String(sig || "")) || !/^\d{9,11}$/.test(String(ts || ""))) return false;
  if (Math.abs(now / 1000 - Number(ts)) > 300) return false;
  try {
    const key = await crypto.subtle.importKey("raw", hexBytes(publicKey), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, hexBytes(sig), new TextEncoder().encode(String(ts) + raw));
  } catch {
    return false;
  }
}

export const userOf = (i) => String(i?.member?.user?.id || i?.user?.id || "");
export const option = (i, name) => (Array.isArray(i?.data?.options) ? i.data.options : []).find((o) => o?.name === name)?.value;

// A reply only you see (ephemeral), or one in the channel.
export const reply = (content, { only = true } = {}) =>
  ({ type: 4, data: { content: cut(content, 2000), flags: (only ? EPHEMERAL : 0) | NO_PREVIEWS, allowed_mentions: NO_PINGS } });

// A box to type in (Discord's modal, Dec 24 2026): one paragraph field under a label. A button press can be answered
// with it; what's typed comes back as a request of its own (type 5) with the same custom_id.
export const modal = (id, title, label, placeholder = "") => ({ type: 9, data: { custom_id: cut(id, 100), title: cut(title, 45),
  components: [{ type: 18, label: cut(label, 45), component: { type: 4, custom_id: "text", style: 2, min_length: 1, max_length: 1000, required: true,
    ...(placeholder ? { placeholder: cut(placeholder, 100) } : {}) } }] } });
// What was typed into it (a Label sends its field as `component`; an Action Row, the older way, as `components`).
export function typed(i) {
  for (const c of Array.isArray(i?.data?.components) ? i.data.components : []) {
    const v = c?.component?.value ?? c?.components?.[0]?.value;
    if (typeof v === "string") return v;
  }
  return "";
}

// Changes the reply to a command or a button press after the fact: the HQ answered "asking your PC" within Discord's
// 3 seconds, and the PC took longer. Works for 15 minutes after the press.
export async function editOriginal(appId, token, data) {
  if (!SNOWFLAKE.test(String(appId || "")) || !/^[\w.-]{20,500}$/.test(String(token || ""))) return false;
  const res = await send(`${API}/webhooks/${appId}/${token}/messages/@original`, { method: "PATCH",
    headers: { "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({ content: cut(data?.content, 2000), components: data?.components || [], allowed_mentions: NO_PINGS }) });
  return res.ok;
}

// One more message after a card only you see, when what it shows is too long for one: from the same press, and also
// only for you.
export async function followCard(appId, token, content) {
  if (!SNOWFLAKE.test(String(appId || "")) || !/^[\w.-]{20,500}$/.test(String(token || ""))) return false;
  const res = await send(`${API}/webhooks/${appId}/${token}`, { method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({ content: cut(content, 2000), flags: EPHEMERAL | NO_PREVIEWS, allowed_mentions: NO_PINGS }) });
  return res.ok;
}

// After a button did something: the same message with a line saying what, and only its link buttons left.
export function doneUpdate(message, note) {
  const links = (Array.isArray(message?.components) ? message.components : [])
    .map((r) => ({ type: 1, components: (r?.components || []).filter((c) => c?.style === 5 && /^https:\/\//.test(c.url || "")).slice(0, 5) }))
    .filter((r) => r.components.length);
  return { type: 7, data: { content: cut(`${message?.content || ""}\n-# \u2713 ${note}`, 2000), components: links, allowed_mentions: NO_PINGS } };
}

// The slash commands on your server (the cron registers them when COMMANDS_VERSION changes, and so does
// scripts/discord_setup.py; only server admins see them, and the Worker answers only DISCORD_USER_ID).
export const COMMANDS_VERSION = 5;
const botOption = { type: 3, name: "bot", description: "Which bot (start typing its name)", required: true, autocomplete: true, max_length: 64 };
export const COMMANDS = [
  { name: "status", type: 1, description: "What's waiting on you, what stopped with an error, what's working",
    default_member_permissions: "0", contexts: [0] },
  { name: "ask", type: 1, description: "Ask Chief, or one of your bots, a question. It answers here (it doesn't act on it)",
    default_member_permissions: "0", contexts: [0],
    options: [{ type: 3, name: "question", description: "Your question", required: true, max_length: 1000 },
      { ...botOption, required: false, description: "Ask this bot instead of Chief (start typing its name)" }] },
  { name: "bots", type: 1, description: "Every bot by room, with what it's doing", default_member_permissions: "0", contexts: [0] },
  { name: "report", type: 1, description: "A bot's latest report (only you see it)", default_member_permissions: "0", contexts: [0],
    options: [botOption] },
  { name: "log", type: 1, description: "A bot's last terminal lines (only you see them)", default_member_permissions: "0", contexts: [0],
    options: [botOption, { type: 4, name: "lines", description: "How many (default 15, at most 40)", required: false, min_value: 1, max_value: 40 }] },
  { name: "spend", type: 1, description: "What your bots used today, at API prices (only you see it)", default_member_permissions: "0", contexts: [0],
    options: [{ type: 4, name: "days", description: "How many days (default 1: today; at most 30)", required: false, min_value: 1, max_value: 30 }] },
  { name: "run", type: 1, description: "Run or restart one of your bots now (a short list; you confirm first)", default_member_permissions: "0", contexts: [0],
    options: [{ type: 3, name: "task", description: "Which bot (start typing its name)", required: true, autocomplete: true, max_length: 100 },
      { type: 3, name: "action", description: "Run it now (the default) or restart it", required: false,
        choices: [{ name: "Run now", value: "run" }, { name: "Restart", value: "restart" }] }] },
  { name: "next", type: 1, description: "The next thing on your lists you can finish with one press (only you see it)", default_member_permissions: "0",
    contexts: [0] },
];
