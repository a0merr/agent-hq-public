"""Project boards for Agent HQ's rooms, built from each project's own files (read only).

    python scripts\\boards.py --print    build every board and print it; nothing is sent
    python scripts\\boards.py --once     build them and send the ones that changed
    python scripts\\boards.py            the same now, then every 30 minutes (autostart.ps1 runs it this way)

A board is the screen on a room's back wall: a headline, up to four numbers, a progress bar and a ticker.
GoodPicks sends its own (goodpicks\\scripts\\hq_board.py) and the Inbox bot sends the Acme Media
inbox one; this script sends the rest:

    career    Career room: applications drafted and waiting for you, applied, the next deadline, and
              Job Hunter's last run (ai-job-search's job_search_tracker.csv, logs\\bot-job-hunter.log)
    trading   Trading room: the Kalshi scanner's forecast check as its dashboard uses it, buying NO on long shots:
              today's picks and their record, paper until 50 are graded (price-scanner's data\\check_history.json
              and data\\morning\\)
    plot      Acme Media room: My Channel's episodes and where each one stands (its episodes\\)

It only reads those folders (from chief\\roster.json: projects career, scanner and plot). It never applies,
trades, uploads or changes a file there. A board is sent when it changes, and at least every 2 hours so its
"updated" time stays true.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import sys
import time
from datetime import date, datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from agent_hq import post_board  # noqa: E402
import job_deadlines as jd  # noqa: E402

HQ = Path(__file__).resolve().parent.parent
ROSTER = HQ / "chief" / "roster.json"
STATE = HQ / "logs" / "boards.json"
HUNTER_LOG = HQ / "logs" / "bot-job-hunter.log"
HUNTER_LASTRUN = HQ / "logs" / "bot-job-hunter.lastrun"
EVERY_SEC = 30 * 60
RESEND_SEC = 2 * 3600
REPORT = re.compile(r"^\s*\**\s*HQ-REPORT:\s*(review|done|error)\s*\|\s*(.+?)\s*\**\s*$", re.I | re.M)


def folder(project: str, default: str) -> Path:
    """A project's folder from Chief's roster (the one place the HQ keeps them), else the default."""
    try:
        f = json.loads(ROSTER.read_text(encoding="utf-8"))["projects"][project]["folder"]
    except (OSError, ValueError, KeyError, TypeError):
        f = default
    return Path(os.path.expanduser(f))


def day_label(d: date) -> str:
    return f"{d:%b} {d.day}"


def cents(x: float) -> str:
    return f"{x * 100:+.1f}\u00a2"


# ---------- Career ----------

def hunter_last(log: Path = HUNTER_LOG, lastrun: Path = HUNTER_LASTRUN) -> dict | None:
    """Job Hunter's last report line ({kind, text, at}) from its log, or None before its first run."""
    try:
        text = log.read_text(encoding="utf-8", errors="replace")[-200_000:]
    except OSError:
        return None
    hits = REPORT.findall(text)
    if not hits:
        return None
    kind, msg = hits[-1]
    try:
        at = float(lastrun.read_text().strip())
    except (OSError, ValueError):
        at = None
    m = re.match(r"(\d+) new match", msg)
    return {"kind": kind.lower(), "text": msg, "at": at, "new": int(m.group(1)) if m else None}


def career_board(rows: list[dict], today: date, hunter: dict | None = None) -> dict:
    todo = [r for r in rows if r.get("status", "").lower() in jd.TO_SUBMIT]
    applied = [r for r in rows if r.get("status", "").lower() == "applied"]
    for r in todo:
        r["_due"] = jd.parse_day(r.get("deadline", ""))
    upcoming = sorted((r for r in todo if r["_due"] and r["_due"] >= today), key=lambda r: r["_due"])
    nxt = upcoming[0] if upcoming else None
    days = (nxt["_due"] - today).days if nxt else None
    tiles = [
        {"label": "To submit", "value": str(len(todo)), "tone": "warn" if todo else "good"},
        {"label": "Applied", "value": str(len(applied)), "tone": "good" if applied else "plain"},
        {"label": "Next deadline", "value": f"{day_label(nxt['_due'])}, {nxt['company']}"[:28] if nxt else "none set",
         "tone": "bad" if days is not None and days <= 3 else "warn" if days is not None and days <= 7 else "plain"},
        {"label": "Job Hunter found", "value": f"{hunter['new']} new" if hunter and hunter["new"] is not None
         else (hunter["kind"] if hunter else "not yet"), "tone": "bad" if hunter and hunter["kind"] == "error" else "plain"},
    ]
    if todo:
        headline = f"{len(todo)} drafted, waiting for you to submit"
        if nxt:
            headline += f"; {nxt['company']} closes {jd.when(nxt['_due'], today)}"
    else:
        headline = "Nothing drafted is waiting for you"
    headline += f" \u00b7 {len(applied)} applied"
    order = sorted(todo, key=lambda r: (r["_due"] is None, r["_due"] or today, -int(r.get("fit_rating") or 0)))
    lines = [{"t": f"Submit: {r.get('company', '')}, {r.get('role', '')}"
                   + (f" (closes {jd.when(r['_due'], today)})" if r["_due"] else ""),
              "tone": "bad" if r["_due"] and (r["_due"] - today).days <= 3 else "warn"} for r in order[:8]]
    if hunter:
        when = f" {day_label(datetime.fromtimestamp(hunter['at']).date())}" if hunter.get("at") else ""
        lines.append({"t": f"Job Hunter{when}: {hunter['text']}", "tone": "bad" if hunter["kind"] == "error" else "plain"})
    return {"title": "Career", "room": "Career", "desk": jd.NAME, "headline": headline, "tiles": tiles, "lines": lines}


# ---------- Trading: the Kalshi scanner's forecast check ----------

def taker_fee(q: float) -> float:
    """Kalshi's taker fee on one contract at price q, as the scanner works it out (track_record._taker)."""
    return math.ceil((0.07 * q * (1 - q)) / 0.0001 - 1e-9) * 0.0001


def buy_no_result(row: dict) -> float:
    """What one NO contract bought at the morning's price (1 - YES bid) made, after the taker fee, no broker fee."""
    no_now = 1 - float(row.get("yes_bid") or 0)
    return (1 - int(row["came_true"])) - no_now - taker_fee(no_now)


PAPER_PICKS = 50  # graded long-shot buy-NO picks before the record says much (the dashboard uses the same bar)


def trading_board(history: list[dict], morning: dict | None, today: date) -> dict:
    """The Kalshi scanner's forecast check as its dashboard uses it: buy NO on long shots (YES ask 10 cents or less,
    with a bid) that the forecast says are even less likely. Its record covers those picks only; the verdicts on
    other ranges aren't recommendations and lost money (70 of them by Dec 19, -3 cents a contract)."""
    shots = [r for r in history if r.get("long_shot")]
    settled = [r for r in shots if r.get("verdict") == "Buy now" and r.get("came_true") in (0, 1)]
    won = sum(1 for r in settled if r["came_true"] == 0)
    net = sum(buy_no_result(r) for r in settled)
    per = net / len(settled) if settled else 0.0
    days = len({r.get("date") for r in history})
    live = len(settled) >= PAPER_PICKS and net > 0
    today_rows = [r for r in (morning or {}).get("rows", []) if r.get("long_shot")]
    picks = [r for r in today_rows if r.get("verdict") == "Buy now"]
    limits = [r for r in today_rows if str(r.get("verdict", "")).startswith("Limit at")]
    # who priced every range better, the forecast or the market (mean squared error)
    graded = [r for r in history if r.get("came_true") in (0, 1) and r.get("forecast_chance") is not None
              and r.get("market_chance") is not None]
    err = lambda key: sum((float(r[key]) - r["came_true"]) ** 2 for r in graded) / len(graded)  # noqa: E731
    tiles = [
        {"label": "Buy NO today", "value": str(len(picks)) if morning else "not read yet", "tone": "plain"},
        {"label": "Long-shot record", "value": f"{won}-{len(settled) - won}" if settled else "none yet", "tone": "plain"},
        {"label": "Per contract", "value": cents(per) if settled else "-", "tone": "good" if per > 0 else "bad" if per < 0 else "plain"},
        {"label": "Graded picks", "value": f"{len(settled)} of {PAPER_PICKS}" if not live else str(len(settled)),
         "tone": "good" if live else "warn"},
    ]
    if settled:
        headline = f"Long-shot buy-NO: won {won} of {len(settled)}, {cents(per)} a contract after Kalshi's fee"
        if not live:
            headline += " (paper)"
    else:
        headline = "Forecast check: no graded long-shot picks yet (paper)"

    def pick_line(r: dict, how: str) -> str:
        return (f"{how} {r.get('city', '')} {r.get('outcome', '')}: forecast "
                f"{float(r.get('forecast_chance') or 0):.0%}, priced {float(r.get('market_chance') or 0):.0%}")

    tag = "" if live else " (paper)"
    lines = [{"t": pick_line(r, f"Today{tag}: NO on") + f", NO at {round((1 - float(r.get('yes_bid') or 0)) * 100)}\u00a2",
              "tone": "plain"}
             for r in sorted(picks, key=lambda r: float(r.get("forecast_chance") or 0) - float(r.get("market_chance") or 0))[:6]]
    lines += [{"t": pick_line(r, f"Today{tag}: {r['verdict']} for NO on"), "tone": "plain"} for r in limits[:3]]
    if not morning:
        lines.append({"t": f"Today's check ({day_label(today)}) is read between 10 AM and 1 PM", "tone": "plain"})
    elif not picks and not limits:
        lines.append({"t": f"Today's check ({day_label(today)}): no long shot worth buying NO on", "tone": "plain"})
    if not live:
        lines.append({"t": f"Paper: {len(settled)} graded picks over {days} days. One long shot hitting wipes out dozens "
                           f"of wins, so the record means little before {PAPER_PICKS}.", "tone": "warn"})
    if graded:
        fc, mk = err("forecast_chance"), err("market_chance")
        lines.append({"t": f"Across all {len(graded)} ranges the {'market' if mk < fc else 'forecast'} priced better "
                           f"(error {min(fc, mk):.3f} vs {max(fc, mk):.3f})", "tone": "plain"})
    lines.append({"t": "NO bought at the morning's price after Kalshi's fee, before any broker fee. The scanner never "
                       "trades: it says where to look.", "tone": "plain"})
    return {"title": "Kalshi scanner", "room": "Trading", "desk": "Price scanner", "headline": headline,
            "tiles": tiles, "lines": lines}


def load_trading(root: Path, today: date) -> tuple[list[dict], dict | None]:
    data = root / "data"
    try:
        history = json.loads((data / "check_history.json").read_text(encoding="utf-8")).get("rows", [])
    except (OSError, ValueError, AttributeError):
        history = []
    try:
        morning = json.loads((data / "morning" / f"{today.isoformat()}.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        morning = None
    return history, morning


# ---------- Acme Media: My Channel ----------

STAGES = ["script written", "narration made", "pictures picked", "video made, watch it before upload", "uploaded privately"]


def front_matter(text: str) -> dict:
    m = re.match(r"^---\s*\n(.*?)\n---", text, re.S)
    out = {}
    for line in (m.group(1).splitlines() if m else []):
        k, _, v = line.partition(":")
        if v:
            out[k.strip()] = v.strip().strip('"')
    return out


def episodes(root: Path) -> list[dict]:
    """Each episode folder with a script: its number, title and stage (1 to 5)."""
    out = []
    eps = root / "episodes"
    for ep in sorted(eps.iterdir()) if eps.is_dir() else []:
        script = ep / "script.md"
        if not script.is_file():
            continue
        fm = front_matter(script.read_text(encoding="utf-8", errors="replace"))
        try:
            state = json.loads((ep / "state.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            state = {}
        voice = ep / "build" / "voice"
        stage = 1
        if (ep / "build" / "audio.m4a").exists() or (voice.is_dir() and any(voice.iterdir())):
            stage = 2
        if (ep / "build" / "visuals.json").exists():
            stage = 3
        if (ep / "out" / "final.mp4").exists():
            stage = 4
        if state.get("video_id"):
            stage = 5
        try:
            num = int(fm.get("episode", ""))
        except ValueError:
            num = None
        out.append({"folder": ep.name, "episode": num, "title": fm.get("title") or ep.name, "stage": stage,
                    "test": "not for upload" in fm.get("description", "").lower()})
    return out


def plot_board(eps: list[dict]) -> dict:
    label = lambda e: f"Ep {e['episode']} {e['title']}" if e["episode"] is not None else e["title"]  # noqa: E731
    made = [e for e in eps if e["stage"] >= 4]
    up = [e for e in eps if e["stage"] == 5]
    waiting = [e for e in eps if e["stage"] == 4]
    going = sorted((e for e in eps if e["stage"] < 5), key=lambda e: (e["episode"] is None, -(e["episode"] or 0)))
    focus = going[0] if going else (eps[-1] if eps else None)
    tiles = [
        {"label": "Episodes", "value": str(len(eps)), "tone": "plain"},
        {"label": "Made", "value": str(len(made)), "tone": "plain"},
        {"label": "Uploaded", "value": str(len(up)), "tone": "good" if up else "plain"},
        {"label": "Waiting on you", "value": ", ".join(f"Ep {e['episode']}" for e in waiting)[:28] or "nothing",
         "tone": "warn" if waiting else "plain"},
    ]
    if not eps:
        headline = "No episodes yet: python -m plot new ep01-... to start one"
    elif going:
        headline = f"{label(focus)}: {STAGES[focus['stage'] - 1]}"
    else:
        headline = f"All {len(eps)} episodes uploaded"
    lines = [{"t": f"{label(e)}: {STAGES[e['stage'] - 1]}" + (" (a test)" if e["test"] else ""),
              "tone": "warn" if e["stage"] == 4 else "good" if e["stage"] == 5 else "plain"}
             for e in sorted(eps, key=lambda e: (e["episode"] is None, -(e["episode"] or 0)))[:8]]
    board = {"title": "My Channel", "room": "Acme Media", "desk": "My Channel", "headline": headline,
             "tiles": tiles, "lines": lines}
    if focus:
        board["progress"] = {"label": f"Ep {focus['episode']}" if focus["episode"] is not None else focus["title"],
                             "done": focus["stage"], "of": len(STAGES)}
    return board


# ---------- building and sending ----------

def build_all(today: date | None = None) -> dict:
    """Every board this script makes, by key. A project whose files can't be read is left out."""
    today = today or date.today()
    boards = {}
    tracker = jd.tracker_path()
    if tracker.is_file():
        boards["career"] = career_board(jd.load(tracker), today, hunter_last())
    scanner = folder("scanner", "~/my-scanner")
    if (scanner / "data").is_dir():
        boards["trading"] = trading_board(*load_trading(scanner, today), today)
    plot = folder("plot", "~/Documents/my-channel")
    if (plot / "episodes").is_dir():
        boards["plot"] = plot_board(episodes(plot))
    return boards


def send(boards: dict, now: float | None = None, state_path: Path = STATE, post=post_board) -> list[str]:
    """Send the boards that changed (or haven't gone out for RESEND_SEC). Returns the keys sent."""
    now = now or time.time()
    try:
        state = json.loads(state_path.read_text())
    except (OSError, ValueError):
        state = {}
    sent = []
    for key, board in boards.items():
        digest = hashlib.sha1(json.dumps(board, sort_keys=True).encode("utf-8")).hexdigest()
        last = state.get(key) or {}
        if last.get("hash") == digest and now - float(last.get("at") or 0) < RESEND_SEC:
            continue
        if post(key, {**board, "updated": int(now * 1000)}):
            state[key] = {"hash": digest, "at": now}
            sent.append(key)
    try:
        state_path.parent.mkdir(parents=True, exist_ok=True)
        state_path.write_text(json.dumps(state))
    except OSError:
        pass
    return sent


def main(argv: list[str]) -> int:
    if "--print" in argv:
        print(json.dumps(build_all(), indent=2, ensure_ascii=False))
        return 0
    if "--once" in argv:
        sent = send(build_all())
        print(f"sent: {', '.join(sent) or 'nothing (no change)'}")
        return 0
    while True:
        try:
            send(build_all())
        except Exception as exc:  # a bad file in one project must not stop the loop
            print(f"boards: {exc}", file=sys.stderr)
        time.sleep(EVERY_SEC)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
