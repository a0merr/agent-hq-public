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
print("bot session: ok")
