"""Application deadlines in Agent HQ.

Reads the ai-job-search tracker (job_search_tracker.csv) and keeps an "Applications" desk in the
Career room up to date. It only reads the tracker and reports to the HQ: it never applies, fills in
forms or contacts anyone.

    python scripts\\job_deadlines.py --once    check now and print what the office will show
    python scripts\\job_deadlines.py           check now, then every hour (autostart.ps1 runs it this way)

The desk shows "Needs approval" (waiting on you, so your phone gets one alert) when a drafted
application's deadline is today or tomorrow; otherwise it shows how many are drafted and the next
deadline. Whenever the list of drafted applications changes, it posts a table you can open from the
desk's Report button, and the morning summary lists it under new reports.

Settings (environment): JOB_TRACKER (path to the CSV; default ~/Documents/ai-job-search/
job_search_tracker.csv), DEADLINE_DAYS (how many days ahead counts as due; default 1).
"""
from __future__ import annotations

import csv
import hashlib
import json
import os
import sys
import time
from datetime import date, datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from agent_hq import checkin, post_report  # noqa: E402

NAME, GROUP = "Applications", "Career"
TO_SUBMIT = {"drafted", "draft", "to apply", "ready"}  # tracker statuses that still need you to submit
STATE = Path(__file__).resolve().parent.parent / "logs" / "job_deadlines.json"


def tracker_path() -> Path:
    return Path(os.environ.get("JOB_TRACKER") or Path.home() / "Documents" / "ai-job-search" / "job_search_tracker.csv")


def load(path: Path) -> list[dict]:
    with open(path, encoding="utf-8-sig", newline="") as f:
        return [{(k or "").strip(): (v or "").strip() for k, v in row.items()} for row in csv.DictReader(f)]


def parse_day(text: str) -> date | None:
    try:
        return datetime.strptime(text.strip()[:10], "%Y-%m-%d").date()
    except ValueError:
        return None


def when(d: date, today: date) -> str:
    days = (d - today).days
    label = f"{d:%b} {d.day}"
    if days < 0:
        return f"passed {label}"
    return {0: f"today ({label})", 1: f"tomorrow ({label})"}.get(days, f"{label} (in {days} days)")


def plan(rows: list[dict], today: date, due_days: int = 1) -> dict:
    """What the desk should say: status, message, and the report of applications still to submit."""
    todo = [r for r in rows if r.get("status", "").lower() in TO_SUBMIT]
    for r in todo:
        r["_due"] = parse_day(r.get("deadline", ""))
    dated = sorted((r for r in todo if r["_due"]), key=lambda r: r["_due"])
    upcoming = [r for r in dated if r["_due"] >= today]
    due = [r for r in upcoming if (r["_due"] - today).days <= due_days]

    if due:
        first = due[0]
        more = f" and {len(due) - 1} more" if len(due) > 1 else ""
        status = "needs_approval"
        message = f"{first['company']} closes {when(first['_due'], today)}, still drafted{more}"
    elif todo:
        nxt = upcoming[0] if upcoming else None
        tail = f"next deadline {nxt['company']} {when(nxt['_due'], today)}" if nxt else "none has a deadline"
        status, message = "idle", f"{len(todo)} drafted to submit; {tail}"
    else:
        status, message = "idle", "No drafted applications waiting"

    lines = [f"# Applications to submit ({len(todo)})", "",
             "From the ai-job-search tracker. Submit these yourself; this desk only reminds you.", ""]
    if todo:
        lines += ["| Company | Role | Deadline | Fit | Posting |", "|---|---|---|---|---|"]
        order = sorted(todo, key=lambda r: (r["_due"] is None, r["_due"] or today, -int(r.get("fit_rating") or 0)))
        for r in order:
            deadline = when(r["_due"], today) if r["_due"] else "not stated"
            link = f"[open]({r['source']})" if r.get("source", "").startswith("http") else ""
            role = r.get("role", "").replace("|", "/")
            lines.append(f"| {r.get('company', '')} | {role} | {deadline} | {r.get('fit_rating', '')} | {link} |")
    report = "\n".join(lines) + "\n"
    key = hashlib.sha1(json.dumps(sorted((r.get("company", ""), r.get("role", ""), r.get("deadline", "")) for r in todo)).encode()).hexdigest()
    return {"status": status, "message": message[:140], "title": lines[0][2:], "report": report, "key": key, "count": len(todo)}


def run_once(today: date | None = None, *, quiet: bool = False) -> dict | None:
    today = today or date.today()
    path = tracker_path()
    if not path.is_file():
        checkin(NAME, "error", group=GROUP, message=f"Can't find the job tracker at {path}")
        print(f"No tracker at {path}. Set JOB_TRACKER to its path.", file=sys.stderr)
        return None
    p = plan(load(path), today, int(os.environ.get("DEADLINE_DAYS", "1") or 1))
    try:
        last = json.loads(STATE.read_text())
    except (OSError, ValueError):
        last = {}
    changed = (last.get("status"), last.get("message")) != (p["status"], p["message"])
    checkin(NAME, p["status"], group=GROUP, message=p["message"], log=changed, schedule="Checks the job tracker hourly")
    if p["key"] != last.get("key") and p["count"]:
        post_report(NAME, p["title"], p["report"])
    try:
        STATE.parent.mkdir(parents=True, exist_ok=True)
        STATE.write_text(json.dumps({"status": p["status"], "message": p["message"], "key": p["key"]}))
    except OSError:
        pass
    if not quiet:
        print(f"{p['status']}: {p['message']}\n\n{p['report']}")
    return p


def main(argv: list[str]) -> int:
    if "--once" in argv:
        return 0 if run_once() else 1
    while True:
        run_once(quiet=True)
        time.sleep(3600)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
