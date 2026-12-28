"""Log watch: which log lines are errors, when an error is repeating, and what its desk says.
Run: python test/log_watch.py"""
import json
import os
import sys
import tempfile
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import hq_shell  # noqa: E402
import log_watch as lw  # noqa: E402


def at(text: str) -> float:
    return datetime.strptime(text, "%Y-%m-%d %H:%M:%S").timestamp()


NOW = at("2026-12-26 11:45:00")
CHI = ("[ERROR] Kalshi fetch error (KXHIGHCHI): 429 Client Error: Too Many Requests for url: "
       "https://api.elections.kalshi.com/trade-api/v2/markets?series_ticker=KXHIGHCHI&status=open&limit=23")

# ---------- which lines are errors ----------
log = "\n".join([
    "Traceback (most recent call last):",          # before any time is seen: skipped
    "OSError: nobody knows when",
    "",
    "=== 2026-12-26 09:00:00 starting C:\\bots\\server.py ===",
    "2026-12-26 09:00:05,120 [INFO] Fetching markets (Kalshi)...",
    f"2026-12-26 09:00:09,385 {CHI}",
    "2026-12-26 09:00:09,400 [INFO] 0 errors in 12 ERROR-free series",      # the word inside another isn't a level
    "2026-12-26 09:01:00,000 [ERROR] Dashboard feed failed: token=abcdef123456 was refused",
    "Traceback (most recent call last):",                                    # that logged error's own traceback
    '  File "server.py", line 52, in refresh_feed',
    "requests.exceptions.HTTPError: 401 Unauthorized",
    "2026-12-26 09:02:00,000 [INFO] Scan complete - 0 opportunities.",
    "Traceback (most recent call last):",                                    # printed with no logging line
    '  File "boards.py", line 465, in main',
    "KeyError: 'folder'",
    "C:\\bots\\job_deadlines.py:139: SyntaxWarning: invalid escape sequence",  # a warning, not an error
    "2026-12-26 09:03:00,000 CRITICAL: out of disk",
])
found = lw.errors_in(log)
assert [m for _, m in found] == [
    "Kalshi fetch error (KXHIGHCHI): 429 Client Error: Too Many Requests for url: https://api.elections.kalshi.com/...",
    "Dashboard feed failed: token=[hidden] was refused",
    "KeyError: 'folder'",
    "out of disk",
], found
assert [w for w, _ in found] == [at("2026-12-26 09:00:09"), at("2026-12-26 09:01:00"), at("2026-12-26 09:02:00"), at("2026-12-26 09:03:00")]
assert "abcdef123456" not in json.dumps(found), "a key in an error line never reaches the desk"
assert lw.errors_in("no times here\nValueError: x\n[ERROR] y") == []

# ---------- the same error, whatever its numbers ----------
sig = lw.signature
assert sig("Scan failed 3 times in a row: timeout after 10.5s") == sig("Scan failed 14 times in a row: timeout after 9s")
assert sig("Kalshi fetch error (KXHIGHCHI): 429") != sig("Kalshi fetch error (KXHIGHLAX): 429"), "another series is another error"
assert sig("GET https://a.example/x?id=1 failed") == sig("GET https://b.example/y failed") == "GET <url> failed"
assert sig("order 0xDEADBEEF and 9f86d081884c7d65 lost") == "order # and # lost"

# ---------- when an error is repeating ----------
every_minute = [(NOW - 60 * i, "Kalshi fetch error (KXHIGHCHI): 429") for i in range(40, 0, -1)]
got = lw.repeating(every_minute, NOW)
assert len(got) == 1 and (got[0]["count"], got[0]["first"], got[0]["last"]) == (40, NOW - 2400, NOW - 60)
assert lw.repeating(every_minute[-2:], NOW) == [], "twice isn't a pattern"
assert lw.repeating(every_minute, NOW + 3 * 3600) == [], "it stopped three hours ago: nothing to wait on you for"
assert lw.repeating(every_minute, NOW + 50 * 60) != [], "50 minutes after the last one it still counts as going"
old = [(NOW - 30 * 3600 - 60 * i, "boom") for i in range(5)]
assert lw.repeating(old + [(NOW - 60, "boom"), (NOW - 30, "boom")], NOW) == [], "only the last day counts: two there"
hourly = [(NOW - 3600 * i, "Inbox check failed: 500") for i in range(6, 0, -1)]   # a bot that runs hourly
assert lw.repeating(hourly, NOW + 3600) != [], "two hours since the last: within two and a half of its usual gaps"
assert lw.repeating(hourly, NOW + 2 * 3600) == [], "three hours: it has stopped"
two = lw.repeating(every_minute + [(NOW - 120 * i, "Kalshi fetch error (KXHIGHLAX): 429") for i in range(5, 0, -1)], NOW)
assert [e["count"] for e in two] == [40, 5], "most frequent first"
assert lw.repeating([(NOW + 3600, "from tomorrow")] * 5, NOW) == [], "a clock that is ahead doesn't count"

# ---------- which logs ----------
tmp = Path(tempfile.mkdtemp())
hq, home = tmp / "agent-hq", tmp / "home"
(hq / "chief").mkdir(parents=True)
(hq / "logs").mkdir()
(home / "goodpicks" / "data" / "logs").mkdir(parents=True)
(hq / "chief" / "roster.json").write_text(json.dumps({"bots": {
    "GoodPicks scheduler": {"task": "AgentHQ - GoodPicks scheduler", "log": "~/goodpicks/data/logs/scheduler.log"},
    "Price scanner": {"task": "AgentHQ - Price scanner", "log": "logs/scanner.log"},
    "Kalshi paper desk": {"task": "AgentHQ - Price scanner", "log": "logs/scanner.log"},
    "Money": {"task": "AgentHQ - Money", "log": "logs/money.log"},
    "Job Hunter": {"task": "AgentHQ - Job Hunter", "log": "logs/bot-job-hunter.log"}}}), encoding="utf-8")


def write(path: Path, text: str, age_hours: float = 0.0) -> None:
    path.write_text(text, encoding="utf-8")
    os.utime(path, (NOW - age_hours * 3600,) * 2)


scanner = hq / "logs" / "scanner.log"
stamp = lambda t: datetime.fromtimestamp(t).strftime("%Y-%m-%d %H:%M:%S")  # noqa: E731
write(scanner, "\n".join(f"{stamp(NOW - 67 * i)},385 {CHI}\n{stamp(NOW - 67 * i)},400 [INFO] Scan complete - 0 opportunities."
                         for i in range(30, 0, -1)))
write(hq / "logs" / "money.log", "=== 2026-12-26 11:18:58 starting money.py ===\nMoney: sent\n")
write(hq / "logs" / "bot-job-hunter.log", "2026-12-20 08:12:00 [ERROR] old trouble\n" * 5, age_hours=30)   # didn't run today
write(hq / "logs" / "bot-chief.log", "2026-12-26 11:00:00 [INFO] brief sent\n")                            # not in the roster
write(hq / "logs" / lw.OWN_LOG, "2026-12-26 11:00:00 [ERROR] its own log isn't read\n" * 5)
write(home / "goodpicks" / "data" / "logs" / "scheduler.log", "2026-12-26 11:40:00 [INFO] job done\n")
logs = lw.watched(NOW, hq, home)
assert {p.name: n for p, n in logs.items()} == {
    "scheduler.log": "GoodPicks scheduler", "scanner.log": "Price scanner and Kalshi paper desk",
    "money.log": "Money", "bot-chief.log": "bot-chief"}, logs
assert lw._names(["A", "B", "C"]) == "A and 2 more"
assert lw.watched(NOW, tmp / "nowhere", home) == {}

# ---------- what the desk says ----------
flagged, checked = lw.scan(NOW, hq, home)
assert checked == 4 and len(flagged) == 1 and flagged[0][0] == "Price scanner and Kalshi paper desk"
p = lw.plan(flagged, checked, NOW)
assert p["status"] == "needs_approval"
assert p["message"] == ("Price scanner and Kalshi paper desk: one error keeps repeating in the log: Kalshi fetch error "
                        "(KXHIGHCHI): # Client Error: Too Many Requests for url: <url>")[:140], p["message"]
item = p["ask"]["items"][0]
assert item["t"] == ("Price scanner and Kalshi paper desk: Kalshi fetch error (KXHIGHCHI): 429 Client Error: Too Many "
                     "Requests for url: https://api.elections.kalshi.com/...")[:140], item["t"]
assert item["s"] == f"30 times since {lw.clock(NOW - 67 * 30, NOW)}, last at {lw.clock(NOW - 67, NOW)}", item["s"]
assert len(item["t"]) <= 140 and len(item["s"]) <= 200 and len(p["message"]) <= 140 and len(p["detail"]) <= 500
assert "Read log" in p["ask"]["do"] and "more" not in p["ask"]
# the message doesn't move while the same error repeats, so Mark seen keeps it quiet
assert lw.plan(lw.scan(NOW + 600, hq, home)[0], 4, NOW + 600)["message"] == p["message"]
assert lw.clock(at("2026-12-25 15:56:00"), NOW) == "Fri 3:56 PM" and lw.clock(at("2026-12-26 09:05:00"), NOW) == "9:05 AM"

idle = lw.plan([], 4, NOW)
assert (idle["status"], idle["message"], idle["ask"]) == ("idle", "No bot is repeating an error (4 logs checked)", None)
assert lw.plan([], 1, NOW)["message"] == "No bot is repeating an error (1 log checked)"
e = {"sig": "boom #", "text": "boom 7", "count": 9, "first": NOW - 3000, "last": NOW - 60}
assert lw.plan([("Money", e), ("Money", dict(e, sig="bang"))], 4, NOW)["message"] == "Money: 2 errors keep repeating in the log"
many = lw.plan([(f"Bot {i}", dict(e, sig=f"boom {i}")) for i in range(13)], 13, NOW)
assert many["message"].startswith("13 errors keep repeating in 13 logs: Bot 0; Bot 1; ") and len(many["message"]) <= 140
assert (len(many["ask"]["items"]), many["ask"]["more"]) == (lw.MAX_ITEMS, 3)

# ---------- the check-in ----------
sent = []
post = lambda name, status, **kw: sent.append((name, status, kw)) or True  # noqa: E731
lw._last["message"] = None
out = lw.run_once(NOW, hq, home, post=post, every=lw.EVERY_SEC)
name, status, kw = sent[-1]
assert name == lw.desk_name() == hq_shell.LOG_WATCH_DESK and name.startswith("Log watch (") and name.endswith(")")
assert hq_shell.TASK_DESKS["AgentHQ - Log watch"] == [name], "Run now, Restart and Stop reach its card"
assert (status, kw["group"], kw["hold"], kw["log"], kw["alert_every_min"]) == ("needs_approval", "Ops", True, True, 180)
assert (kw["next_run"], kw["schedule"]) == (NOW + lw.EVERY_SEC + 120, "Every 10 minutes")
assert kw["ask"]["items"] == p["ask"]["items"] and out["checked"] == 4
lw.run_once(NOW + 600, hq, home, post=post, every=lw.EVERY_SEC)
assert sent[-1][2]["log"] is False, "the same message again isn't another terminal line"
lw.run_once(NOW + 4 * 3600, hq, home, post=post)   # the errors stopped: back to idle by itself
name, status, kw = sent[-1]
assert (status, kw["hold"], kw["ask"], kw["log"], kw["next_run"], kw["schedule"]) == ("idle", False, None, True, None, "")
# one log that can't be read doesn't stop the rest
(hq / "logs" / "broken.log").mkdir()
assert lw.scan(NOW, hq, home)[1] >= 4

print("log watch: ok")
