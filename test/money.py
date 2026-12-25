"""The Money desk and tab, against a throwaway ledger and a fake Kalshi. Run: python test/money.py"""
import os
import time
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

tmp = Path(tempfile.mkdtemp())
os.environ["PNL_LEDGER_DB"] = str(tmp / "ledger.db")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import money  # noqa: E402

if money.Ledger is None and os.environ.get("CI"):
    # GitHub's test run (.github/workflows/test.yml) has no pnl-ledger: it is a separate, private package, so there
    # is nothing of this desk to test there. On your own PC a missing package still fails, on the next line, because
    # there it means the Money bot is broken.
    print("money test skipped: pnl-ledger isn't installed on this runner")
    sys.exit(0)
assert money.Ledger is not None, "pnl-ledger isn't installed here; set PNL_LEDGER_SRC to its folder"
Ledger = money.Ledger
now = datetime(2026, 12, 17, 15, 0, tzinfo=timezone.utc)

assert money.usd(769) == "+$7.69" and money.usd(-1250) == "-$12.50" and money.usd(0) == "$0.00" and money.usd(990, False) == "$9.90"

with Ledger(os.environ["PNL_LEDGER_DB"]) as led:
    # November: a settled win (all time only); December: income, an expense, hours, bets
    led.bet("kalshi", "Austin high 2026-11-18: NO 66 to 67", 20, price=0.96, side="no", ref="aus-1118", when="2026-11-18")
    led.settle(system="kalshi", ref="aus-1118", result="won", payout=20.78, when="2026-11-19")
    led.income("history-channel", 41.20, ref="adsense-2026-12", when="2026-12-03")
    led.expense("history-channel", 22, ref="elevenlabs-2026-12", when="2026-12-04")
    led.hours("history-channel", 4, when="2026-12-05")
    led.bet("kalshi", "KXHIGHNY-26DEC16-B44.5", 9, price=0.90, side="no", ref="ny-1216", when="2026-12-15")  # settles to a win
    led.bet("kalshi", "KXHIGHCHI-26DEC16-B30.5", 5, price=0.50, side="yes", ref="chi-1216", when="2026-12-15")  # settles to a loss
    led.bet("kalshi", "KXHIGHMIA-26DEC17-B80.5", 4, price=0.80, side="no", ref="mia-1217", when="2026-12-17")  # still open
    led.bet("edge-desk", "Colts -3", 11, american=-110, ref="colts", when="2026-12-10")  # open, can't settle itself

calls = []


def fake_kalshi(ticker):
    calls.append(ticker)
    return {"KXHIGHNY-26DEC16-B44.5": {"result": "no", "settlement_ts": "2026-12-17T14:00:00Z"},
            "KXHIGHCHI-26DEC16-B30.5": {"result": "no"},
            "KXHIGHMIA-26DEC17-B80.5": {"result": ""}}[ticker]


sent, desk = [], []
money.checkin = lambda name, status, **kw: desk.append((name, status, kw)) or True
ok = money.run_once(now, quiet=True, fetch=fake_kalshi, send=lambda path, body, t: sent.append((path, body)) or True)
# next_run only from the hourly loop: a one-off check doesn't promise another
assert desk[-1][2]["next_run"] is None
money.LOOP_EVERY = 3600
assert abs(money._next_run() - (time.time() + 3600)) < 5
money.LOOP_EVERY = 0
assert ok and sorted(calls) == ["KXHIGHCHI-26DEC16-B30.5", "KXHIGHMIA-26DEC17-B80.5", "KXHIGHNY-26DEC16-B44.5"]
path, data = sent[0]
assert path == "/api/checkin?type=money" and data["month"] == "2026-12"
# December: +$19.20 cash, +$1.00 (9 / 0.90 - 9) and -$5.00 on bets
assert data["monthTotal"] == {"income": 4120, "expenses": 2200, "bets": -400, "net": 1520, "hours": 4}, data["monthTotal"]
assert data["allTotal"]["net"] == 1520 + 78
kalshi = next(s for s in data["systems"] if s["name"] == "kalshi")
assert kalshi["record"]["wins"] == 2 and kalshi["record"]["losses"] == 1 and kalshi["record"]["open"] == 1
assert kalshi["record"]["verdict"].startswith("Too few bets")
hist = next(s for s in data["systems"] if s["name"] == "history-channel")
assert hist["record"] is None and hist["month"]["net"] == 1920
assert [b["market"] for b in data["open"]] == ["Colts -3", "KXHIGHMIA-26DEC17-B80.5"]
assert data["recent"][0]["market"] in ("KXHIGHNY-26DEC16-B44.5", "KXHIGHCHI-26DEC16-B30.5") and data["recent"][-1]["pnl"] == 78

# the desk: Colts is a week old and can't settle itself, so it's waiting on you, with the command
name, status, kw = desk[-1]
assert name == "Money" and status == "needs_approval" and kw["hold"] is True, desk[-1]
assert kw["message"] == "1 open bet to settle by hand" and "pnl settle" in kw["ask"]["do"]
assert kw["ask"]["items"][0]["t"] == "edge-desk: Colts -3" and "ref colts" in kw["ask"]["items"][0]["s"]
assert "Settled just now: KXHIGHCHI-26DEC16-B30.5 YES: lost, -$5.00" in kw["detail"] or "KXHIGHNY" in kw["detail"]

# settling is done once: a second run finds nothing more to settle, and the ledger shows the results
with Ledger(os.environ["PNL_LEDGER_DB"]) as led:
    assert led.get_bet(system="kalshi", ref="ny-1216")["status"] == "won"
    assert led.get_bet(system="kalshi", ref="chi-1216")["status"] == "lost"
    assert led.get_bet(system="kalshi", ref="ny-1216")["settled_ts"] == "2026-12-17T14:00:00Z"
    led.settle(system="edge-desk", ref="colts", result="won")
calls.clear()
desk.clear()
money.run_once(now, quiet=True, fetch=fake_kalshi, send=lambda *a: True)
assert calls == ["KXHIGHMIA-26DEC17-B80.5"]
name, status, kw = desk[-1]
assert status == "idle" and kw["message"].startswith("December: ") and kw["message"].endswith("1 open bet"), kw["message"]

# Kalshi not answering is a note, not a crash
def down(ticker):
    raise OSError("timed out")
desk.clear()
money.run_once(now, quiet=True, fetch=down, send=lambda *a: True)
assert "Kalshi didn't answer" in desk[-1][2]["detail"]

# a ticker in the ref or note counts too; a plain description doesn't
assert money.ticker_of({"market": "NY high Dec 17", "ref": "kxhighny-26dec17-b44.5", "note": ""}) == "KXHIGHNY-26DEC17-B44.5"
assert money.ticker_of({"market": "Los Angeles high 2026-11-27: NO 85 or above", "ref": "kalshi-2026-11-27-la", "note": None}) == ""

# no ledger: the desk says where it looked
os.environ["PNL_LEDGER_DB"] = str(tmp / "missing.db")
desk.clear()
assert money.run_once(now, quiet=True, fetch=fake_kalshi, send=lambda *a: True) is False
assert desk[-1][1] == "error" and "No ledger at" in desk[-1][2]["message"]
# Log a Kalshi bet from the Money tab: system kalshi, the ticker in the market so it settles itself, once per id
bets_db = tmp / "bets.db"
r = money.log_bet({"ticker": "https://kalshi.com/markets/kxhighny/high-temp-nyc/kxhighny-26dec18-b45.5", "side": "no", "price": 96,
                   "contracts": 20, "fee": 14, "label": "NYC high Dec 18: NO 45 to 46", "note": "the owner 10 + Dad 10", "rid": "a1b2c3d4"}, bets_db)
assert r["ok"] and r["note"].startswith("Logged bet #1: $19.20 on NO at 96\u00a2 (20 contracts).") and "KXHIGHNY-26DEC18-B45.5" in r["note"], r
with Ledger(bets_db) as led:
    b = led.get_bet(system="kalshi", ref="hq-a1b2c3d4")
    assert b["market"] == "NYC high Dec 18: NO 45 to 46 (KXHIGHNY-26DEC18-B45.5)" and b["side"] == "no" and b["stake_cents"] == 1920
    assert abs(b["price"] - 0.96) < 1e-9 and b["fee_cents"] == 14 and b["note"] == "the owner 10 + Dad 10"
    assert money.ticker_of(b) == "KXHIGHNY-26DEC18-B45.5", "settles by itself"
again = money.log_bet({"ticker": "KXHIGHNY-26DEC18-B45.5", "side": "no", "price": 96, "contracts": 20, "fee": 14,
                       "label": "NYC high Dec 18: NO 45 to 46", "rid": "a1b2c3d4"}, bets_db)
assert again["ok"] and again["note"].startswith("Logged bet #1:"), "pressing twice logs it once"
with Ledger(bets_db) as led:
    assert len(led.open_bets()) == 1
assert "isn't a Kalshi ticker" in money.log_bet({"ticker": "Colts -3", "side": "no", "price": 50, "contracts": 1, "rid": "a1b2c3d5"}, bets_db)["error"]
for bad in ({"side": "maybe"}, {"price": 100}, {"price": 0}, {"contracts": 0}, {"fee": -1}, {"rid": "x"}):
    assert money.log_bet({"ticker": "KXHIGHNY-26DEC18-B45.5", "side": "no", "price": 50, "contracts": 1, "rid": "a1b2c3d6", **bad}, bets_db)["ok"] is False, bad
assert money.log_bet({"ticker": "KXHIGHNY-26DEC18-B45.5", "side": "yes", "price": "x", "contracts": 1, "rid": "a1b2c3d7"}, bets_db)["ok"] is False
print("money test passed")
