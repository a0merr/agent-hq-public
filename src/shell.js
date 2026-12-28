// PowerShell in the HQ: a relay between the office page and scripts/hq_shell.py on your PC.
//
//   page (xterm.js) <-- WebSocket --> ShellRelay (Durable Object) <-- WebSocket --> hq_shell.py on the PC
//
// Your PC dials out to the relay (no open ports at home). The relay only passes messages along;
// the shell itself runs on your PC. Who may open a shell is checked in src/index.js before a
// connection reaches the relay: the page needs your Cloudflare Access login AND the viewer
// password; the PC needs SHELL_TOKEN.
//
// Messages are JSON. Page -> PC: open {cols, rows, cwd}, in {d}, resize {cols, rows}, close.
// PC -> page: out {d}, exit {code, reason}. The relay tags each page with a session id (sid).
// PC -> relay: bye {why, idle}, as Windows ends its session (shut down, restart, sign out): see "bye" below.
//
// Run now / Restart / Stop (and Mark applied, Draft application, Log bet, Approve / Decline a pick): the Worker POSTs {action, name} to /task; the relay asks the PC
// {t: "task", id, action, name, email} and returns the PC's answer {t: "task", id, ok, tasks|error}.
// The PC only acts on its own "AgentHQ - ..." scheduled tasks (see scripts/hq_shell.py).

const MAX_PAGES = 4; // PowerShell windows open at once
const SID = /^[a-z0-9]{6,24}$/;
const TASK_WAIT_MS = 25_000;
// the PC helper says "ping" every minute; three missed and the PC counts as offline (asleep, off, no network)
export const PC_STALE_MS = 3 * 60_000;
// a PC's name as its helper gives it when it connects (X-HQ-Host); "" from a helper older than Dec 26 2026
const HOST = /^[A-Za-z0-9._-]{1,40}$/;
const hostName = (v) => (HOST.test(String(v ?? "")) ? String(v) : "");

export class ShellRelay {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.waiting = new Map(); // task request id -> resolve()
    // keep-alive pings are answered without waking the relay
    if (typeof WebSocketRequestResponsePair === "function") {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    }
  }

  pcs(except) {
    return this.ctx.getWebSockets("pc").filter((w) => w !== except && w.readyState === 1);
  }

  toPages(msg) {
    const text = JSON.stringify(msg);
    for (const w of this.ctx.getWebSockets("page")) {
      try { w.send(text); } catch { /* page already gone */ }
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/status")) return Response.json(await this.presence());
    if (url.pathname.endsWith("/task") && request.method === "POST") return this.task(await request.json().catch(() => ({})));
    if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
    const role = request.headers.get("X-HQ-Role");
    if (role !== "pc" && role !== "page") return new Response("Unknown role", { status: 400 });
    if (role === "page" && this.ctx.getWebSockets("page").length >= MAX_PAGES) {
      return new Response("Too many PowerShell windows are open", { status: 429 });
    }

    // One PC at a time, and the PC that has the connection keeps it (Dec 26 2026). Until then the newest connection
    // always won, so two PCs that each ran the helper closed each other's connection about once a second for as long
    // as both were on: the HQ's buttons reached whichever PC had it that second. Now a helper names its PC, and while
    // a named PC is connected and heard from, a connection from any other PC (or from one that gives no name, an
    // older helper) is refused and noted as "pc_rival"; the Worker puts it on the Two PCs desk (twoPcSync). As before:
    // the same PC connecting again replaces its old connection, a PC not heard from for PC_STALE_MS is replaced by
    // whoever connects, and so is a helper that gave no name.
    const host = role === "pc" ? hostName(request.headers.get("X-HQ-Host")) : "";
    if (role === "pc") {
      const now = Date.now();
      const holder = this.holder(now);
      if (holder && holder !== host) {
        const was = await this.ctx.storage?.get("pc_rival");
        const going = was && was.h === host && was.holder === holder && now - was.last < PC_STALE_MS; // still the same wait
        await this.ctx.storage?.put("pc_rival", going ? { ...was, last: now, n: was.n + 1 } : { h: host, holder, first: now, last: now, n: 1 });
        return Response.json({ holder, error: `Another PC (${holder}) is the HQ's PC right now, so this one waits. `
          + 'Only one can be: turn the "AgentHQ - PowerShell helper" task off on one of them.' }, { status: 409 });
      }
    }

    const [client, server] = Object.values(new WebSocketPair());
    if (role === "pc") {
      for (const old of this.pcs()) {
        try { old.close(4000, "Another PC connected"); } catch { /* gone */ }
      }
      this.ctx.acceptWebSocket(server, ["pc"]);
      server.serializeAttachment({ at: Date.now(), ...(host ? { host } : {}) });
      await this.ctx.storage?.delete?.("pc_bye"); // it's back: whatever it said as it left is history
      if ((await this.ctx.storage?.get("pc_rival"))?.h === host) await this.ctx.storage?.delete?.("pc_rival"); // the PC that waited is in
      this.toPages({ t: "pc", online: true });
    } else {
      const sid = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
      this.ctx.acceptWebSocket(server, ["page", `sid:${sid}`]);
      server.serializeAttachment({ sid, email: request.headers.get("X-HQ-Email") || "" });
      server.send(JSON.stringify({ t: "hello", sid, pc: this.pcs().length > 0 }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  // Ask the PC to list, run or stop one of its scheduled tasks, and wait for the answer.
  async task(body) {
    const pc = this.pcs()[0];
    if (!pc) return Response.json({ ok: false, pc: false, error: "Your PC isn't connected (is hq_shell.py running?)." });
    const action = ["list", "run", "restart", "stop", "log", "open", "reveal", "applied", "draft", "letter", "revise", "bet", "pick", "why", "health"].includes(body.action) ? body.action : null;
    if (!action) return Response.json({ ok: false, error: "Unknown action." }, { status: 400 });
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    let timer;
    const answer = new Promise((resolve) => {
      this.waiting.set(id, resolve);
      timer = setTimeout(() => resolve({ ok: false, error: "Your PC didn't answer. Is hq_shell.py up to date?" }), this.taskWaitMs ?? TASK_WAIT_MS);
    });
    const msg = { t: "task", id, action, name: String(body.name || "").slice(0, 120), email: String(body.email || "") };
    if (action === "open" || action === "reveal") msg.path = String(body.path || "").slice(0, 400);
    if (action === "applied" || action === "draft" || action === "pick" || action === "letter" || action === "revise") msg.key = String(body.key || "").slice(0, 40);
    if (action === "revise") msg.note = String(body.note || "").slice(0, 600); // what to change in that cover letter, as you typed it
    if (action === "why") msg.since = Number(body.since) || 0; // what Windows logged since then (why the PC went off): it only reads
    if (action === "pick") msg.decision = body.decision === "approve" ? "approve" : "decline"; // Approve / Decline a GoodPicks draft
    if (action === "bet" && body.bet && typeof body.bet === "object") msg.bet = body.bet; // checked by the Worker, and again on the PC
    pc.send(JSON.stringify(msg));
    const reply = await answer;
    clearTimeout(timer);
    this.waiting.delete(id);
    return Response.json({ pc: true, ...reply });
  }

  async webSocketMessage(ws, data) {
    if (typeof data !== "string") data = new TextDecoder().decode(data);
    if (data.length > 300_000) return;
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (!msg || typeof msg !== "object") return;

    if (this.ctx.getTags(ws).includes("pc")) {
      // the PC's answer to a Run now / Stop / list request (only the PC can answer one)
      if (msg.t === "task") {
        const done = this.waiting.get(String(msg.id));
        if (done) done({ ok: !!msg.ok, tasks: Array.isArray(msg.tasks) ? msg.tasks.slice(0, 50) : undefined,
          error: msg.error ? String(msg.error).slice(0, 300) : undefined, note: msg.note ? String(msg.note).slice(0, 300) : undefined,
          text: typeof msg.text === "string" ? msg.text.slice(0, 20_000) : undefined,
          // Read it: whose cover letter it is. Until Dec 24 2026 this was dropped here, so Discord's card said
          // "Cover letter: Cover letter".
          title: typeof msg.title === "string" ? msg.title.slice(0, 200) : undefined,
          // why the PC went off: what Windows logged, and when the helper started and reconnected (the Worker checks them)
          events: Array.isArray(msg.events) ? msg.events.slice(0, 60) : undefined,
          started: Number(msg.started) > 0 ? Number(msg.started) : undefined,
          linked: Number(msg.linked) > 0 ? Number(msg.linked) : undefined,
          // PC health: what the helper's checks found, as counts, codes and names (the Worker checks every field)
          health: msg.health && typeof msg.health === "object" && !Array.isArray(msg.health) ? msg.health : undefined });
        return;
      }
      // "bye" (Dec 25 2026): Windows is ending the session on the PC (shut down, restart or sign out), and the helper
      // says so as it goes (scripts/hq_shell.py SessionEnd), with how many seconds ago a key or the mouse was last
      // touched. A crash, sleep or lost connection never says it. Kept until a PC connects again; what it means is
      // the Worker's call (offByYou in src/index.js). The connection is closed here, so the PC counts as gone at once.
      if (msg.t === "bye") {
        const idle = Number(msg.idle);
        const at = Date.now();
        await this.ctx.storage?.put("pc_bye", { at, why: msg.why === "logoff" ? "logoff" : "off",
          idle: msg.idle !== undefined && msg.idle !== null && Number.isFinite(idle) && idle >= 0 ? Math.round(idle) : null });
        await this.ctx.storage?.put("pc_left", at);
        try { ws.close(1000, "bye"); } catch { /* already gone */ }
        if (!this.pcs(ws).length) this.toPages({ t: "pc", online: false });
        return;
      }
      // after a reconnect the PC lists the shells it still has; close the ones whose page is gone
      if (msg.t === "hello") {
        for (const sid of (Array.isArray(msg.sids) ? msg.sids : []).slice(0, 20)) {
          if (SID.test(sid) && !this.ctx.getWebSockets(`sid:${sid}`).length) ws.send(JSON.stringify({ sid, t: "close" }));
        }
        return;
      }
      if (!SID.test(msg.sid) || !["out", "exit"].includes(msg.t)) return;
      for (const page of this.ctx.getWebSockets(`sid:${msg.sid}`)) {
        try { page.send(data); } catch { /* page already gone */ }
      }
      return;
    }

    // from a page
    const { sid, email } = ws.deserializeAttachment() || {};
    if (!sid || !["open", "in", "resize", "close"].includes(msg.t)) return;
    const pc = this.pcs()[0];
    if (!pc) {
      ws.send(JSON.stringify({ t: "pc", online: false }));
      return;
    }
    const out = { sid, t: msg.t };
    if (msg.t === "in") out.d = String(msg.d ?? "").slice(0, 65_536);
    if (msg.t === "open" || msg.t === "resize") {
      out.cols = clamp(msg.cols, 20, 500, 100);
      out.rows = clamp(msg.rows, 5, 200, 30);
    }
    if (msg.t === "open") {
      out.email = email;
      if (typeof msg.cwd === "string" && msg.cwd) out.cwd = msg.cwd.slice(0, 400);
    }
    pc.send(JSON.stringify(out));
  }

  // The name of the PC that has the connection, if its helper gave one and it has been heard from lately.
  holder(now = Date.now()) {
    for (const w of this.pcs()) {
      const name = w.deserializeAttachment?.()?.host;
      const heard = this.lastHeard(w);
      if (name && heard !== null && now - heard < PC_STALE_MS) return name;
    }
    return "";
  }

  // Is the PC there, and when was it last heard from? {pc, seen}, and while it's there: host (its name, if it gave
  // one) and rival (another PC that was refused the connection: {h, holder, first, last, n})
  async presence(now = Date.now()) {
    let seen = 0;
    for (const w of this.pcs()) {
      const heard = this.lastHeard(w);
      if (heard === null) return { pc: true, seen: now }; // a helper from before the "ping": trust the open connection
      seen = Math.max(seen, heard);
    }
    if (seen && now - seen < PC_STALE_MS) {
      const host = this.holder(now);
      const rival = host ? await this.ctx.storage?.get("pc_rival") : null;
      return { pc: true, seen, ...(host ? { host } : {}), ...(rival ? { rival } : {}) };
    }
    if (!seen) seen = Number(await this.ctx.storage?.get("pc_left")) || null;
    const bye = seen ? await this.ctx.storage?.get("pc_bye") : null; // what it said as it left, if it said anything
    return { pc: false, seen, ...(bye ? { bye } : {}) };
  }

  lastHeard(w) {
    const ping = this.ctx.getWebSocketAutoResponseTimestamp?.(w);
    const at = w.deserializeAttachment?.()?.at || 0;
    if (!ping && !at) return null;
    return Math.max(ping ? ping.getTime() : 0, at);
  }

  async webSocketClose(ws) {
    if (this.ctx.getTags(ws).includes("pc")) {
      if (!this.pcs(ws).length) {
        this.toPages({ t: "pc", online: false });
        // a PC that said "bye" left then: that time stands (its last ping was up to a minute earlier)
        if (!(await this.ctx.storage?.get("pc_bye"))) await this.ctx.storage?.put("pc_left", this.lastHeard(ws) || Date.now());
      }
    } else {
      // the page closed: end its shell on the PC
      const { sid } = ws.deserializeAttachment() || {};
      const pc = this.pcs()[0];
      if (sid && pc) {
        try { pc.send(JSON.stringify({ sid, t: "close" })); } catch { /* PC gone */ }
      }
    }
    try { ws.close(1000, "closed"); } catch { /* already closed */ }
  }

  async webSocketError(ws) {
    return this.webSocketClose(ws);
  }
}

function clamp(v, lo, hi, fallback) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
}

// ---------- Cloudflare Access login check ----------
//
// Cloudflare Access puts a signed token (JWT) on every request it lets through. Checking its
// signature here proves the request really passed your Access login, even if a bypass rule
// were ever widened by mistake. Returns {email} or {why}.

let certs = { iss: "", at: 0, keys: [] };
export const _resetShellForTests = () => { certs = { iss: "", at: 0, keys: [] }; };

// opts: who may use this login (emails, default SHELL_EMAILS), named in the "isn't allowed" message as `what` and
// `setting`. Signing in to the office (POST /api/login/access) passes its own list.
export async function accessLogin(request, env, now = Date.now(), opts = {}) {
  const { emails = env.SHELL_EMAILS, what = "open PowerShell", setting = "SHELL_EMAILS" } = opts;
  const team = String(env.ACCESS_TEAM || "").trim().toLowerCase();
  if (!/^[a-z0-9-]{1,63}$/.test(team)) return { why: "Set ACCESS_TEAM in wrangler.jsonc to your Cloudflare Access team name." };
  const token = request.headers.get("Cf-Access-Jwt-Assertion") || "";
  const parts = token.split(".");
  if (parts.length !== 3) return { why: "PowerShell needs your Cloudflare Access login. Open the HQ at its workers.dev address and sign in." };
  let head, body;
  try {
    head = JSON.parse(new TextDecoder().decode(b64url(parts[0])));
    body = JSON.parse(new TextDecoder().decode(b64url(parts[1])));
  } catch {
    return { why: "Your Cloudflare Access login couldn't be read." };
  }
  const iss = `https://${team}.cloudflareaccess.com`;
  if (head.alg !== "RS256" || body.iss !== iss) return { why: "Your Cloudflare Access login is from another team. Check ACCESS_TEAM." };
  if (!(Number(body.exp) * 1000 > now)) return { why: "Your Cloudflare Access login expired. Reload the page to sign in again." };
  if (env.ACCESS_AUD) {
    const aud = Array.isArray(body.aud) ? body.aud : [body.aud];
    if (!aud.includes(env.ACCESS_AUD)) return { why: "Your Cloudflare Access login is for another application." };
  }
  const key = await accessKey(iss, head.kid, now);
  if (!key) return { why: "Couldn't check your Cloudflare Access login. Try again in a minute." };
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) return { why: "Your Cloudflare Access login didn't check out." };
  const email = String(body.email || "").trim().toLowerCase();
  if (!email) return { why: "Your Cloudflare Access login has no email address." };
  const allowed = String(emails || "").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
  if (allowed.length && !allowed.includes(email)) return { why: `${email} isn't allowed to ${what} (${setting}).` };
  const aud = String((Array.isArray(body.aud) ? body.aud[0] : body.aud) || "");
  return { email, aud };
}

async function accessKey(iss, kid, now) {
  const fresh = certs.iss === iss && now - certs.at < 3600_000;
  const known = certs.keys.find((k) => k.kid === kid);
  if (fresh && known) return known.key;
  if (certs.iss === iss && now - certs.at < 60_000) return known?.key ?? null; // fetched less than a minute ago
  try {
    const res = await fetch(`${iss}/cdn-cgi/access/certs`);
    if (!res.ok) return known?.key ?? null;
    const data = await res.json();
    const keys = [];
    for (const k of Array.isArray(data.keys) ? data.keys : []) {
      if (k.kty !== "RSA" || !k.n || !k.e) continue;
      const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: k.n, e: k.e, alg: "RS256", ext: true },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
      keys.push({ kid: k.kid, key });
    }
    certs = { iss, at: now, keys };
  } catch {
    return known?.key ?? null;
  }
  return certs.keys.find((k) => k.kid === kid)?.key ?? null;
}

function b64url(text) {
  const s = String(text).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(s + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
