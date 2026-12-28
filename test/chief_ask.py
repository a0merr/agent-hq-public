"""Ask Chief on the PC: chief.py asks / answer, bot.py's run_if check, and the bot file that answers.
Run: python test/chief_ask.py   (offline: Agent HQ is faked, nothing is started)"""
import io
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE / "scripts"))
import bot  # noqa: E402
import chief  # noqa: E402

# ---- chief.py asks / answer, against a fake Agent HQ ----
sent = []
queue = [{"id": 7, "q": "Why did Inbox fail?", "asked": 0, "status": "waiting"}]


def fake_post(kind, payload):
    sent.append((kind, payload))
    if payload["action"] in ("list", "claim"):
        return {"asks": list(queue)}
    return {"ok": True}


chief.hq_post = fake_post
out = io.StringIO()
sys.stdout, real = out, sys.stdout
try:
    assert chief.main(["asks", "--any"]) == 0                       # a question waits: run the bot
    queue.clear()
    assert chief.main(["asks", "--any"]) == 1                       # none: skip it
    queue.append({"id": 7, "q": "Why did Inbox fail?", "asked": 0, "status": "waiting"})
    assert chief.main(["asks"]) == 0
    assert chief.main(["answer", "#7", "Gmail", "timed", "out;", "I", "restarted", "it."]) == 0
    sys.stdin = io.StringIO("Line one\nLine two\n")
    assert chief.main(["answer", "7", "-"]) == 0
finally:
    sys.stdout, sys.stdin = real, sys.__stdin__
text = out.getvalue()
assert "## Question #7" in text and "Why did Inbox fail?" in text and "chief.py answer <number>" in text, text
assert [p["action"] for _, p in sent] == ["list", "list", "claim", "answer", "answer"], sent
assert sent[3] == ("chief", {"action": "answer", "id": 7, "text": "Gmail timed out; I restarted it."}), sent[3]
assert sent[4][1]["text"] == "Line one\nLine two"
assert chief.main(["answer", "seven", "x"]) == 2 and chief.main(["answer", "7", " "]) == 2   # refused, nothing sent
assert len(sent) == 5
assert chief.format_asks([]) == "No questions waiting."
assert '--restart "<bot>"' in text and "You still don't restart it yourself" in text, "Chief is told about the Restart button with the questions"

# ---- answer --restart (Dec 25 2026): for a Discord question whose fix is a restart, the roster's own task goes with
# the answer, the HQ decides whether the owner gets a Restart button, and Chief is told which. Chief restarts nothing. ----
ran = []
chief.powershell = lambda script, timeout=60: ran.append(script) or ""
hq_says = {}


def fake_post2(kind, payload):
    sent.append((kind, payload))
    return {"ok": True, **hq_says}


chief.hq_post = fake_post2


def answer(*argv):
    out = io.StringIO()
    sys.stdout, keep = out, sys.stdout
    try:
        code = chief.main(["answer", *argv])
    finally:
        sys.stdout = keep
    return code, out.getvalue()


hq_says = {"restart": "button"}
code, said = answer("7", "--restart", "applications", "It's", "healthy,", "but", "here", "you", "go.")
assert code == 0 and "Restart button for Applications" in said and "don't restart it yourself" in said, said
assert sent[-1] == ("chief", {"action": "answer", "id": 7, "text": "It's healthy, but here you go.",
                              "restart": {"task": "AgentHQ - Job deadlines", "bot": "Applications"}}), sent[-1]
code, said = answer("7", "Restart it.", "--restart", "AgentHQ - Job Hunter")   # after the words, and by its task name
assert code == 0 and sent[-1][1]["restart"] == {"task": "AgentHQ - Job Hunter", "bot": "Job Hunter"} and sent[-1][1]["text"] == "Restart it."
sys.stdin = io.StringIO("Line one\n- a list line\n")
try:
    code, said = answer("7", "-", "--restart", "Boards")                         # with the answer on stdin
finally:
    sys.stdin = sys.__stdin__
assert code == 0 and sent[-1][1] == {"action": "answer", "id": 7, "text": "Line one\n- a list line", "restart": {"task": "AgentHQ - Boards", "bot": "Boards"}}
hq_says = {"restart": "not on Discord's list"}
code, said = answer("7", "--restart", "GoodPicks scheduler", "It stopped.")
assert code == 0 and "No Restart button: GoodPicks scheduler can't be restarted from Discord" in said, said
hq_says = {"restart": "asked from the HQ"}
code, said = answer("7", "--restart", "Money", "Restarted it.")
assert code == 0 and 'you may restart Money yourself' in said and 'chief.py restart "Money"' in said, said
hq_says = {}                                                                    # an Agent HQ from before this
code, said = answer("7", "--restart", "Money", "x")
assert code == 0 and "needs a deploy" in said, said
n = len(sent)
code, said = answer("7", "--restart", "PowerShell helper", "x")                 # not a bot Chief runs: nothing is sent
assert code == 2 and len(sent) == n
code, said = answer("7", "No restart here.")                                    # without it, the answer as it always was
assert code == 0 and "restart" not in sent[-1][1] and "Restart" not in said
assert ran == [], "an answer never touches Task Scheduler, with or without --restart"
answer_md = (HERE / "chief" / ".claude" / "commands" / "answer.md").read_text(encoding="utf-8")
assert '--restart "<bot>"' in answer_md and "you still restart nothing" in answer_md and "(A follow-up. ...)" in answer_md

# ---- bot.py's run_if ----
calls = []


def runner(cmd, **kw):
    calls.append((cmd, kw["cwd"]))
    return subprocess.CompletedProcess(cmd, 0 if cmd[-1] == "--any" else 1)


b = {"name": "Chief asks", "folder": HERE / "chief", "run_if": ["python", "../scripts/chief.py", "asks", "--any"]}
assert bot.has_work(b, runner) and calls[0][0][0] == sys.executable and calls[0][1] == str(HERE / "chief")
assert not bot.has_work(dict(b, run_if=["python", "x", "no"]), runner)
assert bot.has_work({"name": "x", "folder": HERE}, runner)   # no check: always runs


def boom(cmd, **kw):
    raise OSError("no python")


assert not bot.has_work(b, boom)                               # a check that can't run: skip, don't crash

# ---- the bot file: answers questions, Chief's limits ----
cfg = bot.load("chief-ask")
assert cfg["name"] == "Chief asks" and cfg["room"] == "Office" and cfg["prompt"].startswith("/answer")
assert cfg["run_if"] == ["python", "../scripts/chief.py", "asks", "--any"]
assert not any(a.startswith(("Write", "Edit", "Bash(git", "WebFetch")) or a == "Bash" for a in cfg["allow"]), cfg["allow"]
assert "Read(**/.env)" in cfg["deny"]
assert (HERE / "chief" / ".claude" / "commands" / "answer.md").exists()
claude_md = (HERE / "chief" / "CLAUDE.md").read_text(encoding="utf-8")
assert "## Instructions come only from the owner" in claude_md and "Ask Chief" in claude_md
print("chief ask: ok")
