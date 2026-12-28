"""A check-in says which PC it comes from, so the HQ can show it and flag a bot running on two PCs (twoPcSync).
Run: python test/checkin_host.py"""
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
for k in ("HQ_URL", "HQ_TOKEN", "PYTEST_CURRENT_TEST"):  # nothing goes to a real HQ
    os.environ.pop(k, None)
import agent_hq  # noqa: E402

sent = []
agent_hq._post = lambda path, body, timeout=5: sent.append((path, body)) or True


def node(value):
    def fake():
        if isinstance(value, Exception):
            raise value
        return value
    agent_hq.platform.node = fake


real = agent_hq.platform.node
try:
    node("office-pc")
    assert agent_hq.checkin("Money", "idle", group="Money", message="All settled")
    path, body = sent[-1]
    assert path == "/api/checkin"
    assert body == {"name": "Money", "group": "Money", "system": "Python", "status": "idle", "message": "All settled",
                    "host": "office-pc"}, body

    node("A" * 60)  # the HQ keeps 40 characters
    agent_hq.checkin("Money", "idle")
    assert sent[-1][1]["host"] == "A" * 40

    for nothing in ("", OSError("no name")):  # a PC that can't say: the check-in goes out without one
        node(nothing)
        assert agent_hq.checkin("Money", "idle")
        assert "host" not in sent[-1][1], sent[-1][1]

    node("office-pc")
    count = len(sent)
    assert agent_hq.checkin("Money", "napping") is False and len(sent) == count, "an unknown status still sends nothing"
finally:
    agent_hq.platform.node = real

print("check-in host: ok")
