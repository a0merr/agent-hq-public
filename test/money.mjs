// The Money tab: the ledger summary from scripts/money.py, cleaned, plus this month's API spending.
// Run:  node test/money.mjs   (Node 22.13+)
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import worker, { _resetSchemaForTests, cleanMoney } from "../src/index.js";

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

_resetSchemaForTests();
const env = { DB: new D1(), HQ_TOKEN: "agent-secret", VIEW_PASSWORD: "view-secret", HQ_TZ: "America/New_York" };
const base = "https://hq.example.workers.dev";
const call = (path, init = {}) => worker.fetch(new Request(base + path, init), env);
const auth = { Authorization: "Bearer agent-secret", "Content-Type": "application/json" };

let r = await call("/api/login", { method: "POST", body: JSON.stringify({ password: "view-secret" }) });
const viewer = { Cookie: r.headers.get("Set-Cookie").split(";")[0] };

// nothing sent yet
r = await call("/api/money", { headers: viewer });
let d = await r.json();
assert.equal(d.money, null);
assert.deepEqual(d.spend.rows, []);

const summary = {
  updated: 1797460000000, month: "2026-12",
  monthTotal: { income: 4120, expenses: 2200, bets: -400, net: 1520, hours: 4 },
  allTotal: { income: 4120, expenses: 2200, bets: -322, net: 1598, hours: 4 },
  systems: [
    { name: "kalshi", month: { bets: -400, net: -400 }, all: { bets: -322, net: -322 },
      record: { wins: 2, losses: 1, open: 1, openStake: 400, staked: 3400, roi: 0.0123, roiLo: -0.5, roiHi: 0.6, verdict: "Too few bets to judge (3/30)" } },
    { name: "history-channel", month: { income: 4120, expenses: 2200, net: 1920, hours: 4 }, all: { net: 1920 }, record: null },
    { name: "", month: {} },
  ],
  open: [{ system: "kalshi", market: "KXHIGHMIA-26DEC17-B80.5", side: "no", price: 0.8, stake: 400, status: "open", date: "2026-12-17" }],
  recent: [{ system: "kalshi", market: "KXHIGHNY-26DEC16-B44.5", side: "no", price: 0.9, stake: 900, status: "won", pnl: 100, date: "2026-12-17" },
    { system: "kalshi", market: "<script>x</script>\u0007", stake: "lots", pnl: "x" }],
  extra: "dropped",
};

// only a bot with the token can send it; a viewer can't
r = await call("/api/checkin?type=money", { method: "POST", headers: { ...viewer, "Content-Type": "application/json" }, body: JSON.stringify(summary) });
assert.equal(r.status, 401);
r = await call("/api/checkin?type=money", { method: "POST", headers: auth, body: "[1,2]" });
assert.equal(r.status, 400);
r = await call("/api/checkin?type=money", { method: "POST", headers: auth, body: JSON.stringify(summary) });
assert.equal(r.status, 200);

// the viewer gets it back, cleaned
r = await call("/api/money", { headers: viewer });
d = await r.json();
assert.equal(d.money.month, "2026-12");
assert.deepEqual(d.money.monthTotal, { income: 4120, expenses: 2200, bets: -400, net: 1520, hours: 4 });
assert.equal(d.money.systems.length, 2, "the nameless system is dropped");
assert.equal(d.money.systems[0].record.wins, 2);
assert.equal(d.money.systems[1].record, null);
assert.equal(d.money.systems[1].all.income, 0, "missing numbers are 0");
assert.equal(d.money.recent[1].stake, 0);
assert.equal(d.money.recent[1].pnl, null);
assert.ok(!/\u0007/.test(d.money.recent[1].market));
assert.equal(d.money.extra, undefined);
assert.equal(cleanMoney("x"), null);
assert.equal(cleanMoney({ month: "Dec" }).month, "");

// a logged-out page can't read it
r = await call("/api/money");
assert.equal(r.status, 401);

console.log("money.mjs: all checks passed");
