// Discord (Dec 21 2026): alerts, Chief's briefs and Chief's answers in your Discord, and a private bot you can talk
// back to: /status, /ask, and Mark seen, Snooze 1 hr or Why did it fail? under an alert.
//
// Posting, one of two ways:
//   a bot   DISCORD_BOT_TOKEN and DISCORD_CHANNEL_ID: messages with buttons (an Open link, and the actions below)
//   a webhook   DISCORD_WEBHOOK: text only, as before the bot
// Talking back needs DISCORD_PUBLIC_KEY (every request's Ed25519 signature is checked, and it must be under 5 minutes
// old) and DISCORD_USER_ID (only you: anyone else gets "This bot only answers its owner").
// What Discord can do is small on purpose: read, Mark seen, Snooze, and ask Chief (answer only). Approve / Decline,
// Draft application, Mark applied, Run now and PowerShell stay behind the HQ login.

export const API = "https://discord.com/api/v10";
const WEBHOOK = /^https:\/\/(discord\.com|discordapp\.com|canary\.discord\.com|ptb\.discord\.com)\/api\/webhooks\//;
const SNOWFLAKE = /^\d{15,22}$/;
const UA = "DiscordBot (https://github.com/a0merr/agent-hq-public, 1.0)";
export const MAX = 1900; // Discord's limit is 2,000 characters a message
const EPHEMERAL = 64;
const NO_PREVIEWS = 4; // SUPPRESS_EMBEDS: links don't unfurl into cards
const NO_PINGS = { parse: [] }; // a bot's text can never ping @everyone or anyone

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
export function alertPost(rec, url, { canSeen = true } = {}) {
  const [icon, verb] = STATUS[rec.status] ?? ["\u2022", plain(rec.status, 30)];
  const lines = [`${icon} **${plain(rec.name, 60)}** ${verb}`];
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
  }
  if (rec.id && rec.status === "error") row.push(button("Why did it fail?", `why:${rec.id}`));
  return { content: lines.join("\n"), url, components: [{ type: 1, components: row }] };
}

// Chief's brief (or any report from Chief's desk), with a button to read the rest in the HQ.
export function briefPost(title, body, url) {
  const head = `\u{1F4CB} **${plain(title, 120)}**\n`;
  let text = defang(body).trim();
  const room = MAX - head.length - 40;
  if (text.length > room) text = `${text.slice(0, room).replace(/\n[^\n]*$/, "")}\n\u2026`;
  return { content: head + text, url, components: [{ type: 1, components: [linkButton("Read it in the HQ", url)] }] };
}

// Chief's answer to a question asked from Discord.
export function answerPost(q, answer, url) {
  const head = `\u{1F4AC} **Chief answered:** ${plain(q, 200)}\n`;
  let text = defang(answer).trim();
  const room = MAX - head.length - 40;
  if (text.length > room) text = `${text.slice(0, room).replace(/\n[^\n]*$/, "")}\n\u2026`;
  return { content: head + text, url, components: [{ type: 1, components: [linkButton("Open Chief", url)] }] };
}

// Posts one message: from the bot when it's set up (with its buttons), else through the webhook (text, and the link
// as text). Returns whether Discord took it.
export async function postDiscord(env, msg) {
  const body = { content: cut(msg.content, 2000), allowed_mentions: NO_PINGS, flags: NO_PREVIEWS };
  if (botReady(env)) {
    if (msg.components?.length) body.components = msg.components;
    const res = await fetch(`${API}/channels/${env.DISCORD_CHANNEL_ID}/messages`, {
      method: "POST",
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json", "User-Agent": UA },
      body: JSON.stringify(body),
    });
    return res.ok;
  }
  const hook = String(env.DISCORD_WEBHOOK || "");
  if (!WEBHOOK.test(hook)) return false;
  if (msg.url) body.content = cut(`${body.content}\n[Open in the HQ](<${msg.url}>)`, 2000);
  const res = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "Agent HQ", ...body }) });
  return res.ok;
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

// After a button did something: the same message with a line saying what, and only its link buttons left.
export function doneUpdate(message, note) {
  const links = (Array.isArray(message?.components) ? message.components : [])
    .map((r) => ({ type: 1, components: (r?.components || []).filter((c) => c?.style === 5 && /^https:\/\//.test(c.url || "")).slice(0, 5) }))
    .filter((r) => r.components.length);
  return { type: 7, data: { content: cut(`${message?.content || ""}\n-# \u2713 ${note}`, 2000), components: links, allowed_mentions: NO_PINGS } };
}

// The slash commands scripts/discord_setup.py registers on your server (only server admins see them; the Worker
// also answers only DISCORD_USER_ID).
export const COMMANDS = [
  { name: "status", type: 1, description: "What's waiting on you, what stopped with an error, what's working",
    default_member_permissions: "0", contexts: [0] },
  { name: "ask", type: 1, description: "Ask Chief a question. It answers here (it doesn't act on it from Discord)",
    default_member_permissions: "0", contexts: [0],
    options: [{ type: 3, name: "question", description: "Your question", required: true, max_length: 1000 }] },
];
