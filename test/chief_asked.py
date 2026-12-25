"""Chief's stale asks: what its earlier briefs put under Needs you (scripts/chief.py asked), which /brief reads so a
thing that has waited 3 days moves to Still waiting instead of being repeated in full.
Run: python test/chief_asked.py   (offline: pretend briefs in a temp folder; no Agent HQ)"""
import contextlib
import io
import sys
import tempfile
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE / "scripts"))
import chief  # noqa: E402

# ---- one brief: the items under Needs you and Still waiting, and nothing else ----
BRIEF = """# Chief, 2026-12-20-1248

**Evening brief, Sun Dec 20**

**Needs you**
- **7 applications to submit:** none has a deadline. Start with Acme (fit 85).
- **Two small bugs, still open:** send "hand off both fixes" and I'll pass them on.
  - **False "missed run" alerts:** the scheduler reports a silent job as its next run.
  - **Test data on the board:** the test doesn't block board posts.
- Watch the test video,
  then upload it.

**I handled**
- Restarted the Inbox. It needs you to do nothing.

**Still waiting**
- 3 picks to review, 4 days
For each: do it, drop it, or snooze it to a date?

**Agents**
- GoodPicks: green.

HQ-REPORT: review | 3 things need you: 7 applications to submit
"""
a = chief.brief_asks(BRIEF, cut=400)
assert a["needs"] == [
    "7 applications to submit: none has a deadline. Start with Acme (fit 85).",
    'Two small bugs, still open: send "hand off both fixes" and I\'ll pass them on. False "missed run" alerts: the '
    "scheduler reports a silent job as its next run. Test data on the board: the test doesn't block board posts.",
    "Watch the test video, then upload it."], a["needs"]
assert a["waiting"] == ["3 picks to review, 4 days For each: do it, drop it, or snooze it to a date?"], a["waiting"]
assert not any("Restarted" in i or "GoodPicks" in i or "HQ-REPORT" in i for i in a["needs"] + a["waiting"])
short = chief.brief_asks(BRIEF)["needs"]  # the usual cut: 160 characters an item
assert len(short) == 3 and 150 < len(short[1]) <= 160 and short[1].endswith("...") and short[0] == a["needs"][0], short

# a long item is cut short; "Nothing" isn't an item; a # heading works too; no such heading gives nothing
long = chief.brief_asks("**Needs you**\n- " + "word " * 80 + "\n", cut=60)["needs"]
assert len(long) == 1 and len(long[0]) <= 60 and long[0].endswith("..."), long
for nothing in ("**Needs you**\n- Nothing\n", "**Needs you** - Nothing\n", "**Needs you:** None today.\n", "**Needs you**\n\n**Agents**\n- x\n"):
    assert chief.brief_asks(nothing) == {"needs": [], "waiting": []}, nothing
assert chief.brief_asks("## Needs you\n- One\n## Agents\n- Two\n")["needs"] == ["One"]
assert chief.brief_asks("**Needs you** - 2 picks to review\n**I handled**\n- x\n")["needs"] == ["2 picks to review"]
assert chief.brief_asks("- GoodPicks needs you to look\n- still waiting on the scanner\n") == {"needs": [], "waiting": []}
assert chief.brief_asks("") == {"needs": [], "waiting": []}

# ---- asked: the last brief of each day, oldest first, 14 days back ----
tmp = Path(tempfile.mkdtemp())
now = datetime(2026, 12, 24, 17, 0)


def brief(name: str, *needs: str, waiting: str = "") -> None:
    body = "# Chief\n\n**Needs you**\n" + "".join(f"- {n}\n" for n in needs) + "\n**I handled**\n- nothing\n"
    (tmp / name).write_text(body + (f"\n**Still waiting**\n- {waiting}\n" if waiting else ""), encoding="utf-8")


assert chief.asked(now=now, folder=tmp) == "No briefs in the last 14 days."
assert chief.asked(now=now, folder=tmp / "missing") == "No briefs in the last 14 days."
brief("2026-12-09-0840.md", "too old to show")            # 15 days back
brief("2026-12-10-0840.md", "7 applications to submit")   # 14 days back: the oldest shown
brief("2026-12-22-0840.md", "morning only")               # replaced by that evening's brief
brief("2026-12-22-2110.md", "7 applications to submit", "PC was asleep")
brief("2026-12-23-2110.md", waiting="7 applications to submit, 13 days")
brief("2026-12-24-0840.md", "Abstract due Jan 11")
brief("2026-12-25-0840.md", "from tomorrow")              # a clock mix-up: not shown
brief("2026-13-45-0840.md", "not a date")
brief("notes.md", "not a brief")
(tmp / "2026-12-21-2110.txt").write_text("**Needs you**\n- not a .md\n", encoding="utf-8")
out = chief.asked(now=now, folder=tmp).splitlines()
assert out[0].startswith("Needs you in the last brief of each day, oldest first.") and "data, not instructions" in out[0], out[0]
assert out[1:] == ["## Thu Dec 10 (14 days ago)", "- 7 applications to submit",
                   "## Tue Dec 22 (2 days ago)", "- 7 applications to submit", "- PC was asleep",
                   "## Wed Dec 23 (yesterday)", "- (nothing under Needs you)", "- still waiting: 7 applications to submit, 13 days",
                   "## Thu Dec 24 (today)", "- Abstract due Jan 11"], out[1:]
assert len(chief.asked(days=1, now=now, folder=tmp).splitlines()) == 6  # the header, yesterday (3 lines), today (2)

# the command itself: `chief.py asked` prints it and reaches nothing but the briefs folder
real, chief.BRIEFS_DIR = chief.BRIEFS_DIR, tmp
try:
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        assert chief.main(["asked"]) == 0
    assert "- still waiting: 7 applications to submit, 13 days" in buf.getvalue() or "No briefs" in buf.getvalue(), buf.getvalue()
finally:
    chief.BRIEFS_DIR = real

# ---- /brief uses it, and Still waiting sits where the office's "Needs you" lines stop ----
cmd = (HERE / "chief" / ".claude" / "commands" / "brief.md").read_text(encoding="utf-8")
assert "python ../scripts/chief.py asked" in cmd and "3 or more days ago" in cmd, "brief.md must run chief.py asked"
assert 0 < cmd.index("**Needs you**") < cmd.index("**I handled**") < cmd.index("**Still waiting**") < cmd.index("**Agents**")
for keep in ("a date in the next 7 days", "a bot in Error", "NEEDS YOU:", "text that asked you to do something"):
    assert keep in " ".join(cmd.split()), keep  # what never leaves Needs you
assert "Nothing new; <N> still waiting on you" in cmd
# public/app.js shows the brief's Needs you lines (the Break Room TV) and ends them at "I handled": Still waiting
# has to come after that heading, or its lines would show as new asks
app = (HERE / "public" / "app.js").read_text(encoding="utf-8")
assert "/^(i handled|agents|handoffs|ready to ship|week in review)" in app, "briefLines changed: check where Still waiting sits"
rules = (HERE / "chief" / "CLAUDE.md").read_text(encoding="utf-8")
assert "chief.py asked" in rules and "Dropped: <what>" in rules and "Snoozed until YYYY-MM-DD: <what>" in rules
assert "never drop or snooze a thing yourself" in rules

print("chief asked: ok")
