"""The Money tab and desk in Agent HQ, from your P&L ledger (pnl-ledger).

Every hour it:
  1. settles open Kalshi bets in the ledger once Kalshi has settled their market (the bet's market
     or ref has to hold the ticker, like KXHIGHNY-26DEC17-B44.5)
  2. sends the HQ's Money tab a summary: this month and all time for each system, the betting
     record, open bets and recent bets
It only reads Kalshi's public market data and writes results into your own ledger. It never places,
changes or cancels a bet.

    python scripts\\money.py --once     settle and send now, and print the summary
    python scripts\\money.py            every hour (autostart.ps1 runs it this way)

Log bets with the ledger's command, e.g.
    pnl bet kalshi KXHIGHNY-26DEC17-B44.5 10 --price 0.90 --side no --ref ny-1217
(or in the Kalshi dashboard; those get copied into the ledger during the daily pick).

Settings: PNL_LEDGER_DB (the ledger; default %USERPROFILE%\\.pnl_ledger\\ledger.db),
PNL_LEDGER_SRC (where pnl-ledger's code is, if it isn't installed; default %USERPROFILE%\\pnl-ledger).
"""
from __future__ import annotations

import json
import os
import re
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
    return {"system": b["system"], "market": b["market"], "side": b["side"] or "", "price": round(b["price"], 4),
            "stake": b["stake_cents"], "status": b["status"], "pnl": pnl,
            "date": str((b["settled_ts"] if b["status"] != "open" else b["ts"]) or "")[:10]}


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


def log_bet(data: dict, path=None) -> dict:
    """Log a Kalshi bet you placed (from the HQ's Money tab): system "kalshi", the ticker in the market name
    so it settles by itself, and an id so pressing the button twice logs it once. Logging only: it never bets."""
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
    try:
        with Ledger(path or default_db_path()) as led:
            bet_id = led.bet("kalshi", market, stake_cents / 100, price=price / 100, side=side, fee=fee / 100,
                             ref=f"hq-{rid}", note=note or None)
    except (ValueError, OSError) as exc:
        return {"ok": False, "error": f"The ledger didn't take it: {exc}"[:300]}
    return {"ok": True, "note": f"Logged bet #{bet_id}: {usd(stake_cents, False)} on {side.upper()} at {price}\u00a2 ({contracts} contracts). "
                                f"It settles by itself when Kalshi grades {ticker}."}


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
        data = payload(led, now)
        p = plan(data, led.open_bets(), settled, problems, now)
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
