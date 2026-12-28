"""The Money desk and tab, against a throwaway ledger and a fake Kalshi. Run: python test/money.py"""
import json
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
# a bet that names its Kalshi market says so, for the "Logged" mark on a pick; the others have no ticker at all
assert [b.get("ticker") for b in data["open"]] == [None, "KXHIGHMIA-26DEC17-B80.5"], data["open"]
assert "ticker" not in data["open"][0]
assert {b["ticker"] for b in data["recent"] if "ticker" in b} >= {"KXHIGHNY-26DEC16-B44.5", "KXHIGHCHI-26DEC16-B30.5"}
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

# ---- a copy of the ledger for each of the last 14 days (Dec 26 2026) ----
import io  # noqa: E402
import sqlite3  # noqa: E402
from contextlib import redirect_stdout  # noqa: E402
from datetime import timedelta  # noqa: E402

ledger = Path(os.environ["PNL_LEDGER_DB"])
backups = tmp / "backups"


def count(f):
    """How many bets a ledger file holds. It is opened for reading only and closed again before this returns: on
    Windows a file that is open, or that antivirus is looking at because it was just open for writing, can't be
    replaced, and the next backup has to replace today's copy."""
    db = sqlite3.connect(f"{Path(f).resolve().as_uri()}?mode=ro", uri=True)
    try:
        return db.execute("SELECT COUNT(*) FROM bets").fetchone()[0]
    finally:
        db.close()


today = backups / f"ledger-{now:%Y-%m-%d}.db"
# the checks above already made today's copy, beside the ledger, and the desk's card says so
assert [f.name for f in backups.iterdir()] == [today.name], list(backups.iterdir())
assert count(today) == count(ledger) > 0
assert desk[-1][2]["detail"].endswith("Ledger backed up today (1 daily copy kept)."), desk[-1][2]["detail"]
# nothing changed since: the copy is left alone, and the ledger is only ever read
stamp, before = today.stat().st_mtime_ns, ledger.stat().st_mtime_ns
got = money.backup_ledger(ledger, now)
assert got == {"ok": True, "made": False, "kept": 1, "file": str(today)}, got
assert today.stat().st_mtime_ns == stamp and ledger.stat().st_mtime_ns == before
# a bet is logged: today's copy is made again and has it
n = count(ledger)
with Ledger(ledger) as led:
    led.bet("kalshi", "KXHIGHAUS-26DEC18-B70.5", 5, price=0.5, side="no", ref="aus-1218")
got = money.backup_ledger(ledger, now)
assert got.get("made") is True and count(today) == n + 1, got
assert today.stat().st_mtime_ns == ledger.stat().st_mtime_ns, "the copy is dated as the ledger it holds, so any later change is newer than it"
assert money.backup_ledger(ledger, now)["made"] is False
# the next day gets its own copy; yesterday's stays as it was
with Ledger(ledger) as led:
    led.bet("kalshi", "KXHIGHAUS-26DEC19-B70.5", 5, price=0.5, side="no", ref="aus-1219")
got = money.backup_ledger(ledger, now + timedelta(days=1))
assert got.get("kept") == 2 and count(Path(got["file"])) == n + 2 and count(today) == n + 1, got
# only the last 14 days are kept, and nothing else in the folder is touched
for d in range(1, 21):
    (backups / f"ledger-2026-11-{d:02d}.db").write_bytes(b"old")
(backups / "notes.txt").write_text("mine")
(backups / "ledger-final.db").write_bytes(b"mine too")
got = money.backup_ledger(ledger, now + timedelta(days=1))
names = sorted(f.name for f in backups.iterdir())
assert got.get("kept") == 14 and names == sorted([f"ledger-2026-11-{d:02d}.db" for d in range(9, 21)]
                                             + ["ledger-2026-12-17.db", "ledger-2026-12-18.db", "ledger-final.db", "notes.txt"]), names
assert money.backup_note(got) == "Ledger backed up today (14 daily copies kept)."

# a damaged ledger never replaces a good copy: one that SQLite can still read but that fails its own check ...
# (The damage is in the file's header, which counts free pages that aren't there. An earlier version of this test
# changed one row's text instead, which only counts as damage where SQLite wipes the space it frees: python.org's
# Windows build doesn't, so a leftover copy of the text got changed and the ledger was still sound.)
def checked(f):
    db = sqlite3.connect(f"{Path(f).resolve().as_uri()}?mode=ro", uri=True)
    try:
        return db.execute("PRAGMA integrity_check").fetchone()[0], db.execute("SELECT COUNT(*) FROM bets").fetchone()[0]
    finally:
        db.close()


sick = tmp / "sick" / "ledger.db"
sick.parent.mkdir()
db = sqlite3.connect(sick)
db.execute("CREATE TABLE bets (id INTEGER PRIMARY KEY, market TEXT)")
db.executemany("INSERT INTO bets (market) VALUES (?)", [(f"ROW{i:05d}-market",) for i in range(300)])
db.commit()
db.close()
got = money.backup_ledger(sick, now)
assert got["ok"], got
good = (sick.parent / "backups" / today.name).read_bytes()
data = bytearray(sick.read_bytes())
assert data[32:40] == bytes(8), "a new ledger has no free pages"
data[36:40] = (5).to_bytes(4, "big")
sick.write_bytes(bytes(data))
verdict, rows = checked(sick)
assert verdict != "ok" and rows == 300, f"SQLite {sqlite3.sqlite_version} here doesn't see this damage ({verdict!r}), so this part proves nothing"
got = money.backup_ledger(sick, now)
assert got["ok"] is False and "integrity check" in got["error"], got
assert (sick.parent / "backups" / today.name).read_bytes() == good, "the good copy is still there"
assert [f.name for f in (sick.parent / "backups").iterdir()] == [today.name], "and no half-made file is left"
assert money.backup_note(got).startswith("Ledger backup failed: the ledger doesn't pass SQLite's integrity check")
# ... and one that isn't a database at all
sick.write_bytes(b"not a database, " * 300)
got = money.backup_ledger(sick, now)
assert got["ok"] is False and (sick.parent / "backups" / today.name).read_bytes() == good, got
assert [f.name for f in (sick.parent / "backups").iterdir()] == [today.name]

# Windows won't replace a file another program has open (antivirus, a sync tool). That is usually over in a moment,
# so the copy is put in place again a few times before the backup gives up; giving up leaves the earlier copy alone
with Ledger(ledger) as led:
    led.bet("kalshi", "KXHIGHAUS-26DEC20-B70.5", 5, price=0.5, side="no", ref="aus-1220")
real_replace, real_sleep, real_unlink, busy, naps = os.replace, money.time.sleep, Path.unlink, [2], []


def held(a, b):
    if busy[0]:
        busy[0] -= 1
        raise PermissionError(13, "The process cannot access the file because it is being used by another process")
    return real_replace(a, b)


money.os.replace, money.time.sleep = held, naps.append
try:
    tomorrow = now + timedelta(days=1)
    got = money.backup_ledger(ledger, tomorrow)
    assert got.get("made") is True and naps == [0.5, 0.5] and count(Path(got["file"])) == n + 3, (got, naps)
    with Ledger(ledger) as led:
        led.bet("kalshi", "KXHIGHAUS-26DEC21-B70.5", 5, price=0.5, side="no", ref="aus-1221")
    busy[0], naps[:] = 99, []
    got = money.backup_ledger(ledger, tomorrow)
    assert got["ok"] is False and "PermissionError" in got["error"] and len(naps) == 5, (got, naps)
    assert count(backups / f"ledger-{tomorrow:%Y-%m-%d}.db") == n + 3, "the copy from before is still the day's copy"
    assert not [f.name for f in backups.iterdir() if f.name.endswith(".part")]
    busy[0] = 0
    assert money.backup_ledger(ledger, tomorrow).get("made") is True, "and the next check makes it"
    assert count(backups / f"ledger-{tomorrow:%Y-%m-%d}.db") == n + 4
    # the same goes for removing a copy past its days: one that is held for a moment is removed a moment later, and
    # one that stays held is left for a later check without failing the backup
    (backups / "ledger-2026-11-01.db").write_bytes(b"old")
    held_once = [1]

    def unlink(self, missing_ok=False):
        if self.name == "ledger-2026-11-01.db" and held_once[0]:
            held_once[0] -= 1
            raise PermissionError(13, "The process cannot access the file because it is being used by another process")
        return real_unlink(self, missing_ok=missing_ok)

    Path.unlink, naps[:] = unlink, []
    got = money.backup_ledger(ledger, tomorrow)
    assert got["ok"] and naps == [0.5] and not (backups / "ledger-2026-11-01.db").exists(), (got, naps)
    (backups / "ledger-2026-11-01.db").write_bytes(b"old")
    held_once[0], naps[:] = 99, []
    got = money.backup_ledger(ledger, tomorrow)
    assert got["ok"] and got["kept"] == 14 and len(naps) == 5 and (backups / "ledger-2026-11-01.db").exists(), (got, naps)
    Path.unlink = real_unlink
    assert money.backup_ledger(ledger, tomorrow)["ok"] and not (backups / "ledger-2026-11-01.db").exists()
finally:
    money.os.replace, money.time.sleep, Path.unlink = real_replace, real_sleep, real_unlink

# PNL_LEDGER_BACKUP_DIR puts the copies somewhere else (another disk, a folder that syncs)
os.environ["PNL_LEDGER_BACKUP_DIR"] = str(tmp / "elsewhere" / "ledger copies")
got = money.backup_ledger(ledger, now)
assert got["ok"] and Path(got["file"]).parent == tmp / "elsewhere" / "ledger copies" and count(Path(got["file"])) == n + 4, got
# a folder that can't be used: the Money check still runs and says so, on its card and as an ERROR line in its log
# (Log watch picks that up if it keeps happening)
(tmp / "a file").write_text("x")
os.environ["PNL_LEDGER_BACKUP_DIR"] = str(tmp / "a file" / "backups")
desk.clear()
out = io.StringIO()
with redirect_stdout(out):
    assert money.run_once(now, quiet=True, fetch=lambda ticker: {"result": ""}, send=lambda *a: True) is True
assert "Ledger backup failed: " in desk[-1][2]["detail"], desk[-1][2]["detail"]
assert desk[-1][1] in ("idle", "needs_approval"), "the desk's own status is about the bets, as before"
line = out.getvalue().strip()
assert " ERROR ledger backup failed: " in line and line[:4].isdigit(), line
del os.environ["PNL_LEDGER_BACKUP_DIR"]

# no ledger: the desk says where it looked
os.environ["PNL_LEDGER_DB"] = str(tmp / "missing.db")
desk.clear()
assert money.run_once(now, quiet=True, fetch=fake_kalshi, send=lambda *a: True) is False
assert desk[-1][1] == "error" and "No ledger at" in desk[-1][2]["message"]
# Log a Kalshi bet from the Money tab: system kalshi, the ticker in the market so it settles itself, once per id
bets_db = tmp / "bets.db"
money.scanner_check_file = lambda: tmp / "no-scanner" / "check_now.json"  # this PC's scanner stays out of the test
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

# The scanner's forecast-check chance goes in as the bet's model chance, for the side you took: the Money tab can
# then say whether the forecast or the price judged your bets better. No scanner reading, no model chance.
with Ledger(bets_db) as led:
    assert led.get_bet(system="kalshi", ref="hq-a1b2c3d4")["model_prob"] is None, "no reading: logged as before"
check = tmp / "check_now.json"
stamp = lambda ago: time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - ago))  # noqa: E731
check.write_text(json.dumps({"updated": stamp(600), "rows": [
    {"ticker": "KXHIGHNY-26DEC18-B45.5", "date": "2026-12-18", "lead": "Same day", "chance": 0.08, "yes_bid": 0.03, "yes_ask": 0.04},
    {"ticker": "KXHIGHNY-26DEC18-B47.5", "date": "2026-12-18", "lead": "Same day", "chance": 0.61, "yes_bid": 0.5, "yes_ask": 0.52}]}))
assert money.check_chance("KXHIGHNY-26DEC18-B45.5", check) == 0.08 and money.check_chance("KXHIGHNY-26DEC18-T40", check) is None
r = money.log_bet({"ticker": "KXHIGHNY-26DEC18-B45.5", "side": "no", "price": 96, "contracts": 10, "rid": "b1b2c3d4"}, bets_db, check)
assert r["ok"] and r["note"].endswith("The scanner's forecast check gives NO 92%; you paid 96\u00a2."), r
r = money.log_bet({"ticker": "kxhighny-26dec18-b47.5", "side": "yes", "price": 52, "contracts": 5, "rid": "b1b2c3d5"}, bets_db, check)
assert r["ok"] and "gives YES 61%" in r["note"], r
with Ledger(bets_db) as led:
    assert abs(led.get_bet(system="kalshi", ref="hq-b1b2c3d4")["model_prob"] - 0.92) < 1e-9, "NO is one minus the range's chance"
    assert abs(led.get_bet(system="kalshi", ref="hq-b1b2c3d5")["model_prob"] - 0.61) < 1e-9
# a reading more than 6 hours old went with another price; a broken or missing file is no reading
check.write_text(json.dumps({"updated": stamp(7 * 3600), "rows": [{"ticker": "KXHIGHNY-26DEC18-B45.5", "chance": 0.08}]}))
assert money.check_chance("KXHIGHNY-26DEC18-B45.5", check) is None
r = money.log_bet({"ticker": "KXHIGHNY-26DEC18-B45.5", "side": "no", "price": 96, "contracts": 10, "rid": "b1b2c3d6"}, bets_db, check)
assert r["ok"] and "forecast check" not in r["note"]
for bad in ("not json", json.dumps({"rows": []}), json.dumps({"updated": stamp(60), "rows": [{"ticker": "KXHIGHNY-26DEC18-B45.5", "chance": 1.4}]}),
            json.dumps({"updated": stamp(60), "rows": "x"}), json.dumps([1])):
    check.write_text(bad)
    assert money.check_chance("KXHIGHNY-26DEC18-B45.5", check) is None, bad
assert money.check_chance("KXHIGHNY-26DEC18-B45.5", tmp / "nope.json") is None
# the scanner's folder comes from Chief's roster
assert str(money.ROSTER).replace("\\", "/").endswith("chief/roster.json")
print("money test passed")
