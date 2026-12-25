// Agent HQ approval page (public/approve.html): what your bots are waiting on, answered from your phone.
// GoodPicks picks: Approve / Decline (records your answer; publishing stays in the GoodPicks review queue).
// Job applications: Read it (the cover letter drafted for it, with Ask for a change under it), then I applied
// (after you submit it yourself). Other desks: Mark seen / Later.
// A bot that missed its run: Restart. Every action needs the viewer login and Cloudflare Access, like the HQ.
import { letterBlocks } from "./letter.js";

const $ = (id) => document.getElementById(id);
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
  return el;
}
const focusId = new URLSearchParams(location.search).get("agent");
const state = { busy: new Set(), notes: new Map(), armed: "", tasks: null, data: null };

async function api(path, body) {
  const init = { credentials: "same-origin", cache: "no-store" };
  if (body !== undefined) Object.assign(init, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    return { status: 0, data: { ok: false, error: "Can't reach the HQ. Check your connection." } };
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) showLogin();
  return { status: res.status, data };
}

function setStatus(text, bad = false) {
  $("status").textContent = text;
  $("status").classList.toggle("bad", bad);
}
function ago(t) {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const hrs = Math.round(m / 60);
  return hrs < 24 ? `${hrs} hr ago` : `${Math.round(hrs / 24)} d ago`;
}
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
// a link to a page on your PC (like GoodPicks's review queue at localhost) can't open on a phone
function reachable(u) {
  try {
    const host = new URL(u).hostname;
    return !/^(localhost|127\.|0\.0\.0\.0|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) && !host.endsWith(".local");
  } catch {
    return false;
  }
}

// ---------- loading ----------
async function load() {
  const { status, data } = await api("/api/waiting");
  if (status === 401) return;
  if (status !== 200) { setStatus(data.error || "Couldn't load what's waiting.", true); return; }
  $("login").hidden = true;
  state.data = data;
  if (data.missed?.length && !state.tasks) loadTasks();
  render();
  loadDevices();
  loadChief();
}

// ---------- Ask Chief ----------
const ASKED = { waiting: "Waiting", working: "Chief is on it", answered: "Answered" };
async function loadChief() {
  const { status, data } = await api("/api/chief");
  if (status !== 200) return;
  $("chief-box").hidden = false;
  $("chief-answers").replaceChildren(...(data.asks || []).slice(0, 5).map((a) => h("li", { class: "item" },
    h("p", { class: "sub" }, `${ASKED[a.status] || "Waiting"} \u00b7 ${ago(a.asked)}`),
    h("p", { class: "item-text" }, a.q),
    a.answer ? h("p", { class: "answer" }, a.answer) : null)));
}
$("chief-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const q = $("chief-q").value.trim();
  if (!q || $("chief-send").disabled) return;
  $("chief-send").disabled = true;
  const { data } = await api("/api/chief/ask", { q });
  $("chief-send").disabled = false;
  $("chief-note").hidden = false;
  $("chief-note").className = `result ${data.ok ? "ok" : "bad"}`;
  $("chief-note").textContent = data.ok ? data.note : data.error || "That didn't send.";
  if (data.ok) $("chief-q").value = "";
  loadChief();
});
async function loadTasks() {
  const { data } = await api("/api/tasks");
  state.tasks = data.ok && Array.isArray(data.tasks) ? data.tasks : [];
  state.tasksNote = data.ok ? "" : data.error || data.why || "";
  render();
}
const taskFor = (name) => (state.tasks || []).find((t) => (Array.isArray(t.bots) ? t.bots : [t.bot]).includes(name)) || null;

// ---------- drawing ----------
function render() {
  const d = state.data;
  if (!d) return;
  const n = d.waiting.length + d.missed.length;
  setStatus(n ? `${n} ${n === 1 ? "thing needs" : "things need"} you. Updated ${clock(Date.now())}.` : "");
  const cards = [...d.missed.map(missedCard), ...d.waiting.map(deskCard)];
  if (!cards.length) cards.push(h("p", { class: "empty" }, "Nothing is waiting on you. ", h("br"), "You'll get a phone alert when a bot needs you."));
  $("list").replaceChildren(...cards);
  const el = focusId && document.querySelector(`[data-id="${CSS.escape(focusId)}"]`);
  if (el && !state.scrolled) { state.scrolled = true; el.scrollIntoView({ block: "start" }); }
}

function note(key) {
  const n = state.notes.get(key);
  return n ? h("p", { class: `result ${n.ok ? "ok" : "bad"}`, role: "status" }, n.text) : null;
}

function deskCard(desk) {
  const items = [];
  for (const it of desk.ask?.items || []) items.push(itemRow(desk, it));
  for (const it of desk.list?.items || []) items.push(itemRow(desk, it));
  const waiting = desk.status === "needs_approval";
  const more = Number(desk.ask?.more) || 0;
  return h("article", { class: `card ${waiting ? "waiting" : ""} ${desk.id === focusId ? "focus" : ""}`, "data-id": desk.id },
    h("div", { class: "card-head" }, h("h2", {}, desk.name), h("span", { class: "when" }, ago(desk.updated))),
    h("div", { class: "group" }, desk.list && !waiting ? desk.list.title : desk.group),
    desk.message ? h("p", { class: "msg" }, desk.message) : null,
    desk.ask?.do ? h("p", { class: "todo" }, desk.ask.do) : null,
    items.length ? h("ul", { class: "items" }, items) : null,
    more ? h("p", { class: "hint" }, `…and ${more} more in the full HQ.`) : null,
    desk.ask?.link && reachable(desk.ask.link.u)
      ? h("div", { class: "row" }, h("a", { class: "btn", href: desk.ask.link.u, target: "_blank", rel: "noopener noreferrer" }, desk.ask.link.t)) : null,
    waiting && !hasActions(desk) ? h("div", { class: "row" },
      button("Mark seen", `seen:${desk.id}`, () => deskAction(desk, "seen"), "primary"),
      button("Later (1 hr)", `snooze:${desk.id}`, () => deskAction(desk, "snooze"))) : null,
    note(`seen:${desk.id}`), note(`snooze:${desk.id}`));
}
const hasActions = (desk) => [...(desk.ask?.items || []), ...(desk.list?.items || [])].some((it) => it.a);

function itemRow(desk, it) {
  const key = `item:${it.k}`;
  const done = state.notes.get(key)?.ok;
  let actions = null;
  if (it.a === "pick" && !done) {
    actions = h("div", { class: "row" },
      button("Approve", key, () => pick(it, "approve"), "approve"),
      armable("Decline", "Tap again to decline", `decline:${it.k}`, key, () => pick(it, "decline"), "decline"));
  } else if (it.a === "applied" && !done) {
    actions = h("div", { class: "row" },
      button("Read it", `read:${it.k}`, () => readLetter(it)),
      armable("I applied", "Tap again: you submitted it?", `applied:${it.k}`, key, () => applied(it)));
  }
  return h("li", { class: "item" },
    h("div", { class: "item-text" }, it.t),
    it.s ? h("div", { class: "sub" }, it.s) : null,
    it.u && reachable(it.u) ? h("a", { href: it.u, target: "_blank", rel: "noopener noreferrer" }, "Open") : null,
    actions, note(key));
}

function missedCard(m) {
  const t = taskFor(m.name);
  const key = `restart:${m.id}`;
  let row;
  if (state.tasks === null) row = h("p", { class: "hint" }, "Checking your PC…");
  else if (!t) row = h("p", { class: "hint" }, state.tasksNote || "No scheduled task on your PC matches this bot, so it can't be restarted from here.");
  else if (!t.control) row = h("p", { class: "hint" }, "This task isn't one the HQ may restart.");
  else row = h("div", { class: "row" }, button(t.state === "Running" ? "Restart (it's running)" : "Restart", key, () => restart(m, t), "primary"));
  return h("article", { class: `card missed ${m.id === focusId ? "focus" : ""}`, "data-id": m.id },
    h("div", { class: "card-head" }, h("h2", {}, m.name), h("span", { class: "when" }, `due ${clock(m.next)}`)),
    h("p", { class: "msg" }, "Missed its run while your PC was on, so it has probably stopped."),
    row, note(key));
}

function button(label, key, fn, kind = "") {
  const busy = state.busy.has(key);
  return h("button", { type: "button", class: `btn ${kind}`, disabled: busy || state.busy.size > 0 ? true : null, onclick: fn }, busy ? "Working…" : label);
}
// a button that needs a second tap within 5 seconds
function armable(label, armedLabel, arm, key, fn, kind = "") {
  const armed = state.armed === arm;
  return button(armed ? armedLabel : label, key, () => {
    if (state.armed !== arm) {
      state.armed = arm;
      render();
      setTimeout(() => { if (state.armed === arm) { state.armed = ""; render(); } }, 5000);
      return;
    }
    state.armed = "";
    fn();
  }, armed ? "armed" : kind);
}

// ---------- actions ----------
async function act(key, path, body, after) {
  state.busy.add(key);
  render();
  const { data } = await api(path, body);
  state.busy.delete(key);
  const ok = !!data.ok;
  state.notes.set(key, { ok, text: ok ? data.note || data.message || "Done." : data.error || data.why || "That didn't work." });
  render();
  if (ok && after) setTimeout(after, 1500);
}
const pick = (it, decision) => act(`item:${it.k}`, "/api/item", { action: "pick", key: it.k, decision }, load);
const applied = (it) => act(`item:${it.k}`, "/api/item", { action: "applied", key: it.k }, load);
function deskAction(desk, what) {
  const path = `/api/agents/${encodeURIComponent(desk.id)}/${what}`;
  return act(`${what}:${desk.id}`, path, what === "snooze" ? { for: "hour" } : {}, load);
}
const restart = (m, t) => act(`restart:${m.id}`, "/api/tasks", { action: "restart", name: t.name }, () => { state.tasks = null; load(); });

// ---------- Read it, and Ask for a change ----------
// The cover letter drafted for an application, read from your PC when you ask (the Worker's /api/letter; the HQ keeps
// no copy), in a reader that fills the screen. Under it, Ask for a change: what you type goes to the Career agent on
// your PC (/api/revise), which changes that one letter and rebuilds its PDF. Neither submits anything: you do, then
// I applied. The same two routes, and the same login checks, as the full HQ.
const reader = { key: "" }; // the application whose letter is open
const inline = (runs) => runs.map((r) => (r.b ? h("strong", {}, r.t) : r.t));
function letterNodes(text) {
  return letterBlocks(text).map((b) => (b.type === "ul" || b.type === "ol"
    ? h(b.type, {}, b.items.map((runs) => h("li", {}, inline(runs))))
    : h(b.type === "h" ? "h3" : "p", {}, inline(b.runs))));
}
function readerNote(text, kind = "") {
  const el = $("reader-result");
  el.hidden = !text;
  el.className = `result ${kind}`.trim();
  el.textContent = text;
}
function closeReader() {
  reader.key = "";
  if ($("reader").open) $("reader").close();
}
async function readLetter(it) {
  reader.key = it.k;
  $("reader-for").textContent = it.t || "";
  $("reader-body").replaceChildren(h("p", { class: "hint" }, "Getting it from your PC\u2026"));
  $("reader-fix").hidden = true;
  $("reader-note").value = "";
  $("reader-send").disabled = false;
  readerNote("");
  if (!$("reader").open) $("reader").showModal();
  const { status, data } = await api("/api/letter", { key: it.k });
  if (reader.key !== it.k) return; // closed, or another letter was opened meanwhile
  if (status === 401) { closeReader(); return; } // logged out: the login form is behind the reader
  if (!data.ok || typeof data.text !== "string") {
    $("reader-body").replaceChildren(h("p", { class: "result bad" }, data.error || "That didn't work."));
    return;
  }
  $("reader-body").replaceChildren(...letterNodes(data.text));
  $("reader-fix").hidden = false;
  document.querySelector(".reader-scroll").scrollTop = 0;
}
$("reader-close").addEventListener("click", closeReader);
$("reader").addEventListener("close", () => { reader.key = ""; }); // closed with the back gesture or Esc
$("reader-fix").addEventListener("submit", async (e) => {
  e.preventDefault();
  const key = reader.key;
  const text = $("reader-note").value.trim();
  if (!key || $("reader-send").disabled) return;
  if (text.length < 3) { readerNote("Say what to change first.", "bad"); return; }
  $("reader-send").disabled = true;
  readerNote("Asking the Career agent on your PC\u2026");
  const { status, data } = await api("/api/revise", { key, note: text });
  if (reader.key !== key) return;
  if (status === 401) { closeReader(); return; }
  readerNote(data.ok ? data.note || "The Career agent is on it." : data.error || "That didn't work.", data.ok ? "ok" : "bad");
  $("reader-send").disabled = !!data.ok; // started: one change at a time, and Read it again shows the result
  if (data.ok) $("reader-note").value = "";
});

// ---------- devices ----------
async function loadDevices() {
  const { status, data } = await api("/api/devices");
  if (status !== 200) return;
  $("devices-box").hidden = false;
  $("devices").replaceChildren(...data.devices.map((d) => h("li", {},
    h("div", {}, h("div", {}, d.label, d.current ? h("span", { class: "tag" }, "this phone") : null),
      h("div", { class: "hint" }, `Last used ${ago(d.seen)} · logged in ${new Date(d.created).toLocaleDateString()}`)),
    d.current ? null : button("Log out", `dev:${d.id}`, () => revoke({ id: d.id }, `dev:${d.id}`)))));
  if (data.old_logins) $("devices").append(h("li", {}, h("div", { class: "hint" }, "Plus any browser logged in before device logins existed. \"Log out every other device\" ends those too.")));
}
async function revoke(body, key) {
  state.busy.add(key);
  const { data } = await api("/api/devices/revoke", body);
  state.busy.delete(key);
  setStatus(data.ok ? data.note : data.error || "That didn't work.", !data.ok);
  loadDevices();
}
let armedOthers = false;
$("logout-others").addEventListener("click", (e) => {
  if (!armedOthers) {
    armedOthers = true;
    e.target.textContent = "Tap again to log out the others";
    setTimeout(() => { armedOthers = false; e.target.textContent = "Log out every other device"; }, 5000);
    return;
  }
  armedOthers = false;
  e.target.textContent = "Log out every other device";
  revoke({ others: true }, "others");
});
$("logout-me").addEventListener("click", async () => {
  await fetch("/api/logout", { method: "POST", credentials: "same-origin" }).catch(() => null);
  state.data = null;
  $("list").replaceChildren();
  $("devices-box").hidden = true;
  setStatus("Logged out.");
  showLogin();
});

// ---------- login ----------
function showLogin() {
  $("login").hidden = false;
  $("devices-box").hidden = true;
  setStatus("");
  $("password").focus();
}
$("login").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("login-error").textContent = "";
  const res = await fetch("/api/login", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: $("password").value }) }).catch(() => null);
  if (!res) { $("login-error").textContent = "Can't reach the HQ. Check your connection."; return; }
  if (!res.ok) { $("login-error").textContent = (await res.json().catch(() => ({}))).error || "Login failed."; return; }
  $("password").value = "";
  load();
});

// a tapped alert while this page is open: show that desk
navigator.serviceWorker?.addEventListener("message", (e) => {
  if (e.data?.type === "open-agent" && String(e.data.url).startsWith("/approve")) location.assign(e.data.url);
});
document.addEventListener("visibilitychange", () => { if (!document.hidden && state.busy.size === 0) load(); });
setInterval(() => { if (!document.hidden && state.busy.size === 0 && !state.armed) load(); }, 30_000);
load();
