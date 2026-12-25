"""Application deadlines in Agent HQ.

Reads the ai-job-search tracker (job_search_tracker.csv) and keeps an "Applications" desk in the
Career room up to date. It never applies, fills in forms or contacts anyone. The one change it makes
to the tracker is when you press Mark applied on the desk's card (after you've submitted yourself):
that application's status becomes "applied" (mark_applied below, run by the PowerShell helper).

    python scripts\\job_deadlines.py --once    check now and print what the office will show
    python scripts\\job_deadlines.py           check now, then every hour (autostart.ps1 runs it this way)

The desk shows "Needs approval" (waiting on you, so your phone gets an alert) when a drafted
application's deadline is within a week; otherwise it shows how many are drafted and the next
deadline. It stays waiting until you click Mark seen on the desk's card; the message counts the days
down, so it comes back the next day until you submit (mark it applied in the tracker) or it passes. Whenever the list of drafted applications changes, it posts a table you can open from the
desk's Report button, and the morning summary lists it under new reports.

Settings (environment): JOB_TRACKER (path to the CSV; default ~/Documents/ai-job-search/
job_search_tracker.csv), DEADLINE_DAYS (how many days ahead counts as due; default 7).
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import os
import re
import sys
import time
from datetime import date, datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from agent_hq import checkin, post_report, post_side  # noqa: E402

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


DEFAULT_DUE_DAYS = 7


def row_key(r: dict) -> str:
    """A short id for one application, for its Mark applied button (company and role, hashed)."""
    return hashlib.sha1(f"{r.get('company', '')}\n{r.get('role', '')}".encode("utf-8")).hexdigest()[:16]


def app_item(r: dict, due_text: str) -> dict:
    fit = f", fit {r['fit_rating']}" if r.get("fit_rating") else ""
    item = {"t": f"{r.get('company', '')}: {r.get('role', '')}".strip(": "), "s": due_text + fit, "k": row_key(r), "a": "applied"}
    if r.get("source", "").startswith("http"):
        item["u"] = r["source"]
    return item


def mark_applied(key: str, today: date | None = None, path: Path | None = None) -> dict:
    """Set one drafted application's status to "applied" (you submitted it yourself), with a dated note.
    Only touches that row's status and notes, and writes the file back exactly as it was otherwise."""
    path = path or tracker_path()
    today = today or date.today()
    if not (isinstance(key, str) and len(key) == 16 and all(c in "0123456789abcdef" for c in key)):
        return {"ok": False, "error": "Unknown application."}
    try:
        raw = path.read_bytes()
    except OSError:
        return {"ok": False, "error": f"Can't find the job tracker at {path}."}
    bom = raw.startswith(b"\xef\xbb\xbf")
    text = raw.decode("utf-8-sig")
    eol = "\r\n" if "\r\n" in text else "\n"
    rows = list(csv.reader(io.StringIO(text, newline="")))

    def write(rows_out: list) -> str:
        buf = io.StringIO(newline="")
        csv.writer(buf, lineterminator=eol).writerows(rows_out)
        return buf.getvalue()

    if write(rows) != text:  # only rewrite a file that comes back exactly as it was
        return {"ok": False, "error": "The tracker's format is unusual, so it wasn't changed. Set the status to applied in it yourself."}
    if not rows:
        return {"ok": False, "error": "The tracker is empty."}
    head = [h.strip() for h in rows[0]]
    if "status" not in head:
        return {"ok": False, "error": "The tracker has no status column."}
    col = {h: i for i, h in enumerate(head)}
    for row in rows[1:]:
        r = {h: (row[i].strip() if i < len(row) else "") for h, i in col.items()}
        if row_key(r) != key:
            continue
        if r.get("status", "").lower() not in TO_SUBMIT:
            return {"ok": False, "error": f"{r.get('company')} is already {r.get('status') or 'marked'} in the tracker."}
        while len(row) < len(head):
            row.append("")
        row[col["status"]] = "applied"
        if "notes" in col:
            note = f"Applied {today:%b} {today.day} (marked in Agent HQ)"
            row[col["notes"]] = f"{note}; {row[col['notes']]}" if row[col["notes"]].strip() else note
        out = write(rows)
        try:
            path.write_bytes((b"\xef\xbb\xbf" if bom else b"") + out.encode("utf-8"))
        except OSError as exc:
            return {"ok": False, "error": f"Couldn't save the tracker: {exc}"}
        return {"ok": True, "note": f"Marked {r.get('company')} applied in the tracker."}
    return {"ok": False, "error": "That application isn't in the tracker any more."}


# ---- Read it: a drafted application's cover letter, as text, for the HQ and Discord (Dec 24 2026) ----
# Reading each letter on the PC was the slow step before submitting. The PowerShell helper calls read_letter when you
# press Read it; the text goes to your screen and isn't kept in the HQ.
LETTER_MAX = 12_000        # characters of a letter the HQ shows
LETTER_FILE_MAX = 200_000  # a .tex file bigger than this isn't a cover letter


def _group(s: str, i: int) -> tuple[str, int]:
    """The text inside the {...} that opens at s[i], and where it ends. Braces inside it are counted; \{ and \} aren't."""
    depth, k = 0, i
    while k < len(s):
        c = s[k]
        if c == "\\":
            k += 2
            continue
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                return s[i + 1:k], k + 1
        k += 1
    return s[i + 1:], len(s)


def _plain(tex: str) -> str:
    """One paragraph's LaTeX as words: a link keeps its text, bold stays **bold**, layout commands go."""
    t = " ".join(tex.split())
    for _ in range(8):  # commands inside commands, innermost first
        before = t
        t = re.sub(r"\\href\{[^{}]*\}\{([^{}]*)\}", r"\1", t)
        t = re.sub(r"\\textbf\{([^{}]*)\}", r"**\1**", t)
        t = re.sub(r"\\(?:textit|emph)\{([^{}]*)\}", r"*\1*", t)
        t = re.sub(r"\\(?:fontspec|fontsize|vspace|hspace|urlstyle)\*?(?:\[[^\]]*\])?(?:\{[^{}]*\})+", "", t)  # layout and its arguments
        t = re.sub(r"\\[A-Za-z]+\*?\{([^{}]*)\}", r"\1", t)
        if t == before:
            break
    t = t.replace("\\\\", "\n")
    t = re.sub(r"\\([&%$#_{}])", r"\1", t)
    t = re.sub(r"\\[A-Za-z]+\*?", "", t)  # \today, \par and the like
    t = t.replace("~", " ").replace("---", "\u2014").replace("--", "\u2013").replace("``", "\u201c").replace("''", "\u201d")
    t = t.replace("{", "").replace("}", "")
    return "\n".join(" ".join(line.split()) for line in t.split("\n")).strip()


def letter_text(tex: str) -> str:
    """A cover letter's words from its LaTeX source (ai-job-search's cover.cls layout): its paragraphs, its bullet
    list and its sign-off, as Markdown. The header (name and contacts), the date and the layout are left out."""
    body = re.sub(r"(?<!\\)%.*", "", tex)  # comments
    start, end = body.find("\\begin{document}"), body.find("\\end{document}")
    if start >= 0:
        body = body[start + len("\\begin{document}"):end if end > start else len(body)]
    marks = re.compile(r"\\(?:lettercontent|closing|signature)\s*\{|\\item\b")
    item_end = re.compile(r"\\item\b|\\end\{(?:itemize|enumerate)\}")
    blocks, i = [], 0  # (is a bullet, text)
    while True:
        m = marks.search(body, i)
        if not m:
            break
        if m.group(0).endswith("{"):
            text, i = _group(body, m.end() - 1)
            bullet = False
        else:
            nxt = item_end.search(body, m.end())
            i = nxt.start() if nxt else len(body)
            text, bullet = body[m.end():i], True
        text = _plain(text)
        if text:
            blocks.append((bullet, text))
    out = ""
    for n, (bullet, text) in enumerate(blocks):
        if n:
            out += "\n" if bullet and blocks[n - 1][0] else "\n\n"  # a list's items stay together
        out += f"- {text}" if bullet else text
    return out


def letter_file(key: str, path: Path | None = None) -> dict:
    """Which cover letter belongs to one application in the tracker: {"ok": True, "row", "rel", "file", "base"}, or
    {"ok": False, "error"}. Only ever a .tex file inside the tracker's own folder, whatever its cover_letter_file says."""
    path = path or tracker_path()
    if not (isinstance(key, str) and len(key) == 16 and all(c in "0123456789abcdef" for c in key)):
        return {"ok": False, "error": "Unknown application."}
    try:
        rows = load(path)
    except OSError:
        return {"ok": False, "error": f"Can't find the job tracker at {path}."}
    r = next((r for r in rows if row_key(r) == key), None)
    if not r:
        return {"ok": False, "error": "That application isn't in the tracker any more."}
    if not r.get("cover_letter_file", ""):
        return {"ok": False, "error": f"The tracker names no cover letter for {r.get('company')}."}
    base = path.parent.resolve()
    file = (base / r["cover_letter_file"]).resolve()
    if file.suffix.lower() != ".tex" or base not in file.parents:
        return {"ok": False, "error": "The tracker's cover letter isn't a .tex file inside the job search folder, so it wasn't read."}
    return {"ok": True, "row": r, "rel": file.relative_to(base).as_posix(), "file": file, "base": base}


def read_letter(key: str, path: Path | None = None) -> dict:
    """The cover letter drafted for one application in the tracker, as text. It only reads: the file the tracker
    names for that row (letter_file above)."""
    found = letter_file(key, path)
    if not found["ok"]:
        return found
    r, rel, file = found["row"], found["rel"], found["file"]
    try:
        if file.stat().st_size > LETTER_FILE_MAX:
            return {"ok": False, "error": f"{rel} is too big to be a cover letter."}
        text = letter_text(file.read_text(encoding="utf-8", errors="replace"))
    except OSError:
        return {"ok": False, "error": f"Can't find {rel}. Has it been drafted yet?"}
    if not text:
        return {"ok": False, "error": f"{rel} has no letter text I can read."}
    return {"ok": True, "title": f"{r.get('company', '')}: {r.get('role', '')}".strip(": "), "text": text[:LETTER_MAX],
            "note": f"Read {rel}"}

def plan(rows: list[dict], today: date, due_days: int = DEFAULT_DUE_DAYS) -> dict:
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
        message = f"{first['company']} application closes {when(first['_due'], today)}, not submitted yet{more}"
    elif todo:
        nxt = upcoming[0] if upcoming else None
        tail = f"next deadline {nxt['company']} {when(nxt['_due'], today)}" if nxt else "none has a deadline"
        status, message = "idle", f"{len(todo)} drafted to submit; {tail}"
    else:
        status, message = "idle", "No drafted applications waiting"

    ask = None
    if status == "needs_approval":
        # the soonest first; the posting link opens from the card and the Inbox
        group = lambda r: 1 if r["_due"] is None else (2 if r["_due"] < today else 0)  # noqa: E731  coming up, none, passed
        order = sorted(todo, key=lambda r: (group(r), r["_due"] or today, -int(r.get("fit_rating") or 0)))
        items = []
        for r in order[:25]:
            g = group(r)
            due = "No deadline stated" if g == 1 else f"{'Closes' if g == 0 else 'Deadline'} {when(r['_due'], today)}"
            items.append(app_item(r, due))
        ask = {"do": "Submit these yourself, then press Mark applied next to each one you've sent.",
               "items": items}
        if len(order) > 25:
            ask["more"] = len(order) - 25
        if first.get("source", "").startswith("http"):
            ask["link"] = {"t": f"Open the {first['company']} posting", "u": first["source"]}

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
    # with nothing due, the card still lists them, each with Mark applied
    listing = None
    if status != "needs_approval" and todo:
        order = sorted(todo, key=lambda r: (r["_due"] is None, r["_due"] or today, -int(r.get("fit_rating") or 0)))
        listing = {"title": "To submit", "items": [app_item(r, f"Closes {when(r['_due'], today)}" if r["_due"] else "No deadline stated")
                                                     for r in order[:25]]}
    key = hashlib.sha1(json.dumps(sorted((r.get("company", ""), r.get("role", ""), r.get("deadline", "")) for r in todo)).encode()).hexdigest()
    return {"status": status, "message": message[:140], "title": lines[0][2:], "report": report, "key": key, "count": len(todo),
            "ask": ask, "listing": listing}


# Seconds between checks while running as the loop (autostart.ps1). The check-in then says when
# the next one is due, so the office can flag this bot if it stops. 0 for one-off runs.
LOOP_EVERY = 0


def _next_run() -> float | None:
    return time.time() + LOOP_EVERY if LOOP_EVERY else None


def run_once(today: date | None = None, *, quiet: bool = False) -> dict | None:
    today = today or date.today()
    path = tracker_path()
    if not path.is_file():
        checkin(NAME, "error", group=GROUP, message=f"Can't find the job tracker at {path}", next_run=_next_run(),
                schedule="Checks the job tracker hourly")
        print(f"No tracker at {path}. Set JOB_TRACKER to its path.", file=sys.stderr)
        return None
    rows = load(path)
    p = plan(rows, today, int(os.environ.get("DEADLINE_DAYS") or DEFAULT_DUE_DAYS))
    try:
        last = json.loads(STATE.read_text())
    except (OSError, ValueError):
        last = {}
    changed = (last.get("status"), last.get("message")) != (p["status"], p["message"])
    checkin(NAME, p["status"], group=GROUP, message=p["message"], log=changed, schedule="Checks the job tracker hourly", next_run=_next_run(),
            hold=True, ask=p["ask"], listing=p["listing"])
    if p["key"] != last.get("key") and p["count"]:
        post_report(NAME, p["title"], p["report"])
    matches_key = send_matches(rows, today, last.get("matches"))
    try:
        STATE.parent.mkdir(parents=True, exist_ok=True)
        STATE.write_text(json.dumps({"status": p["status"], "message": p["message"], "key": p["key"], "matches": matches_key}))
    except OSError:
        pass
    if not quiet:
        print(f"{p['status']}: {p['message']}\n\n{p['report']}")
    return p


HUNTER = "Job Hunter"


def send_matches(rows: list[dict], today: date, last_key: str | None = None) -> str | None:
    """Job Hunter's "New matches" on its card, each with Draft application (job_drafts.py). Sent when the list
    changes, or at least once a day. Returns the list's key; a problem here never stops the Applications desk."""
    try:
        import job_drafts
        items = job_drafts.matches(job_drafts.load_seen(), rows, today, job_drafts.load_started())
    except Exception as exc:  # noqa: BLE001  the matches are extra; the deadlines are the job
        print(f"Couldn't read Job Hunter's matches: {exc}", file=sys.stderr)
        return last_key
    side = {"title": "New matches", "items": items[:25]}
    if len(items) > 25:
        side["more"] = len(items) - 25
    key = hashlib.sha1(json.dumps([today.isoformat(), [it["k"] for it in items]]).encode()).hexdigest()
    if key == last_key:
        return key
    return key if post_side(HUNTER, side if items else None) else last_key


def main(argv: list[str]) -> int:
    if "--once" in argv:
        return 0 if run_once() else 1
    global LOOP_EVERY
    LOOP_EVERY = 3600
    while True:
        run_once(quiet=True)
        time.sleep(LOOP_EVERY)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
