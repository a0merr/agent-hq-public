"""The PC helper names its PC as it connects, so the HQ can tell this PC connecting again from a second PC's helper,
and a helper the HQ refuses because another PC has the connection waits instead of fighting for it.
Run: python test/hq_shell_host.py"""
import json, sys, threading
from pathlib import Path
sys.path.insert(0, sys.argv[1] if len(sys.argv) > 1 else str(Path(__file__).resolve().parent.parent / "scripts"))
import hq_shell
from hq_shell import Helper, Refused, explain, host_header, pc_name

logged = []
hq_shell.log = logged.append  # keep test lines out of your real logs\shell.log
real_node = hq_shell.platform.node


def node(value):
    def fake():
        if isinstance(value, Exception):
            raise value
        return value
    hq_shell.platform.node = fake


try:
    # ---- the name: what a header can carry, and what the relay accepts (letters, digits, . _ -, at most 40) ----
    node("office-pc")
    assert pc_name() == "office-pc" and host_header() == {"X-HQ-Host": "office-pc"}
    node("Owner's PC (mini)")
    assert pc_name() == "Owner-s-PC--mini-"
    node("caf\u00e9-pc\r\nX-HQ-Role: page")
    assert pc_name() == "caf--pc--X-HQ-Role--page", "nothing that could start another header line"
    node("A" * 60)
    assert pc_name() == "A" * 40
    for nothing in ("", OSError("no name")):  # a PC that can't say connects as before, without one
        node(nothing)
        assert pc_name() == "" and host_header() == {}

    # ---- refused because another PC has the connection: said plainly ----
    body = json.dumps({"holder": "office-pc", "error": "Another PC (office-pc) is the HQ's PC right now, so this one waits."})
    said = explain(Refused(409, body))
    assert said.startswith("another PC (office-pc) is the HQ's PC right now, so this one waits"), said
    assert 'turn the "AgentHQ - PowerShell helper" task off on one of them' in said
    assert explain(Refused(409, "not json")).startswith("another PC is the HQ's PC right now"), "whatever the body holds"
    assert explain(Refused(409, "[1]")).startswith("another PC is the HQ's PC right now")
    assert "SHELL_TOKEN doesn't match" in explain(Refused(401, "")), "the other refusals read as before"

    # ---- connecting: the name goes with the token, and a refused helper asks again a minute later, not at once ----
    node("MINI")
    made, slept = [], []

    class FakeSocket:
        def __init__(self, url, headers, timeout=20):
            made.append(headers)
            if len(made) == 3:
                raise KeyboardInterrupt  # enough for this test
            raise Refused(409, body)

    def sleep(seconds):
        slept.append(seconds)

    hq_shell.WebSocket, real_sleep = FakeSocket, hq_shell.time.sleep
    hq_shell.time.sleep = sleep
    helper = object.__new__(Helper)
    helper.url, helper.token, helper.link, helper.shells, helper.lock = "wss://hq.example/x", "t", None, {}, threading.Lock()
    helper.linked, helper.hold_until = 0.0, 0.0
    try:
        helper.run()
    except KeyboardInterrupt:
        pass
    finally:
        hq_shell.time.sleep = real_sleep
    assert made[0] == {"Authorization": "Bearer t", "X-HQ-Host": "MINI"}, made[0]
    assert slept == [60, 60], slept
    assert len(logged) == 2 and all(line.startswith("the HQ refused this PC: another PC (office-pc)") for line in logged), logged
finally:
    hq_shell.platform.node = real_node

print("hq_shell host: ok")
