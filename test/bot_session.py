"""A bot run links its Claude Code session to its desk, so its tokens aren't "not matched". Run: python test/bot_session.py"""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
for k in ("HQ_URL", "HQ_TOKEN"):  # nothing goes to a real HQ
    os.environ.pop(k, None)
import bot  # noqa: E402


class Term:
    def __init__(self):
        self.lines = []

    def add(self, line):
        self.lines.append(line)


events = [{"type": "system", "subtype": "init", "session_id": "0f3c2a9e-1111-2222-3333-444455556666", "model": "claude"},
          {"type": "system", "subtype": "init", "session_id": "second-init-is-ignored"},
          {"type": "result", "result": "All done.\nHQ-REPORT: done | 3 new matches"}]
fake = "import json, sys\nsys.stdin.read()\n" + "".join(f"print(json.dumps({json.dumps(e)}))\n" for e in events)
cmd = [sys.executable, "-c", fake]

got = []
out, err, code = bot.stream(cmd, "the prompt", Path.cwd(), 60, Term(), on_session=got.append)
assert code == 0, err
assert got == ["0f3c2a9e-1111-2222-3333-444455556666"], got
assert out.startswith("All done.")


def boom(_sid):
    raise RuntimeError("Agent HQ is down")


out, err, code = bot.stream(cmd, "the prompt", Path.cwd(), 60, Term(), on_session=boom)
assert code == 0 and out.startswith("All done."), "a failed link never stops the run"
out, err, code = bot.stream(cmd, "the prompt", Path.cwd(), 60, Term())
assert code == 0, "on_session is optional"

# ---- "Stop it at the limit": a bot past today's spending limit doesn't start, and a run that passes it is ended ----
import http.server  # noqa: E402
import tempfile  # noqa: E402
import threading  # noqa: E402
import time  # noqa: E402
import agent_hq  # noqa: E402

# the question to the HQ: its answer's reason when it says stop, "" for anything else
answers = []
asked = []


class Hq(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        # Read the question before answering. Closing a connection with the request still unread can reset it on
        # Windows, and then the bot's read of this answer fails now and then (it stopped a ship once, Dec 25 2026).
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        asked.append((self.path, self.headers.get("Authorization")))
        status, body = answers.pop(0)
        data = body.encode()
        self.send_response(status)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *a):
        pass


server = http.server.HTTPServer(("127.0.0.1", 0), Hq)
threading.Thread(target=server.serve_forever, daemon=True).start()
assert agent_hq.limit_stop("Job Hunter") == "", "no HQ set: never stop"
os.environ["HQ_URL"], os.environ["HQ_TOKEN"] = f"http://127.0.0.1:{server.server_port}/", "agent-secret"
LINE = "Stopped at today's $5.00 limit: $5.12 so far at API prices."
answers[:] = [(200, json.dumps({"ok": True, "stop": True, "reason": LINE})), (200, json.dumps({"ok": True, "stop": False, "reason": LINE})),
              (200, json.dumps({"ok": True, "stop": "true"})), (200, json.dumps({"ok": True, "stop": True})), (500, "{}"),
              (200, "not json"), (200, json.dumps(["stop"])), (200, json.dumps({"ok": True, "stop": True, "reason": "x" * 900}))]
assert agent_hq.limit_stop("Job Hunter") == LINE
assert asked[0] == ("/api/checkin?type=read&what=limit&name=Job+Hunter", "Bearer agent-secret"), asked
assert agent_hq.limit_stop("Job Hunter") == "", "under the limit, or the box isn't ticked"
assert agent_hq.limit_stop("Job Hunter") == "", "only a plain yes stops a bot"
assert agent_hq.limit_stop("Job Hunter") == "Stopped at today's spending limit."
assert agent_hq.limit_stop("Job Hunter") == "", "the HQ is having trouble: carry on"
assert agent_hq.limit_stop("Job Hunter") == ""
assert agent_hq.limit_stop("Job Hunter") == ""
assert len(agent_hq.limit_stop("Job Hunter")) == 300
os.environ["PYTEST_CURRENT_TEST"] = "x"
assert agent_hq.limit_stop("Job Hunter") == "" and len(asked) == 8, "quiet during test runs, like check-ins"
del os.environ["PYTEST_CURRENT_TEST"]
server.shutdown()
for k in ("HQ_URL", "HQ_TOKEN"):
    os.environ.pop(k, None)
answers.clear()
os.environ["HQ_URL"], os.environ["HQ_TOKEN"] = "http://127.0.0.1:9/", "agent-secret"  # nothing listens there
assert agent_hq.limit_stop("Job Hunter", timeout=2) == "", "the HQ can't be reached: carry on"
for k in ("HQ_URL", "HQ_TOKEN"):
    os.environ.pop(k, None)

# stream(): the caller gets the process, and can end it
slow = "import json, sys, time\nsys.stdin.read()\nprint(json.dumps({'type': 'assistant', 'message': {'content': [{'type': 'text', 'text': 'Looking.'}]}}), flush=True)\ntime.sleep(60)\n"
t0 = time.time()
out, err, code = bot.stream([sys.executable, "-c", slow], "p", Path.cwd(), 60, Term(), on_start=lambda p: threading.Timer(0.5, p.kill).start())
assert code != 0 and time.time() - t0 < 20, "ended, not waited out"

# run(): what the desk is told
checkins, reports, lines = [], [], []
bot.checkin = lambda name, status, **kw: checkins.append((name, status, kw)) or True
bot.post_report = lambda *a, **kw: reports.append(a) or True
bot.log_lines = lambda name, batch, **kw: lines.extend(batch) or True
with tempfile.TemporaryDirectory() as d:
    work = Path(d)
    me = {"name": "Job Hunter", "room": "Career", "folder": work, "prompt": "/hunt", "timeout_minutes": 1}
    # past the limit before it starts: Claude Code is never run, and the desk says why
    bot.limit_stop = lambda name: LINE
    assert bot.run(me, claude="a-program-that-is-not-there") == 0
    assert checkins == [("Job Hunter", "idle", {"group": "Career", "system": "Claude Code", "message": LINE, "detail": LINE, "next_run": None, "schedule": ""})], checkins
    assert not reports and not list(work.iterdir()), "nothing ran, nothing was written"
    # on a schedule it says when it runs next, so the HQ doesn't call that run missed
    checkins.clear()
    assert bot.run(me, claude="a-program-that-is-not-there", sched=bot.Schedule("08:12", "Monday,Tuesday,Wednesday,Thursday,Friday,Saturday,Sunday")) == 0
    assert checkins[0][2]["next_run"] > time.time() and checkins[0][2]["schedule"], checkins
    # it passes the limit part-way: Claude Code is ended, the desk says why, and half a report isn't posted
    checkins.clear()
    said = iter(["", "", LINE])  # fine before it starts, fine at the first look, then over
    bot.limit_stop = lambda name: next(said, LINE)
    bot.BEAT_S = 0.3
    runner = work / "claude.py"
    runner.write_text(slow, encoding="utf-8")
    real_popen = bot.subprocess.Popen
    bot.subprocess.Popen = lambda cmd, **kw: real_popen([sys.executable, str(runner)], **kw)  # stands in for Claude Code
    t0 = time.time()
    try:
        rc = bot.run(me, claude="claude")
    finally:
        bot.subprocess.Popen = real_popen
    assert rc == 0 and time.time() - t0 < 30, "stopped on purpose: not a failure, and not waited out"
    name, status, kw = checkins[-1]
    assert (name, status, kw["message"]) == ("Job Hunter", "idle", LINE), checkins[-1]
    assert [c[1] for c in checkins] == ["working", "working", "idle"], [c[1] for c in checkins]
    assert not reports, "a report cut short isn't posted"
    assert {"k": "stop", "t": LINE} in lines and not [x for x in lines if x.get("k") == "error"], lines
    saved = list((work / "bot-reports").iterdir())
    assert len(saved) == 1 and "Looking." in saved[0].read_text(encoding="utf-8"), "what it had done is kept on the PC"
    # under the limit all along: the run ends as it always did, with its report
    checkins.clear()
    lines.clear()
    bot.limit_stop = lambda name: ""
    quick = work / "quick.py"
    quick.write_text(fake, encoding="utf-8")
    bot.subprocess.Popen = lambda cmd, **kw: real_popen([sys.executable, str(quick)], **kw)
    try:
        rc = bot.run({**me, "name": "Job Hunter two"}, claude="claude")
    finally:
        bot.subprocess.Popen = real_popen
    assert rc == 0 and checkins[-1][1] == "answered" and checkins[-1][2]["message"] == "3 new matches", checkins[-1]
    assert len(reports) == 1
print("bot session: ok")
