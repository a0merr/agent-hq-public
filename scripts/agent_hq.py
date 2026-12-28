"""Report a bot's status to Agent HQ. Standard library only; copy this file next to any bot.

Does nothing unless HQ_URL and HQ_TOKEN are set in the environment, and never raises,
so it can't break the bot it's in.

    from agent_hq import checkin, log_lines, post_report, limit_stop
    checkin("Kalshi scanner", "working", group="Trading", message="Scanning markets")
    log_lines("Kalshi scanner", ["Fetched 42 markets", {"k": "tool", "t": "GET kalshi.com/markets"}])
    post_report("Kalshi scanner", "Daily pick", open("report.md").read())

Upload a report you already have (it shows under the bot's Report button in the office):
    python scripts/agent_hq.py report "Job Hunter" job_scraper/reports/2026-12-14-1747.md

Statuses: working, needs_approval, answered, error, idle.
log_lines adds lines to the bot's terminal in the office (kinds: note, say, tool, ok, fail, ask, stop, error).
"""
from __future__ import annotations

import json
import os
import platform
import sys
import urllib.parse
import urllib.request
from pathlib import Path

STATUSES = ("working", "needs_approval", "answered", "error", "idle")
_warned = False


def _post(path: str, body: dict, timeout: float) -> bool:
    global _warned
    url = os.environ.get("HQ_URL", "").rstrip("/")
    token = os.environ.get("HQ_TOKEN", "")
    if not url or not token:
        if not _warned:
            print("agent-hq: HQ_URL or HQ_TOKEN not set, so this bot isn't reporting to Agent HQ", file=sys.stderr)
            _warned = True
        return False
    req = urllib.request.Request(
        url + path,
        data=json.dumps(body).encode(),
        method="POST",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json", "User-Agent": "agent-hq-checkin/1.0"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            return 200 <= res.status < 300
    except Exception as exc:  # never let reporting break the bot
        print(f"agent-hq: {path} failed: {exc}", file=sys.stderr)
        return False


def limit_stop(name: str, *, timeout: float = 5) -> str:
    """Why this bot should stop now, or "". Agent HQ says to stop when the desk has passed today's spending limit and
    "Stop it at the limit" is ticked on its card; the answer is the line to show (what it spent, and the limit).
    "" on any doubt (no HQ set, no answer, an HQ from before this): a limit never stops a bot by mistake."""
    if "PYTEST_CURRENT_TEST" in os.environ:
        return ""
    url = os.environ.get("HQ_URL", "").rstrip("/")
    token = os.environ.get("HQ_TOKEN", "")
    if not url or not token:
        return ""
    query = urllib.parse.urlencode({"type": "read", "what": "limit", "name": name})
    req = urllib.request.Request(
        f"{url}/api/checkin?{query}", data=b"{}", method="POST",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json", "User-Agent": "agent-hq-checkin/1.0"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            data = json.loads(res.read().decode("utf-8"))
    except Exception:  # never let a question to the HQ break the bot
        return ""
    if not isinstance(data, dict) or data.get("stop") is not True:
        return ""
    return str(data.get("reason") or "Stopped at today's spending limit.")[:300]


def log_lines(name: str, lines: list, *, timeout: float = 5) -> bool:
    """Add lines to the bot's terminal. Each line is a string or {"k": kind, "t": text}. Max 50 per call."""
    if "PYTEST_CURRENT_TEST" in os.environ or not lines:
        return False
    # through /api/checkin: the one path Cloudflare Access lets bots reach
    return _post("/api/checkin?type=log", {"name": name, "lines": list(lines)[:50]}, timeout)


def post_report(name: str, title: str, body: str, *, timeout: float = 15, summary: str = "", discord: bool = True) -> bool:
    """Upload a run's full report (Markdown) so it opens from the bot's Report button. The office keeps the last 10.
    In Discord the report goes to the bot's room. summary: a few lines posted there in place of the whole report
    (up to 1,200 characters). discord=False keeps this one out of the channel: for a report that only refreshes the
    last one. The HQ shows the whole report either way."""
    if "PYTEST_CURRENT_TEST" in os.environ or not str(body).strip():
        return False
    data = {"name": name, "title": str(title)[:140], "body": str(body)[:200_000]}
    if str(summary).strip():
        data["summary"] = str(summary).strip()[:1200]
    if not discord:
        data["discord"] = False
    return _post("/api/checkin?type=report", data, timeout)


def post_side(name: str, side: dict | None, *, timeout: float = 15) -> bool:
    """A second list on an existing desk's card, kept apart from the desk's own check-ins (Job Hunter's "New matches",
    which the Applications bot keeps). side: {"title", "items": [...], "more"} as a listing; None clears it."""
    return _post("/api/checkin?type=side", {"name": name, "list": side}, timeout)


def post_board(key: str, data: dict, *, timeout: float = 15) -> bool:
    """A project's board: the screen on its room's wall (headline, up to 4 tiles, progress, ticker lines).
    data: {title, room, desk, headline, tiles: [{label, value, tone}], progress: {label, done, of}, lines: [{t, tone}]}"""
    return _post("/api/checkin?type=board", {"key": key, "data": data}, timeout)


def _host() -> str:
    """This computer's name. Agent HQ shows it on the bot's card and flags a bot that reports from two PCs in turn."""
    try:
        return platform.node()[:40]
    except Exception:
        return ""


def checkin(name: str, status: str, *, group: str = "General", system: str = "Python",
            message: str = "", detail: str = "", timeout: float = 5, log: bool = True,
            next_run: float | None = None, schedule: str = "", hold: bool = False, ask: dict | None = None,
            alert_every_min: float = 0, listing: dict | None = None, output: dict | None = None,
            session: str = "") -> bool:
    """Send one status update. Returns True if Agent HQ accepted it.
    It also shows as a line in the bot's terminal, unless log=False (use that for heartbeats).
    Scheduled bots can add next_run (Unix seconds) and schedule ("Weekdays at 8:12 AM"); the office
    shows them on the bot's card and flags the bot in the Inbox if that run doesn't happen.
    hold=True with "needs_approval" keeps the desk waiting until you click Mark seen on its card (or
    the bot reports something else), instead of going idle after 12 hours. Sending the same message
    again after you marked it seen stays quiet, so hourly checks can repeat it safely.
    ask (with "needs_approval") says what it's waiting on; the desk's card and the Inbox show it:
        {"do": "Approve or reject them in the review queue.",
         "items": [{"t": "NBA Cavaliers +1.5", "s": "7:30 PM, grade B", "u": "https://..."}],   # up to 25
         "link": {"t": "Open the review queue", "u": "http://localhost:3000/review"}, "more": 3}
    alert_every_min: send this desk's phone alert at most once per that many minutes (for busy bots).
    listing: a list the card shows whatever the status, {"title": "To submit", "items": [...]} (same items
    as ask). A check-in without one clears it. An item with "a": "applied" and "k" gets a Mark applied button.
    output: what this run produced, {"count": 3, "what": "picks", "days": 2}. Agent HQ flags the bot (the Inbox,
    a phone alert, the morning summary, Chief) if it keeps running but produces nothing for "days" days.
    session: the Claude Code session id a bot run uses (scripts/bot.py), so its token counts land on this desk."""
    if "PYTEST_CURRENT_TEST" in os.environ:  # stay quiet during test runs
        return False
    if status not in STATUSES:
        return False
    body = {"name": name, "group": group, "system": system, "status": status, "message": str(message)[:140]}
    if _host():
        body["host"] = _host()
    if detail:
        body["detail"] = str(detail)[:500]
    if not log:
        body["log"] = False
    if next_run:
        body["next_run"] = int(next_run * 1000)
    if schedule:
        body["schedule"] = str(schedule)[:60]
    if hold and status == "needs_approval":
        body["hold"] = True
    if ask and status == "needs_approval":
        body["ask"] = ask
    if alert_every_min:
        body["alert_every_min"] = alert_every_min
    if listing:
        body["list"] = listing
    if output is not None:
        body["output"] = output
    if session:
        body["session"] = str(session)[:64]
    return _post("/api/checkin", body, timeout)


def _cli(argv: list) -> int:
    if len(argv) == 3 and argv[0] == "report":
        path = Path(argv[2])
        if not path.is_file():
            print(f"No such file: {path}", file=sys.stderr)
            return 1
        text = path.read_text(encoding="utf-8", errors="replace")
        first = text.lstrip().splitlines()[0] if text.strip() else ""
        title = first[2:].strip() if first.startswith("# ") else path.stem  # the report's own heading, if it has one
        ok = post_report(argv[1], title, text)
        print("Uploaded. Click the bot in the office, then Read report." if ok else "Upload failed (see the message above).")
        return 0 if ok else 1
    print('Usage: python agent_hq.py report "<bot name>" <report.md>', file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(_cli(sys.argv[1:]))
