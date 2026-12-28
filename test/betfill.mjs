// Log my bet: a Kalshi pick on a desk's card starts the Money tab's bet form with its market, side and name filled in,
// so a bet you placed is logged without copying a ticker. The price you paid, the contracts and the fee are yours to
// enter. This runs the page's own code (cut from public/app.js) against a small stand-in for the browser.
// Run:  node test/betfill.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { betHint, cleanAsk, cleanBet, cleanList, cleanMoney } from "../src/index.js";

// ---- what the Worker keeps of a pick's "b" ----
assert.deepEqual(betHint({ ticker: "kxhighny-26dec26-b46.5", side: "NO", price: 96 }), { ticker: "KXHIGHNY-26DEC26-B46.5", side: "no", price: 96 });
assert.deepEqual(betHint({ ticker: "KXHIGHAUS-26DEC26-T71", side: "yes" }), { ticker: "KXHIGHAUS-26DEC26-T71", side: "yes" }, "the price is only a hint: without one the form has none");
for (const price of [0, 100, 96.5, "soon", -4]) assert.deepEqual(betHint({ ticker: "KXHIGHNY-26DEC26-B46.5", side: "no", price }), { ticker: "KXHIGHNY-26DEC26-B46.5", side: "no" }, String(price));
for (const bad of [null, "KXHIGHNY-26DEC26-B46.5", [], {}, { ticker: "KXHIGHNY-26DEC26-B46.5" }, { ticker: "KXHIGHNY-26DEC26-B46.5", side: "maybe" },
  { ticker: "Colts -3", side: "no" }, { ticker: "see KXHIGHNY-26DEC26-B46.5 <b>", side: "no" }, { ticker: `KX${"A".repeat(60)}-1`, side: "no" }]) {
  assert.equal(betHint(bad), null, JSON.stringify(bad));
}
const pick = { t: "NO on New York Dec 26, 46\u00b0 to 47\u00b0", s: "NO at 94\u00a2; forecast 3%, market 4%. The check", b: { ticker: "KXHIGHNY-26DEC26-B46.5", side: "no", price: 94 } };
assert.deepEqual(cleanAsk({ items: [pick, { t: "Insmed", b: { ticker: "nope", side: "no" } }] }).items, [pick, { t: "Insmed" }], "only a real pick keeps it");
assert.deepEqual(cleanList({ title: "Today on paper", items: [pick] }), { title: "Today on paper", items: [pick] });

// the Money tab's bets keep their Kalshi market when the ledger names one, so a pick can be matched to them
const kept = cleanMoney({ month: "2026-12", open: [
  { system: "kalshi", market: "NO on New York Dec 26 (KXHIGHNY-26DEC26-B46.5)", side: "no", ticker: "KXHIGHNY-26DEC26-B46.5" },
  { system: "edge-desk", market: "Colts -3", side: "" },
  { system: "kalshi", market: "odd", side: "no", ticker: "see KXHIGHNY-26DEC26-B46.5" }], recent: [] });
assert.deepEqual(kept.open.map((b) => b.ticker), ["KXHIGHNY-26DEC26-B46.5", undefined, undefined]);
assert.equal("ticker" in kept.open[1], false);

// ---- the page ----
const src = readFileSync(new URL("../public/app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const cut = (from, to) => {
  const i = src.indexOf(from), j = src.indexOf(to, i + 1);
  assert.ok(i >= 0 && j > i, `public/app.js no longer has: ${from}`);
  return src.slice(i, j);
};
class El {
  constructor(tag) { Object.assign(this, { tag, kids: [], attrs: {}, on: {}, style: { setProperty() {} }, value: "", textContent: "", className: "", open: false, disabled: false, focused: 0, scrolled: 0 }); }
  setAttribute(k, v) { this.attrs[k] = v; if (k === "placeholder") this.placeholder = v; if (k === "value") this.value = v; }
  addEventListener(k, f) { this.on[k] = f; }
  append(x) { this.kids.push(x); if (typeof x === "string" && !this.kids.some((k) => k instanceof El)) this.textContent += x; }
  all() { return [this, ...this.kids.filter((k) => k instanceof El).flatMap((k) => k.all())]; }
  named(n) { return this.all().find((e) => e.attrs.name === n); }
  querySelector(sel) { return this.named(sel.match(/name="(\w+)"/)[1]); }
  scrollIntoView() { this.scrolled++; }
  focus() { this.focused++; }
}
const posted = [];
const shown = [];
const asked = []; // the page's requests for the Money tab's data (throttled by the page's own loader)
const moneyView = { data: null, at: 0 };
const page = new Function("document", "crypto", "fetch", "app", "pcTasks", "showTab", "select", "reduceMotion", "moneyView", "loadMoney", "setTimeout",
  "loadPanel", "demoMoney", "renderMoney", `
  ${cut("function h(tag, props = {}, ...kids) {", "const badge = ")}
  ${cut("const money = (c, sign = true) => {", "const pct = ")}
  ${cut("function buildBetBox() {", "function renderMoney() {")}
  const betBox = buildBetBox();
  ${cut("function betButton(it) {", "// A list a bot keeps on its card")}
  return { betBox, betButton };
`);
const app = { demo: false, selected: "kalshi-paper-desk" }, pcTasks = { off: false }; // the pick is on that desk's open card
let answer = { ok: true, note: "Logged: $19.20 on NO at 96\u00a2." };
const { betBox, betButton } = page({ createElement: (t) => new El(t) }, globalThis.crypto,
  async (url, init) => { posted.push([url, JSON.parse(init.body)]); return { json: async () => answer }; },
  app, pcTasks, (id, toPanel) => shown.push(["tab", id, toPanel]), (id) => { shown.push(["card", id]); app.selected = id; },
  true, moneyView, () => {}, () => {}, (view, url, demo, maxAge) => asked.push([view === moneyView, url(), maxAge]), () => ({}), () => {});
const field = (n) => betBox.named(n);
const form = betBox.all().find((e) => e.tag === "form");
const status = betBox.all().filter((e) => e.className === "bet-note").at(-1);
const submit = () => form.on.submit({ preventDefault() {} });

// no "b", no button; PowerShell off (the bet is logged on your PC), no button either
assert.equal(betButton({ t: "Insmed" }), null);
pcTasks.off = true;
assert.equal(betButton(pick), null);
pcTasks.off = false;
const span = betButton(pick);
const button = span.kids[0];
assert.equal(button.textContent, "Log my bet");
assert.match(button.attrs.title, /never places a bet/);

// tap 1: the form opens in the Money tab with the pick's market, side and name; the money fields are empty
field("contracts").value = "7"; // left over from something typed earlier
button.on.click();
assert.deepEqual(shown, [["tab", "tab-money", true], ["card", null]], "the Money tab, and the card that lay over the panel is closed");
assert.equal(betBox.open, true);
assert.deepEqual([field("ticker").value, field("side").value, field("label").value], ["KXHIGHNY-26DEC26-B46.5", "no", pick.t]);
assert.deepEqual([field("price").value, field("contracts").value, field("fee").value], ["", "", ""], "what you paid is yours to enter");
assert.equal(field("price").placeholder, "94", "the desk's price is a hint, not a value");
assert.match(status.textContent, /^Filled in from the pick, which the desk read at 94\u00a2\. Enter the price you paid, how many contracts and the fee, then Log bet\.$/);
assert.equal(field("price").focused, 1, "ready to type the price");
assert.equal(betBox.scrolled, 1);
assert.equal(posted.length, 0, "nothing is logged by opening the form");

// you enter what you paid; tap 2: Log bet sends that, in the shape the Worker accepts
field("price").value = "97"; field("contracts").value = "20"; field("fee").value = "0.34";
form.on.input();
assert.match(betBox.all().find((e) => e.className === "bet-total").textContent, /^Stake \$19\.40\. Pays \$20\.00 if NO wins\.$/);
await submit();
assert.equal(posted.length, 1);
const [url, bet] = posted[0];
assert.equal(url, "/api/bet");
assert.deepEqual({ ...bet, rid: "" }, { ticker: "KXHIGHNY-26DEC26-B46.5", side: "no", price: 97, contracts: 20, fee: 34, label: pick.t, note: "", rid: "" });
assert.deepEqual(cleanBet(bet), { ...bet }, "and the Worker takes it as sent");
assert.match(status.textContent, /^Logged: \$19\.20 on NO at 96\u00a2\. The Money tab updates/);
assert.deepEqual([field("ticker").value, field("price").value, field("contracts").value, field("fee").value], ["", "", "", ""], "cleared after logging");
assert.equal(field("price").placeholder, "96", "and the hint is the form's own again, not that pick's");

// a YES pick with no price, then one the PC refuses: the form keeps what you typed so you can try again
const yes = betButton({ t: "YES on Miami Dec 26, 75\u00b0 to 76\u00b0", b: { ticker: "KXHIGHMIA-26DEC26-B75.5", side: "yes" } });
yes.kids[0].on.click();
assert.deepEqual([field("ticker").value, field("side").value], ["KXHIGHMIA-26DEC26-B75.5", "yes"]);
assert.deepEqual(shown.slice(2), [["tab", "tab-money", true]], "from the Inbox there is no card to close");
assert.match(status.textContent, /^Filled in from the pick\. Enter the price you paid/);
field("price").value = "98"; field("contracts").value = "5";
answer = { ok: false, error: "Your PC isn't connected (is hq_shell.py running?)." };
await submit();
assert.equal(status.textContent, "Your PC isn't connected (is hq_shell.py running?).");
assert.deepEqual([field("ticker").value, field("price").value, field("contracts").value], ["KXHIGHMIA-26DEC26-B75.5", "98", "5"]);
assert.equal(posted[1][1].fee, 0, "no fee typed is no fee");
// a title longer than the form's name field is cut to fit
betButton({ t: "x".repeat(140), b: { ticker: "KXHIGHMIA-26DEC26-B75.5", side: "no", price: 4 } }).kids[0].on.click();
assert.equal(field("label").value.length, 100);

// ---- a pick that is already in your ledger says so, and can still be logged again ----
const labels = (it) => betButton(it).kids.map((k) => k.textContent);
assert.deepEqual(asked.at(-1), [true, "/api/money", 300_000], "showing a pick asks for the ledger's bets, at most every five minutes");
assert.deepEqual(labels(pick), ["Log my bet"], "nothing loaded yet: nothing is called logged");
moneyView.data = { money: { open: [{ market: "NO on Miami (KXHIGHMIA-26DEC26-B75.5)", side: "no", ticker: "KXHIGHMIA-26DEC26-B75.5" }],
  recent: [{ market: "NO on New York (KXHIGHNY-26DEC26-B46.5)", side: "NO", ticker: "KXHIGHNY-26DEC26-B46.5", status: "won" }] } };
assert.deepEqual(labels(pick), ["\u2713 Logged", "Log another"], "settled since, and still the bet you logged");
assert.deepEqual(labels({ ...pick, b: { ...pick.b, side: "yes" } }), ["Log my bet"], "the other side of the same market is another bet");
assert.deepEqual(labels({ t: "NO on Miami", b: { ticker: "KXHIGHMIA-26DEC26-B75.5", side: "no" } }), ["\u2713 Logged", "Log another"]);
assert.deepEqual(labels({ t: "NO on Austin", b: { ticker: "KXHIGHAUS-26DEC26-B75.5", side: "no" } }), ["Log my bet"]);
moneyView.data = { money: null }; // no Money bot has reported yet
assert.deepEqual(labels(pick), ["Log my bet"]);
moneyView.data = { money: { open: [{ side: "no", ticker: pick.b.ticker }], recent: [] } };
field("ticker").value = "";
betButton(pick).kids[1].on.click(); // Log another still opens the form for it
assert.equal(field("ticker").value, pick.b.ticker);

console.log("bet fill: ok");
