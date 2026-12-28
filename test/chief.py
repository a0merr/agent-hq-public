"""Chief, the right-hand agent's tools (scripts/chief.py) and bot.py's several-times-a-day schedule.
Run: python test/chief.py   (offline: no Agent HQ, no Task Scheduler, nothing started)"""
import json
import os
import sys
import tempfile
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE / "scripts"))
import chief  # noqa: E402
import bot  # noqa: E402

r = chief.roster()
assert set(r["projects"]) == {"goodpicks", "scanner", "acme", "career", "plot"}, r["projects"].keys()
for key, p in r["projects"].items():
    assert not any(a.startswith("Bash(git commit") or a.startswith("Bash(git push") or "ship" in a for a in p["allow"]), key
    assert "Bash" not in p["allow"] and "Write" not in p["allow"] and "Edit" not in p["allow"], key  # no blanket rights

# bots by desk name, task name or the task's short name, any case; the PowerShell helper is never one
assert chief.find_bot("job hunter", r)[1]["task"] == "AgentHQ - Job Hunter"
assert chief.find_bot("AgentHQ - Job deadlines", r)[0] == "Applications"
assert chief.find_bot("calendar", r)[1]["task"] == "AgentHQ - Inbox"
for bad in ("PowerShell helper", "AgentHQ - PowerShell helper", "rm -rf"):
    try:
        chief.find_bot(bad, r)
        raise AssertionError(bad)
    except chief.ChiefError:
        pass
broken = {"projects": {}, "bots": {"x": {"task": "AgentHQ - PowerShell helper"}}}
p = Path(tempfile.mkdtemp()) / "roster.json"
p.write_text(json.dumps(broken), encoding="utf-8")
try:
    chief.roster(p)
    raise AssertionError("a roster that reaches the helper must be refused")
except chief.ChiefError:
    pass

# a handoff: one bot file for bot.py, with the project's tools, its limits and the report line, nothing started
tmp = Path(tempfile.mkdtemp())
chief.TASKS_DIR, chief.REPORTS_DIR = tmp / "tasks", tmp / "reports"
r2 = json.loads(json.dumps(r))
r2["projects"]["goodpicks"]["folder"] = str(tmp)  # a folder that exists here
msg = chief.delegate("GoodPicks", "Find why the 12:55 close pull wrote nothing.", r2, start=False,
                     now=datetime(2026, 12, 19, 11, 2, 3))
assert "GoodPicks agent" in msg, msg
[f] = list((tmp / "tasks").glob("*.json"))
assert f.name == "goodpicks-2026-12-19-110203.json"
b = json.loads(f.read_text(encoding="utf-8"))
assert b["name"] == "GoodPicks agent" and b["room"] == "GoodPicks" and b["allow"] == r["projects"]["goodpicks"]["allow"]
assert b["deny"] == r["deny"] and b["save_to"].endswith("goodpicks")
assert "Find why the 12:55 close pull wrote nothing." in b["prompt"]
assert "Never approve, decline or publish picks" in b["prompt"] and "Never commit, push, deploy" in b["prompt"]
assert "npm run ship -- -Project goodpicks" in b["prompt"] and b["prompt"].rstrip().endswith("<what stopped you>")
loaded = bot.load(str(f))  # bot.py takes the file as it is
assert loaded["name"] == "GoodPicks agent" and loaded["folder"] == tmp
for bad_project, bad_task in (("payroll", "x"), ("goodpicks", "   "), ("goodpicks", "x" * 4001)):
    try:
        chief.delegate(bad_project, bad_task, r2, start=False)
        raise AssertionError((bad_project, bad_task[:10]))
    except chief.ChiefError:
        pass

# how a handoff ended, from its report's last line
(tmp / "reports" / "goodpicks").mkdir(parents=True)
(tmp / "reports" / "goodpicks" / "2026-12-19-1102.md").write_text(
    "# GoodPicks agent\n\nFound it.\nHQ-REPORT: review | Fixed the close pull; 3 files changed, tests pass\n", encoding="utf-8")
old = chief.datetime


class Now(datetime):
    @classmethod
    def now(cls, tz=None):
        return datetime(2026, 12, 19, 20, 0)


chief.datetime = Now
out = chief.delegated(r2)
chief.datetime = old
assert "GoodPicks agent: Find why the 12:55 close pull wrote nothing." in out and "review | Fixed the close pull" in out, out

# reading the HQ: desks in the order the owner needs them, with what's waiting
st = {"agents": [
    {"name": "Inbox", "group": "Acme Media", "state": "answered", "message": "No important unread email", "updatedAt": 0},
    {"name": "GoodPicks scheduler", "group": "GoodPicks", "state": "needs_approval", "message": "10 picks waiting",
     "updatedAt": 0, "detail": {"ask": {"do": "Approve or decline", "items": [{"t": "Backlund Over 2.5 SOG", "s": "+120"}], "more": 9}}},
    {"name": "Money", "group": "GoodPicks", "state": "error", "message": "Kalshi didn't answer", "updatedAt": 0},
    {"name": "helper", "group": "Dev sessions", "state": "working", "message": "x", "detail": {"kind": "subagent"}},
]}
text = chief.format_status(st)
assert text.index("Waiting on you") < text.index("Error") < text.index("Answered"), text
assert "Backlund Over 2.5 SOG - +120" in text and "and 9 more" in text and "do: Approve or decline" in text
assert "helper" not in text  # subagents come and go; not a desk to report
assert "Your PC was offline" not in text, "no outage, no heading"
# the PC's times offline and why, as the HQ worked them out: a brief says why instead of guessing
import time as _time
from datetime import datetime as _dt
_now = _time.time() * 1000
st["outages"] = [{"off": _now - 2 * 3600_000, "on": _now - 3600_000, "why": "It was shut down from the Start menu, signed in as sam."},
                 {"off": _now - 30 * 86_400_000, "on": _now - 29 * 86_400_000, "why": "Windows Update restarted it."},
                 {"off": "?", "on": 1, "why": "x"}, {"why": "no times"}]
text = chief.format_status(st)
assert text.count("\n- ", text.index("## Your PC was offline")) == 1, text
assert text.rstrip().endswith(": It was shut down from the Start menu, signed in as sam."), text
assert "Windows Update restarted it." not in text, "a month-old one isn't news"
_a, _b = _dt.fromtimestamp((_now - 2 * 3600_000) / 1000), _dt.fromtimestamp((_now - 3600_000) / 1000)
assert f"- {_a:%a %b %d, %I:%M %p} to " in text and (f" to {_b:%I:%M %p}: " in text or f" to {_b:%a %b %d, %I:%M %p}: " in text), text
assert chief.format_outages({"outages": "nope"}) == "" and chief.format_outages({}) == ""
assert "PLANNED" not in text, "an outage the HQ didn't mark as yours isn't called planned"
# one the HQ marked as turned off at the keyboard (Dec 25 2026): Chief is told it was planned, so a brief doesn't raise it
st["outages"] = [{"off": _now - 9 * 3600_000, "on": _now - 3600_000, "why": "It was shut down from the Start menu, signed in as sam.", "you": "off"},
                 {"off": _now - 40 * 3600_000, "on": _now - 39 * 3600_000, "why": "It went to sleep.", "you": "maybe"},
                 {"off": _now - 60 * 3600_000, "on": _now - 59 * 3600_000, "why": "No reason recorded.", "you": "logoff"}]
rows = chief.format_outages(st).split("\n- ")[1:]
assert rows[0].endswith("signed in as sam. PLANNED: turned off by the owner at the keyboard. Not a failure and nothing for Needs you; "
                        "the runs due in that time were paused, not missed."), rows[0]
assert "PLANNED" not in rows[1], "only the HQ's own two marks count"
assert "PLANNED: signed out by the owner at the keyboard." in rows[2], rows[2]
brief_md = (Path(chief.__file__).resolve().parent.parent / "chief" / ".claude" / "commands" / "brief.md").read_text(encoding="utf-8")
assert "A PLANNED time offline never goes under Needs you" in brief_md and "marks **PLANNED**" in brief_md
st.pop("outages")
# the PC health check's findings, as the HQ wrote them (without device or disk names): Chief can say what's wrong with the PC
assert "PC health" not in chief.format_status(st), "never checked, no heading"
st["health"] = {"t": _now - 3600_000, "unread": 1, "lines": ["3 devices have a problem with their driver or setup.",
                                                              "It went down without warning once in the last 7 days: a crash, a power cut or the power button held down.", 7, "  "]}
text = chief.format_status(st)
_c = _dt.fromtimestamp((_now - 3600_000) / 1000)
assert text.rstrip().endswith(f"## PC health (checked {_c:%a %b %d, %I:%M %p}; from Windows' own records)\n"
                              "- 3 devices have a problem with their driver or setup.\n"
                              "- It went down without warning once in the last 7 days: a crash, a power cut or the power button held down.\n"
                              "(1 not yet marked Got it in the Inbox.)"), text
st["health"] = {"t": _now, "unread": 0, "lines": ["A disk reports a problem: back up what's on it."]}
assert chief.format_health(st).endswith("\n- A disk reports a problem: back up what's on it."), "nothing unread, no note about it"
assert chief.format_health({"health": {"t": _now, "lines": []}}).endswith("records)\n- Nothing wrong found.")
assert chief.format_health({"health": {"t": _now, "lines": ["x" * 400]}}).endswith("- " + "x" * 300)
assert len(chief.format_health({"health": {"t": _now, "lines": [f"Finding {i}." for i in range(30)]}}).split("\n- ")) == 13, "a dozen at most"
for _bad in ({}, {"health": None}, {"health": "fine"}, {"health": {"lines": ["x"]}}, {"health": {"t": "soon", "lines": ["x"]}}, {"health": {"t": 1e30, "lines": ["x"]}}):
    assert chief.format_health(_bad) == "", _bad
assert chief.format_health({"health": {"t": _now, "lines": "x", "unread": 2}}).endswith("- Nothing wrong found.")
assert chief.format_health({"health": {"t": _now, "lines": ["One finding."], "unread": True}}).endswith("\n- One finding."), "a count that isn't a number says nothing"
st.pop("health")
assert chief.format_waiting({"waiting": [], "missed": []}).startswith("Nothing is waiting on you")
assert "NO OUTPUT: GoodPicks scheduler has made no picks in 3 days, last " in chief.format_waiting(
    {"waiting": [], "missed": [], "empty": [{"name": "GoodPicks scheduler", "what": "picks", "days": 3, "last": 1797692400000}]})
assert "MISSED RUN: Job Hunter" in chief.format_waiting({"waiting": [], "missed": [{"name": "Job Hunter", "next": 1797692400000}]})

# secrets never leave a log
log = tmp / "x.log"
log.write_text("ok line\nHQ_TOKEN=abc123 failed\nAuthorization: Bearer zzz\n", encoding="utf-8")
r3 = {"bots": {"X": {"task": "AgentHQ - X", "log": str(log)}}, "projects": {}}
shown = chief.read_log("X", r3)
assert "abc123" not in shown and "zzz" not in shown and "ok line" in shown, shown

# no HQ settings: Chief says so instead of failing
saved = os.environ.pop("HQ_URL", None)
try:
    chief.hq_read("status")
    raise AssertionError("expected ChiefError")
except chief.ChiefError as e:
    assert "HQ_URL" in str(e)
finally:
    if saved is not None:
        os.environ["HQ_URL"] = saved

# bot.py: Chief's brief runs twice a day on one schedule
s = bot.Schedule("08:40,21:10", "Monday,Tuesday,Wednesday,Thursday,Friday,Saturday,Sunday")
assert s.last(datetime(2026, 12, 19, 12, 0)) == datetime(2026, 12, 19, 8, 40)
assert s.last(datetime(2026, 12, 19, 22, 0)) == datetime(2026, 12, 19, 21, 10)
assert s.last(datetime(2026, 12, 19, 7, 0)) == datetime(2026, 12, 18, 21, 10)
assert s.next(datetime(2026, 12, 19, 12, 0)) == datetime(2026, 12, 19, 21, 10)
assert s.next(datetime(2026, 12, 19, 22, 0)) == datetime(2026, 12, 20, 8, 40)
assert s.text() == "Every day at 8:40 AM and 9:10 PM", s.text()
one = bot.Schedule("08:12", "Monday,Tuesday,Wednesday,Thursday,Friday")  # one time works as before
assert one.text() == "Weekdays at 8:12 AM" and one.next(datetime(2026, 12, 19, 9, 0)) == datetime(2026, 12, 21, 8, 12)
for bad in ("8", "25:00", "08:40,", "08:40;21:10"):
    try:
        bot.Schedule(bad, "Monday")
        raise AssertionError(bad)
    except SystemExit:
        pass
cb = bot.load("chief")
assert cb["name"] == "Chief" and cb["prompt"].startswith("/brief") and "Bash(python ../scripts/chief.py:*)" in cb["allow"]

# the week in review: runs by bot, errors counted, reports listed; GoodPicks's record from its files
done = {"runs": [{"name": "Inbox", "group": "Acme Media", "status": "answered", "message": "2 important"},
                 {"name": "Inbox", "group": "Acme Media", "status": "error", "message": "Gmail timeout"},
                 {"name": "Job Hunter", "group": "Career", "status": "needs_approval", "message": "4 new matches"}],
        "reports": [{"name": "Job Hunter", "title": "Job Hunter, 2026-12-18-0812"}]}
wk = chief.format_done(done)
assert wk.splitlines()[0].startswith("- Inbox [Acme Media]: 2 run(s), 1 error(s); last: 2 important"), wk
assert "Job Hunter: Job Hunter, 2026-12-18-0812" in wk
assert chief.format_review({"days": 14, "counts": {"active": 3, "quiet": 1},
                            "bots": [{"name": "Futures", "label": "quiet"}]}).endswith("Quiet for 14 days: Futures")
gb = tmp / "gb"
(gb / "data" / "tracker" / "model").mkdir(parents=True)
(gb / "data" / "tracker" / "paper").mkdir(parents=True)
(gb / "data" / "tracker" / "model" / "report.md").write_text(
    "# GoodPicks model record\n\n**Model v1.6.0 2-1-0**\n\n## Said vs won by grade\nlong table", encoding="utf-8")
(gb / "data" / "tracker" / "paper" / "consensus.json").write_text(json.dumps({"picks": [
    {"result": "win", "clv_pct": 2.0}, {"result": "loss", "clv_pct": -1.0}, {"result": "pending"}]}), encoding="utf-8")
(gb / "data" / "odds_api_usage.json").write_text(json.dumps({"remaining": 301, "at": "2026-12-20T09:00:00"}), encoding="utf-8")
r4 = {"projects": {"goodpicks": dict(r["projects"]["goodpicks"], folder=str(gb))}, "bots": {}}
g = chief.goodpicks_week(r4)
assert "Model v1.6.0 2-1-0" in g and "long table" not in g, g
assert "Consensus paper picks: 3 made, 1-1 graded, CLV +0.5% on 2" in g and "301 left of 500" in g, g

# GoodPicks's go-live check and prop tuning: a cleared bar or a "change" verdict is the owner's call
(gb / "data" / "tracker" / "model" / "go_live.json").write_text(json.dumps({"engines": [
    {"ready": True, "line": "Engine 1.6.0 props cleared the go-live bar (...). Your call: remove it."}]}), encoding="utf-8")
(gb / "data" / "tracker" / "model" / "tuning.json").write_text(json.dumps({"generated_at": "2026-12-27 08:40", "sports": [
    {"sport": "NBA", "verdict": "keep the current settings"},
    {"sport": "NHL", "verdict": "change PROP_MODEL_WEIGHT 0.5 -> 0.3 (saves 0.0021 a prop, 2.6 standard errors)"},
    {"sport": "X"}]}), encoding="utf-8")
(gb / "data" / "tracker" / "model" / "tuning.md").write_text("# Prop model tuning, 2026-12-27\n- **NHL: change**\n", encoding="utf-8")
m = chief.goodpicks_model(r4).splitlines()
assert m == ["NEEDS YOU: Engine 1.6.0 props cleared the go-live bar (...). Your call: remove it.",
             "Prop tuning 2026-12-27, NBA: keep the current settings",
             "NEEDS YOU: Prop tuning 2026-12-27, NHL: change PROP_MODEL_WEIGHT 0.5 -> 0.3 (saves 0.0021 a prop, "
             "2.6 standard errors)"], m
assert "# Prop model tuning, 2026-12-27" in chief.goodpicks_week(r4)
empty = tmp / "gb-empty"
empty.mkdir()
assert chief.goodpicks_model({"projects": {"goodpicks": {"folder": str(empty)}}}) == "No go-live check or prop tuning yet."

print("chief: ok")

# ---- project boards in the snapshot (Dec 19 2026) ----
now_ms = 1_800_000_000_000
bt = chief.format_boards({"boards": {
    "career": {"title": "Career", "room": "Career", "updated": now_ms - 600_000, "headline": "7 drafted, waiting for you to submit",
               "tiles": [{"label": "To submit", "value": "7"}, {"label": "Applied", "value": "2"}],
               "lines": [{"t": "Submit: Acme, Security Intern"}]},
    "trading": {"title": "Kalshi scanner", "room": "Trading", "updated": now_ms - 8 * 3600_000, "headline": "won 43 of 77",
                "tiles": [], "progress": {"label": "x", "done": 1, "of": 4}, "lines": []},
}}, now_ms=now_ms)
assert bt.splitlines()[:4] == ["## Career [Career]", "- 7 drafted, waiting for you to submit", "- To submit: 7, Applied: 2",
                               "- Submit: Acme, Security Intern"], bt
assert "## Kalshi scanner [Trading]  (STALE: last sent" in bt and "- x: 1 of 4" in bt
assert chief.format_boards({}) == "No project boards yet."
print("chief boards: ok")
