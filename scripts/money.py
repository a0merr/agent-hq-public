"""The Money tab and desk in Agent HQ, from your P&L ledger (pnl-ledger).

Every hour it:
  1. settles open Kalshi bets in the ledger once Kalshi has settled their market (the bet's market
     or ref has to hold the ticker, like KXHIGHNY-26DEC17-B44.5)
  2. sends the HQ's Money tab a summary: this month and all time for each system, the betting
     record, open bets and recent bets
  3. keeps a copy of the ledger for each of the last 14 days (backup_ledger), in a "backups" folder beside it
It only reads Kalshi's public market data and writes results into your own ledger. It never places,
changes or cancels a bet.

    python scripts\\money.py --once     settle and send now, and print the summary
    python scripts\\money.py            every hour (autostart.ps1 runs it this way)

Log bets with the ledger's command, e.g.
    pnl bet kalshi KXHIGHNY-26DEC17-B44.5 10 --price 0.90 --side no --ref ny-1217
(or in the Kalshi dashboard; those get copied into the ledger during the daily pick).

A bet logged from the Money tab also gets the Kalshi scanner's forecast-check chance for its side, when the
scanner has read that range in the last 6 hours (price-scanner's data\\check_now.json, from its paper desk).
With it the Money tab can say whether the forecast or the price you paid judged your bets better.

Settings: PNL_LEDGER_DB (the ledger; default %USERPROFILE%\\.pnl_ledger\\ledger.db),
PNL_LEDGER_SRC (where pnl-ledger's code is, if it isn't installed; default %USERPROFILE%\\pnl-ledger),
PNL_LEDGER_BACKUP_DIR (where the daily copies go; default a "backups" folder beside the ledger. A folder on
another disk, or one that syncs to the cloud, also covers this PC's disk failing).
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from agent_hq import _post, checkin  # noqa: E402

try:
    import pnl_ledger  # noqa: F401
except ImportError:  # not installed in this Python: use the copy in the user's folder
    sys.path.insert(0, os.environ.get("PNL_LEDGER_SRC") or str(Path.home() / "pnl-ledger"))
try:
    from pnl_ledger import Ledger, SystemSummary, bet_pnl_cents, summarize
    from pnl_ledger.ledger import default_db_path
except ImportError:  # the desk says so
    Ledger = None

NAME, GROUP = "Money", "Money"
SCHEDULE = "Updates from your P&L ledger hourly"
EVERY_SEC = 3600
KALSHI_API = "https://api.elections.kalshi.com/trade-api/v2"
TICKER = re.compile(r"\b(KX[A-Z0-9]+-[A-Z0-9]+(?:-[A-Z0-9.]+)?)\b")
STALE_DAYS = 2  # an open bet this old that can't settle itself needs you
ROSTER = Path(__file__).resolve().parent.parent / "chief" / "roster.json"
CHECK_MAX_AGE_SEC = 6 * 3600  # the scanner rewrites its chances every 10 minutes; one this old went with another price


def usd(cents: int, sign: bool = True) -> str:
    s = f"${abs(cents) / 100:,.2f}"
    return (("+" if cents > 0 else "-" if cents < 0 else "") + s) if sign else ("-" + s if cents < 0 else s)


def ticker_of(bet) -> str:
    for field in ("market", "ref", "note"):
        m = TICKER.search(str(bet[field] or "").upper())
        if m:
            return m.group(1)
    return ""


def kalshi_market(ticker: str, timeout: float = 15) -> dict:
    url = f"{KALSHI_API}/markets/{urllib.parse.quote(ticker)}"
    req = urllib.request.Request(url, headers={"User-Agent": "agent-hq-money/1.0", "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return json.loads(res.read().decode("utf-8") or "{}").get("market") or {}


def settle_kalshi(led, fetch=kalshi_market) -> tuple[list[str], list[str]]:
    """Settle open Kalshi bets whose market has a result. Returns (lines for what settled, problems)."""
    done, problems = [], []
    for b in led.open_bets("kalshi"):
        ticker = ticker_of(b)
        if not ticker:
            continue
        try:
            m = fetch(ticker)
        except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
            problems.append(f"{ticker}: Kalshi didn't answer ({getattr(exc, 'reason', exc)})")
            continue
        result = str(m.get("result") or "").lower()
        if result not in ("yes", "no"):
            continue  # still trading, or not settled yet
        side = str(b["side"] or "").lower()
        if side not in ("yes", "no"):
            problems.append(f"{ticker}: the bet has no side (yes or no), so it can't be graded")
            continue
        outcome = "won" if side == result else "lost"
        when = m.get("settlement_ts") or m.get("close_time") or None
        pnl = led.settle(b["id"], result=outcome, when=when)
        done.append(f"{ticker} {side.upper()}: {outcome}, {usd(pnl)}")
    return done, problems


def _totals(s) -> dict:
    return {"income": s.income, "expenses": s.expenses, "bets": s.bet_pnl, "net": s.net, "hours": round(s.hours, 2)}


def _bet(b, pnl=None) -> dict:
    """One bet for the Money tab. "ticker" is its Kalshi market when it names one: a pick on a desk's card that is the
    same market and side then shows as already logged."""
    out = {"system": b["system"], "market": b["market"], "side": b["side"] or "", "price": round(b["price"], 4),
           "stake": b["stake_cents"], "status": b["status"], "pnl": pnl,
           "date": str((b["settled_ts"] if b["status"] != "open" else b["ts"]) or "")[:10]}
    ticker = ticker_of(b)
    return {**out, "ticker": ticker} if ticker else out


def payload(led, now: datetime) -> dict:
    """What the Money tab shows. Money is in cents, prices are 0 to 1."""
    month0 = datetime.combine(now.date().replace(day=1), datetime.min.time()).astimezone()
    month_sys, month_total = summarize(led, since=month0)
    all_sys, all_total = summarize(led)
    month_by = {s.system: s for s in month_sys}
    systems = []
    for s in all_sys:
        e = s.edge
        record = None
        if s.has_bets:
            record = {"wins": s.wins, "losses": s.losses, "voids": s.voids, "open": s.open_bets, "openStake": s.open_stake,
                      "staked": s.staked, "roi": e.roi if e else None, "roiLo": e.roi_lo if e else None,
                      "roiHi": e.roi_hi if e else None, "verdict": e.verdict if e else "No settled bets yet",
                      "brierModel": e.brier_model if e else None, "brierMarket": e.brier_market if e else None}
        m = month_by.get(s.system)
        systems.append({"name": s.system, "month": _totals(m or SystemSummary(s.system)), "all": _totals(s), "record": record})
    recent = led.db.execute("SELECT * FROM bets WHERE status != 'open' ORDER BY settled_ts DESC, id DESC LIMIT 15").fetchall()
    return {
        "updated": int(time.time() * 1000), "month": now.strftime("%Y-%m"),
        "monthTotal": _totals(month_total), "allTotal": _totals(all_total), "systems": systems,
        "open": [_bet(b) for b in led.open_bets()][:30],
        "recent": [_bet(b, bet_pnl_cents(b)) for b in recent],
    }


# ---------- a copy of the ledger for each of the last days (Dec 26 2026) ----------
# Every real bet, the Money tab and the paper desk's measured markup rest on one file on one PC, and nothing kept a
# second copy of it.
BACKUP_KEEP = 14
BACKUP_NAME = re.compile(r"^ledger-\d{4}-\d{2}-\d{2}\.db$")


def backup_dir(path) -> Path:
    env = os.environ.get("PNL_LEDGER_BACKUP_DIR")
    return Path(env).expanduser() if env else Path(path).parent / "backups"


# Windows won't replace or remove a file while another program has it open, and antivirus looks at a file for a moment
# after it is written. That is usually over well within a second, so both are tried a few times.
BUSY_TRIES, BUSY_WAIT = 6, 0.5


def _put(part: Path, target: Path, changed: int) -> None:
    """Move the checked copy into the day's place, dated as the ledger it holds (so any later change to the ledger is
    newer than it)."""
    for left in range(BUSY_TRIES - 1, -1, -1):
        try:
            os.utime(part, ns=(changed, changed))
            os.replace(part, target)
            return
        except PermissionError:
            if not left:
                raise
            time.sleep(BUSY_WAIT)


def _drop(f: Path) -> bool:
    """Remove a half-made copy, or a copy past its days. One that can't be removed yet is removed at a later check."""
    for left in range(BUSY_TRIES - 1, -1, -1):
        try:
            f.unlink(missing_ok=True)
            return True
        except PermissionError:
            if left:
                time.sleep(BUSY_WAIT)
        except OSError:
            break
    return False


def backup_ledger(path, now: datetime, keep: int = BACKUP_KEEP) -> dict:
    """Keep ledger-YYYY-MM-DD.db for each of the last `keep` days the ledger was checked. The day's copy is made at
    its first check and made again whenever the ledger has changed since, so a bet logged a minute ago is in it and
    earlier days stay as they were. The copy is SQLite's own backup (whole and consistent, even mid-write), it has to
    pass SQLite's integrity check, and only then does it take the day's place: a damaged ledger never replaces a good
    copy. The ledger is only read. {"ok": True, "made", "kept", "file"} or {"ok": False, "error"}."""
    path = Path(path)
    folder = backup_dir(path)
    target = folder / f"ledger-{now:%Y-%m-%d}.db"
    part = folder / f"{target.name}.part"
    try:
        folder.mkdir(parents=True, exist_ok=True)
        changed = max(f.stat().st_mtime_ns for f in (path, Path(f"{path}-wal")) if f.exists())
        made = not target.exists() or target.stat().st_mtime_ns < changed
        if made:
            _drop(part)
            src = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)
            dst = sqlite3.connect(part)
            try:
                src.backup(dst)
                sound = dst.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
            finally:
                dst.close()
                src.close()
            if not sound:
                _drop(part)
                return {"ok": False, "error": "the ledger doesn't pass SQLite's integrity check; the earlier copies were left as they are"}
            _put(part, target, changed)
        copies = sorted(f for f in folder.iterdir() if BACKUP_NAME.match(f.name))
        for old in copies[:-keep]:
            _drop(old)
        return {"ok": True, "made": made, "kept": min(len(copies), keep), "file": str(target)}
    except (OSError, sqlite3.Error) as exc:
        _drop(part)
        return {"ok": False, "error": f"{type(exc).__name__}: {exc}"[:200]}


def backup_note(b: dict) -> str:
    """The backup's line on the Money desk's card."""
    if not b.get("ok"):
        return f"Ledger backup failed: {b.get('error')}"
    return f"Ledger backed up today ({b['kept']} daily cop{'y' if b['kept'] == 1 else 'ies'} kept)."


def plan(data: dict, open_rows, settled: list[str], problems: list[str], now: datetime) -> dict:
    """The desk: idle with the month's net, amber when an open bet is old and can't settle itself."""
    stale = []
    for b in open_rows:
        placed = datetime.fromisoformat(str(b["ts"]).replace("Z", "+00:00"))
        if now - placed > timedelta(days=STALE_DAYS) and not (b["system"] == "kalshi" and ticker_of(b)):
            stale.append(b)
    mt, at = data["monthTotal"], data["allTotal"]
    n_open = len(data["open"])
    month_name = now.strftime("%B")
    message = (f"{month_name}: {usd(mt['net'])} net. All time: {usd(at['net'])}. "
               + (f"{n_open} open bet{'' if n_open == 1 else 's'}" if n_open else "No open bets"))
    detail = "\n".join((["Settled just now: " + "; ".join(settled)] if settled else []) + problems)
    if stale:
        items = [{"t": f"{b['system']}: {b['market']}", "s": f"Placed {str(b['ts'])[:10]}, {usd(b['stake_cents'], False)} at {b['price']:.2f}"
                  + (f", ref {b['ref']}" if b["ref"] else "")} for b in stale[:25]]
        ask = {"do": "These open bets can't settle themselves. Grade each with the pnl command, for example: "
                     "pnl settle won --system kalshi --ref <ref>   (or lost, or void).", "items": items}
        return {"status": "needs_approval", "message": f"{len(stale)} open bet{'' if len(stale) == 1 else 's'} to settle by hand",
                "detail": detail, "ask": ask, "hold": True}
    return {"status": "idle", "message": message, "detail": detail, "ask": None, "hold": False}


RID = re.compile(r"^[a-f0-9]{8,16}$")


def scanner_check_file() -> Path:
    """The Kalshi scanner's latest forecast-check chances: data\\check_now.json in the scanner's folder (from
    Chief's roster, the one place the HQ keeps it), written by its paper desk after each weather feed."""
    try:
        f = json.loads(ROSTER.read_text(encoding="utf-8"))["projects"]["scanner"]["folder"]
    except (OSError, ValueError, KeyError, TypeError):
        f = "~/my-scanner"
    return Path(os.path.expandvars(str(f))).expanduser() / "data" / "check_now.json"


def check_chance(ticker: str, path=None, now: float | None = None) -> float | None:
    """The forecast check's chance (0 to 1) that this Kalshi range comes true, from the scanner's latest reading.
    None when the scanner has none for it, or the reading is more than 6 hours old."""
    try:
        data = json.loads(Path(path or scanner_check_file()).read_text(encoding="utf-8"))
        read = datetime.fromisoformat(str(data["updated"]).replace("Z", "+00:00")).timestamp()
        if not -300 <= (time.time() if now is None else now) - read <= CHECK_MAX_AGE_SEC:
            return None
        for r in data.get("rows") or []:
            if str(r.get("ticker", "")).upper() == ticker:
                chance = float(r["chance"])
                return chance if 0 <= chance <= 1 else None
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        pass
    return None


def log_bet(data: dict, path=None, check=None) -> dict:
    """Log a Kalshi bet you placed (from the HQ's Money tab): system "kalshi", the ticker in the market name
    so it settles by itself, and an id so pressing the button twice logs it once. Logging only: it never bets.
    The scanner's forecast-check chance for the side you took goes in as the bet's model chance when it has one."""
    if Ledger is None:
        return {"ok": False, "error": "pnl-ledger isn't installed for this Python."}
    if not isinstance(data, dict):
        return {"ok": False, "error": "Unknown request."}
    m = TICKER.search(str(data.get("ticker", "")).upper())
    side = str(data.get("side", "")).lower()
    try:
        price, contracts, fee = int(data.get("price")), int(data.get("contracts")), int(data.get("fee") or 0)
    except (TypeError, ValueError):
        return {"ok": False, "error": "Price, contracts and fee must be whole numbers."}
    rid = str(data.get("rid", ""))
    if not m:
        return {"ok": False, "error": "That isn't a Kalshi ticker (like KXHIGHNY-26DEC17-B45.5)."}
    if side not in ("yes", "no") or not 1 <= price <= 99 or not 1 <= contracts <= 100_000 or not 0 <= fee <= 100_000 or not RID.match(rid):
        return {"ok": False, "error": "Check the side, price (1 to 99 cents), contracts and fee."}
    clean = lambda v, n: re.sub(r"[\x00-\x1f]", " ", str(v or "")).strip()[:n]  # noqa: E731
    ticker, label, note = m.group(1), clean(data.get("label"), 100), clean(data.get("note"), 100)
    market = f"{label} ({ticker})" if label and ticker not in label.upper() else (label or ticker)
    stake_cents = price * contracts
    chance = check_chance(ticker, check)
    model = None if chance is None else round(chance if side == "yes" else 1 - chance, 4)
    try:
        with Ledger(path or default_db_path()) as led:
            bet_id = led.bet("kalshi", market, stake_cents / 100, price=price / 100, side=side, fee=fee / 100,
                             model_prob=model, ref=f"hq-{rid}", note=note or None)
    except (ValueError, OSError) as exc:
        return {"ok": False, "error": f"The ledger didn't take it: {exc}"[:300]}
    said = "" if model is None else f" The scanner's forecast check gives {side.upper()} {model:.0%}; you paid {price}\u00a2."
    return {"ok": True, "note": f"Logged bet #{bet_id}: {usd(stake_cents, False)} on {side.upper()} at {price}\u00a2 ({contracts} contracts). "
                                f"It settles by itself when Kalshi grades {ticker}.{said}"}


# Seconds between checks while running as the loop (autostart.ps1). The check-in then says when
# the next one is due, so the office can flag this bot if it stops. 0 for one-off runs.
LOOP_EVERY = 0


def _next_run() -> float | None:
    return time.time() + LOOP_EVERY if LOOP_EVERY else None


def run_once(now: datetime | None = None, *, quiet: bool = False, fetch=kalshi_market, send=_post) -> bool:
    now = now or datetime.now().astimezone()
    if Ledger is None:
        msg = "Can't find pnl-ledger. Install it (py -m pip install -e %USERPROFILE%\\pnl-ledger) or set PNL_LEDGER_SRC."
        checkin(NAME, "error", group=GROUP, message=msg[:140], schedule=SCHEDULE, next_run=_next_run())
        print(msg, file=sys.stderr)
        return False
    path = default_db_path()
    if not path.is_file():
        msg = f"No ledger at {path}. Log something with the pnl command, or set PNL_LEDGER_DB."
        checkin(NAME, "error", group=GROUP, message=msg[:140], schedule=SCHEDULE, next_run=_next_run())
        print(msg, file=sys.stderr)
        return False
    with Ledger(path) as led:
        settled, problems = settle_kalshi(led, fetch)
        kept = backup_ledger(path, now)  # after settling, so today's copy has what was just graded
        if not kept["ok"]:  # an ERROR line: if it keeps failing, Log watch tells you
            print(f"{time.strftime('%Y-%m-%d %H:%M:%S')} ERROR ledger backup failed: {kept['error']}", flush=True)
        data = payload(led, now)
        p = plan(data, led.open_bets(), settled, problems + [backup_note(kept)], now)
    sent = send("/api/checkin?type=money", data, 15)
    checkin(NAME, p["status"], group=GROUP, message=p["message"], detail=p["detail"], ask=p["ask"], hold=p["hold"],
            schedule=SCHEDULE, next_run=_next_run(), log=bool(settled) or p["status"] != "idle")
    if not quiet:
        print(f"{p['status']}: {p['message']}")
        if p["detail"]:
            print("  " + p["detail"].replace("\n", "\n  "))
        for s in data["systems"]:
            print(f"  {s['name']:16} month {usd(s['month']['net']):>10}   all time {usd(s['all']['net']):>10}")
        print("Sent to the Money tab." if sent else "Not sent: set HQ_URL and HQ_TOKEN to see it in the HQ.")
    return True


def main(argv: list[str]) -> int:
    if "--once" in argv:
        return 0 if run_once() else 1
    global LOOP_EVERY
    LOOP_EVERY = EVERY_SEC
    while True:
        try:
            run_once(quiet=True)
        except Exception as exc:  # keep going; the next hour may work
            print(f"{time.strftime('%Y-%m-%d %H:%M:%S')} money check failed: {type(exc).__name__}: {exc}", flush=True)
            checkin(NAME, "error", group=GROUP, message=f"Money check failed: {exc}"[:140], schedule=SCHEDULE, next_run=_next_run())
        time.sleep(EVERY_SEC)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
