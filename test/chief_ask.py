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
