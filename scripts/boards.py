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
    deadlines Career room: every dated thing coming up, soonest first: chief\\deadlines.json (the owner's dates,
              or ones Chief adds when he asks) plus each application in the job tracker with a deadline. Its
              Deadlines desk waits on you (a phone alert) when one of those dates is 2 days away or less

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
from agent_hq import checkin, post_board  # noqa: E402
import job_deadlines as jd  # noqa: E402

HQ = Path(__file__).resolve().parent.parent
ROSTER = HQ / "chief" / "roster.json"
STATE = HQ / "logs" / "boards.json"
HUNTER_LOG = HQ / "logs" / "bot-job-hunter.log"
HUNTER_LASTRUN = HQ / "logs" / "bot-job-hunter.lastrun"
DEADLINES = HQ / "chief" / "deadlines.json"
DEADLINE_LINES = 10
DESK = "Deadlines"   # the desk the Deadlines board opens; it waits on you (a phone alert) as a deadline comes close
ALERT_DAYS = 2       # due today, tomorrow or the day after: waiting on you, one alert a day as the message counts down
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


# ---------- Deadlines: every dated thing coming up (Dec 20 2026) ----------

def load_deadlines(path: Path = DEADLINES) -> list[dict]:
    """chief/deadlines.json's items: {"what", "due": "YYYY-MM-DD", "kind": "deadline" or "date", "done": true}.
    A "date" (a milestone, an event) is shown but never counts as due or overdue. [] when there's no file."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    items = data.get("items") if isinstance(data, dict) else data
    return [i for i in items or [] if isinstance(i, dict) and str(i.get("what") or "").strip()]


def deadline_entries(items: list[dict], rows: list[dict]) -> list[dict]:
    """deadlines.json's open items plus applications still to submit that have a deadline, soonest first."""
    entries = []
    for i in items:
        due, what = jd.parse_day(str(i.get("due") or "")), str(i.get("what") or "").strip()
        if due and what and not i.get("done"):
            entries.append({"what": what, "due": due, "date": i.get("kind") == "date", "app": False})
    for r in rows:  # applications still to submit that have a deadline (the Career board lists the rest)
        due = jd.parse_day(r.get("deadline", ""))
        if due and r.get("status", "").lower() in jd.TO_SUBMIT:
            entries.append({"what": f"Apply: {r.get('company', '')}, {r.get('role', '')}", "due": due, "date": False, "app": True})
    return sorted(entries, key=lambda e: (e["due"], e["date"]))


def deadline_desk(items: list[dict], rows: list[dict], today: date) -> dict:
    """The Deadlines desk: waiting on you when a deadline is ALERT_DAYS days away or less (your phone gets an alert,
    and again each day as "in 2 days" becomes "tomorrow" and "today"), otherwise idle with the next one. Application
    deadlines are left to the Applications desk, which already warns a week ahead."""
    ahead = [e for e in deadline_entries(items, rows) if not e["date"] and e["due"] >= today]
    soon = [e for e in ahead if not e["app"] and (e["due"] - today).days <= ALERT_DAYS]

    def due_in(e) -> str:
        days = (e["due"] - today).days
        return "today" if days == 0 else "tomorrow" if days == 1 else f"in {days} days"

    if soon:
        first = soon[0]
        more = f" (and {len(soon) - 1} more)" if len(soon) > 1 else ""
        return {"status": "needs_approval", "message": f"{first['what']} is due {due_in(first)}{more}"[:140],
                "ask": {"do": "Finish it, then tell Chief it's done (or set \"done\": true on it in chief\\deadlines.json).",
                        "items": [{"t": e["what"][:120], "s": f"Due {jd.when(e['due'], today)}"} for e in soon[:25]]}}
    nxt = ahead[0] if ahead else None
    return {"status": "idle", "message": (f"Next: {nxt['what']}, {jd.when(nxt['due'], today)}" if nxt else "No deadlines ahead")[:140],
            "ask": None}


def send_desk(desk: dict, now: float | None = None, state_path: Path = STATE, post=checkin, every: float = 0) -> bool:
    """Check the Deadlines desk in. A terminal line only when its message changes (this runs every 30 minutes).
    every: seconds to the next check-in, so Agent HQ flags the boards loop if it stops (0 for one-off runs)."""
    now = now or time.time()
    try:
        state = json.loads(state_path.read_text())
    except (OSError, ValueError):
        state = {}
    changed = state.get("desk", {}).get("message") != desk["message"]
    ok = post(DESK, desk["status"], group="Career", system="Python", message=desk["message"], log=changed,
              hold=desk["status"] == "needs_approval", ask=desk["ask"],
              next_run=now + every if every else None, schedule="Every 30 minutes" if every else "")
    if ok:
        state["desk"] = {"message": desk["message"], "at": now}
        try:
            state_path.parent.mkdir(parents=True, exist_ok=True)
            state_path.write_text(json.dumps(state))
        except OSError:
            pass
    return ok


def deadlines_board(items: list[dict], rows: list[dict], today: date) -> dict:
    entries = deadline_entries(items, rows)
    overdue = [e for e in entries if e["due"] < today and not e["date"]]
    ahead = [e for e in entries if e["due"] >= today]
    due_ahead = [e for e in ahead if not e["date"]]
    nxt = due_ahead[0] if due_ahead else None

    def left(e) -> int:
        return (e["due"] - today).days

    def within(n: int) -> int:
        return sum(left(e) <= n for e in due_ahead)

    def tone(e) -> str:
        if e["due"] < today:
            return "bad"
        if e["date"]:
            return "plain"
        return "bad" if left(e) <= 3 else "warn" if left(e) <= 7 else "plain"

    def label(e) -> str:
        if e["due"] < today:
            return f"OVERDUE {day_label(e['due'])}"
        return f"{day_label(e['due'])} (today)" if left(e) == 0 else f"{day_label(e['due'])} (in {left(e)}d)"

    if nxt:
        headline = f"Next: {nxt['what']}, {jd.when(nxt['due'], today)}"
    else:
        headline = "No deadlines ahead" if entries else "No dates yet: add them to chief\\deadlines.json"
    if overdue:
        headline = f"{len(overdue)} overdue \u00b7 " + headline
    tiles = [
        # a day count, not "Jan 11 (in 22d)", which the wall screen's tile cuts off: the headline has the date
        {"label": "Next deadline", "value": ("today" if left(nxt) == 0 else "1 day" if left(nxt) == 1 else f"{left(nxt)} days") if nxt else "none",
         "tone": tone(nxt) if nxt else "good"},
        {"label": "Due in 7 days", "value": str(within(7)), "tone": "warn" if within(7) else "good"},
        {"label": "Due in 30 days", "value": str(within(30)), "tone": "plain"},
        {"label": "Overdue", "value": str(len(overdue)), "tone": "bad" if overdue else "good"},
    ]
    lines = [{"t": f"{label(e)}: {e['what']}", "tone": tone(e)} for e in (overdue + ahead)[:DEADLINE_LINES]]
    return {"title": "Deadlines", "room": "Career", "desk": DESK, "headline": headline, "tiles": tiles, "lines": lines}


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

def _tracker_rows() -> list[dict]:
    tracker = jd.tracker_path()
    return jd.load(tracker) if tracker.is_file() else []


def build_all(today: date | None = None) -> dict:
    """Every board this script makes, by key. A project whose files can't be read is left out."""
    today = today or date.today()
    boards = {}
    tracker = jd.tracker_path()
    rows = jd.load(tracker) if tracker.is_file() else []
    if tracker.is_file():
        boards["career"] = career_board([dict(r) for r in rows], today, hunter_last())
    boards["deadlines"] = deadlines_board(load_deadlines(), rows, today)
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
        desk = deadline_desk(load_deadlines(), _tracker_rows(), date.today())
        send_desk(desk)
        print(f"sent: {', '.join(sent) or 'nothing (no change)'}; {DESK} desk: {desk['status']}: {desk['message']}")
        return 0
    while True:
        try:
            send(build_all())
            send_desk(deadline_desk(load_deadlines(), _tracker_rows(), date.today()), every=EVERY_SEC)
        except Exception as exc:  # a bad file in one project must not stop the loop
            print(f"boards: {exc}", file=sys.stderr)
        time.sleep(EVERY_SEC)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
