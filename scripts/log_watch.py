"""Log watch: a desk that goes amber when a bot keeps logging the same error.

A bot can report "idle" every minute while its log fills with one error. For four days in December 2026 the
Kalshi scanner dropped Chicago from every scan and nothing in the HQ showed it: the error only went to the log.
This reads the tail of every bot's log on this PC and waits on you when one error keeps repeating.

    python scripts/log_watch.py          # keep watching (autostart.ps1 runs it this way, every 10 minutes)
    python scripts/log_watch.py --once   # one pass, check in, and print what it found
    python scripts/log_watch.py --print  # one pass, print only: nothing is sent

Which logs: each bot in chief/roster.json (its "log"), and any other logs/*.log, when the file changed in the
last day, so a PC watches only the bots that run on it. It only reads them.

An error line is a logging line marked ERROR or CRITICAL, or the last line of a traceback ("ValueError: ...").
Two lines are the same error when they match once addresses and numbers are taken out. An error is repeating
when it shows up at least MIN_REPEATS times in the last day and is still going: the newest within the last
hour, or within two and a half of its usual gaps for a bot that runs less often than that.

The desk is named for this PC ("Log watch (office-pc)"), so two PCs that each run bots don't overwrite each
other. It waits on you (amber, a phone alert at most every three hours) until you click Mark seen. It comes
back when the set of errors changes and goes idle by itself once they stop. It never restarts or changes a bot.
"""
from __future__ import annotations

import json
import platform
import re
import sys
import time
from datetime import datetime
from pathlib import Path
from statistics import median

from agent_hq import checkin

try:  # the same masking the HQ's Read log uses, so a key in an error line never reaches a desk; and the desk's
    # name, which the PowerShell helper needs too (it puts Run now / Restart / Stop on the desk's card)
    from hq_shell import LOG_WATCH_DESK, hide_secrets
except Exception:  # pragma: no cover - hq_shell is next to this file
    LOG_WATCH_DESK = f"Log watch ({platform.node() or 'this PC'})"

    def hide_secrets(text: str) -> str:
        return text

HQ = Path(__file__).resolve().parent.parent
ROSTER = HQ / "chief" / "roster.json"
GROUP = "Ops"
EVERY_SEC = 10 * 60
TAIL_BYTES = 400_000      # of each log; a busy bot's last several hours
WINDOW_SEC = 24 * 3600    # how far back an error counts
MIN_REPEATS = 3
RECENT_SEC = 3600         # "still going": the newest within this...
GAPS = 2.5                # ...or within this many of the error's usual gaps, whichever is longer
ALERT_EVERY_MIN = 180
MAX_ITEMS = 10
OWN_LOG = "log-watch.log"

STAMP = re.compile(r"(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)")
LOGGED = re.compile(r"\[(?:ERROR|CRITICAL)\]|(?<![\w-])(?:ERROR|CRITICAL)(?![\w-])")
RAISED = re.compile(r"^(?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*(?:Error|Exception): ")  # a traceback's last line
URL = re.compile(r"https?://\S+")
_last = {"message": None}


def desk_name() -> str:
    return LOG_WATCH_DESK


def scrub(text: str) -> str:
    """An error line as a desk may show it: keys and tokens hidden, and an address cut to its site."""
    return hide_secrets(re.sub(r"(https?://[^/\s]+)/\S*", r"\1/...", text))


def signature(text: str) -> str:
    """What makes two error lines the same error: the line with addresses and numbers taken out."""
    s = URL.sub("<url>", text)
    s = re.sub(r"0x[0-9a-fA-F]+|\b[0-9a-f]{12,}\b", "#", s)
    s = re.sub(r"\d+(?:[.,:]\d+)*", "#", s)
    return re.sub(r"\s+", " ", s).strip()[:160]


def errors_in(text: str) -> list[tuple[float, str]]:
    """(when, message) for each error line in a log's text, oldest first. A line with no time of its own takes
    the last time seen above it (run_hidden.py stamps each start); before any time is seen, lines are skipped.
    A traceback right under a logged error is that same error, so its last line isn't counted again."""
    out, last, logged = [], None, False
    for line in text.splitlines():
        m = STAMP.search(line[:40])
        if m:
            try:
                last = datetime.strptime(f"{m[1]} {m[2]}", "%Y-%m-%d %H:%M:%S").timestamp()
            except ValueError:
                m = None
            else:
                logged = False
        if last is None:
            continue
        body = line[m.end():] if m else line
        if LOGGED.search(line):
            logged = True
        elif not (RAISED.match(line.strip()) and not logged):
            continue
        msg = re.sub(r"^[,.]\d+\s*", "", body)                                  # the stamp's milliseconds
        msg = re.sub(r"^\s*\[?(?:ERROR|CRITICAL)\]?[:\s-]*", "", msg).strip()   # the level
        if msg:
            out.append((last, scrub(msg)))
    return out


def repeating(found: list[tuple[float, str]], now: float) -> list[dict]:
    """The errors that keep repeating and are still going, most frequent first:
    [{"sig", "text" (the newest line), "count", "first", "last"}]."""
    by: dict[str, list] = {}
    for when, msg in found:
        if now - WINDOW_SEC <= when <= now + 300:
            by.setdefault(signature(msg), []).append((when, msg))
    out = []
    for sig, hits in by.items():
        if len(hits) < MIN_REPEATS:
            continue
        times = [w for w, _ in hits]
        gaps = [b - a for a, b in zip(times, times[1:]) if b > a]
        still = max(RECENT_SEC, GAPS * median(gaps)) if gaps else RECENT_SEC
        if now - times[-1] <= still:
            out.append({"sig": sig, "text": hits[-1][1], "count": len(hits), "first": times[0], "last": times[-1]})
    return sorted(out, key=lambda e: (-e["count"], e["sig"]))


def _names(desks: list[str]) -> str:
    return desks[0] if len(desks) == 1 else f"{desks[0]} and {desks[1]}" if len(desks) == 2 else f"{desks[0]} and {len(desks) - 1} more"


def watched(now: float, hq: Path = HQ, home: Path | None = None) -> dict[Path, str]:
    """{log file: whose it is}: every roster bot's log, and any other logs/*.log, that changed in the last day."""
    home = home or Path.home()
    desks: dict[Path, list[str]] = {}
    try:
        bots = json.loads((hq / "chief" / "roster.json").read_text(encoding="utf-8")).get("bots") or {}
    except (OSError, ValueError):
        bots = {}
    for desk, bot in bots.items():
        log = str((bot or {}).get("log") or "")
        if log:
            path = home / log[2:] if log.startswith("~/") else Path(log) if Path(log).is_absolute() else hq / log
            desks.setdefault(path, []).append(desk)
    logs = hq / "logs"
    for f in sorted(logs.glob("*.log")) if logs.is_dir() else []:
        desks.setdefault(f, [f.stem])
    out = {}
    for path, names in desks.items():
        try:
            fresh = path.name != OWN_LOG and now - path.stat().st_mtime <= WINDOW_SEC
        except OSError:
            continue
        if fresh:
            out[path] = _names(names)
    return out


def tail(path: Path, size: int = TAIL_BYTES) -> str:
    with open(path, "rb") as f:
        f.seek(0, 2)
        f.seek(max(0, f.tell() - size))
        return f.read().decode("utf-8", "replace")


def scan(now: float, hq: Path = HQ, home: Path | None = None) -> tuple[list, int]:
    """([(whose log, error)], how many logs were read)."""
    flagged, logs = [], watched(now, hq, home)
    for path, name in logs.items():
        try:
            text = tail(path)
        except OSError:
            continue
        flagged += [(name, e) for e in repeating(errors_in(text), now)]
    return flagged, len(logs)


def clock(when: float, now: float) -> str:
    t, n = time.localtime(when), time.localtime(now)
    hour = time.strftime("%I:%M %p", t).lstrip("0")
    return hour if (t.tm_year, t.tm_yday) == (n.tm_year, n.tm_yday) else f"{time.strftime('%a', t)} {hour}"


def plan(flagged: list, checked: int, now: float) -> dict:
    """What the desk says. The message holds only what stays put while the same errors repeat, so Mark seen
    keeps it quiet until the set of errors changes; the counts and times are in the list."""
    logs = f"{checked} log{'' if checked == 1 else 's'}"
    if not flagged:
        return {"status": "idle", "message": f"No bot is repeating an error ({logs} checked)", "ask": None,
                "detail": "Reads the end of each bot's log every 10 minutes. It only reads."}
    bots = list(dict.fromkeys(name for name, _ in flagged))
    if len(bots) == 1 and len(flagged) == 1:
        message = f"{bots[0]}: one error keeps repeating in the log: {flagged[0][1]['sig']}"
    elif len(bots) == 1:
        message = f"{bots[0]}: {len(flagged)} errors keep repeating in the log"
    else:
        message = f"{len(flagged)} errors keep repeating in {len(bots)} logs: {'; '.join(bots)}"
    items = [{"t": f"{name}: {e['text']}"[:140],
              "s": f"{e['count']} times since {clock(e['first'], now)}, last at {clock(e['last'], now)}"}
             for name, e in flagged[:MAX_ITEMS]]
    ask = {"do": "Press Read log on that bot's card to see it, then fix or restart the bot. Mark seen quiets this "
                 "until the errors change; it clears by itself once they stop.", "items": items}
    if len(flagged) > MAX_ITEMS:
        ask["more"] = len(flagged) - MAX_ITEMS
    return {"status": "needs_approval", "message": message[:140], "ask": ask,
            "detail": f"From the end of {logs} on this PC. The bot's own desk can still say idle: it reported fine "
                      "while logging these."}


def run_once(now: float | None = None, hq: Path = HQ, home: Path | None = None, post=checkin, every: float = 0) -> dict:
    now = time.time() if now is None else now
    flagged, checked = scan(now, hq, home)
    p = plan(flagged, checked, now)
    waiting = p["status"] == "needs_approval"
    post(desk_name(), p["status"], group=GROUP, system="Python", message=p["message"], detail=p["detail"],
         log=p["message"] != _last["message"], hold=waiting, ask=p["ask"], alert_every_min=ALERT_EVERY_MIN,
         next_run=now + every + 120 if every else None, schedule="Every 10 minutes" if every else "")
    _last["message"] = p["message"]
    return {**p, "flagged": flagged, "checked": checked}


def main(argv: list[str]) -> int:
    if "--print" in argv or "--once" in argv:
        now = time.time()
        out = run_once(now) if "--once" in argv else {**plan(*scan(now), now), "flagged": scan(now)[0]}
        print(f"{out['status']}: {out['message']}")
        for item in (out["ask"] or {}).get("items", []):
            print(f"  {item['t']}\n    {item['s']}")
        return 0
    while True:
        try:
            run_once(every=EVERY_SEC)
        except Exception as exc:  # one unreadable log must not stop the watch
            print(f"log watch: {type(exc).__name__}: {exc}", file=sys.stderr)
        time.sleep(EVERY_SEC)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
