"""Run now / Stop on the PC helper. Run: python test/hq_shell_tasks.py"""
import json, sys, tempfile, types
from pathlib import Path
sys.path.insert(0, sys.argv[1] if len(sys.argv) > 1 else str(Path(__file__).resolve().parent.parent / "scripts"))
import hq_shell
from hq_shell import Tasks

calls = []
state = {"AgentHQ - Job Hunter": "Ready", "AgentHQ - PowerShell helper": "Running", "AgentHQ - Example bot": "Running"}
def fake(args, timeout=30):
    calls.append(args)
    if args[0] == "powershell.exe":
        rows = [{"name": n, "state": s, "last": "", "result": 0, "next": ""} for n, s in state.items()]
        rows.append({"name": "Microsoft Defrag", "state": "Ready"})
        return types.SimpleNamespace(returncode=0, stdout=json.dumps(rows), stderr="")
    if args[:2] == ["schtasks", "/Run"]:
        state[args[3]] = "Running"
    if args[:2] == ["schtasks", "/End"]:
        state[args[3]] = "Ready"
    return types.SimpleNamespace(returncode=0, stdout="SUCCESS", stderr="")

with tempfile.TemporaryDirectory() as d:
    d = Path(d)
    (d / "bots").mkdir()
    (d / "bots" / "job-hunter.json").write_text(json.dumps({"name": "Job Hunter"}))
    t = Tasks(run=fake, bots_dir=d / "bots", logs_dir=d / "logs")
    names = [x["name"] for x in t.act("list", "")["tasks"]]
    assert names == ["AgentHQ - Example bot", "AgentHQ - Job Hunter", "AgentHQ - PowerShell helper"], names
    helper = [x for x in t.list() if x["bot"] == "PowerShell helper"][0]
    assert helper["control"] is False
    assert t.act("stop", "AgentHQ - PowerShell helper")["ok"] is False
    assert "no scheduled task" in t.act("run", "AgentHQ - Nope")["error"]
    assert t.act("run", "AgentHQ - Job; rm")["ok"] is False
    assert t.act("format", "AgentHQ - Job Hunter")["ok"] is False
    (d / "logs").mkdir()
    (d / "logs" / "bot-job-hunter.lastrun").write_text("1797345166")
    r = t.act("run", "AgentHQ - Job Hunter")
    assert r["ok"] and r["note"] == "Started.", r
    assert (d / "logs" / "bot-job-hunter.lastrun").read_text() == "0", "Run now isn't skipped as already done"
    assert ["schtasks", "/Run", "/TN", "AgentHQ - Job Hunter"] in calls
    assert t.act("run", "AgentHQ - Job Hunter")["error"].endswith("already running.")
    r = t.act("stop", "AgentHQ - Example bot")
    assert r["ok"] and state["AgentHQ - Example bot"] == "Ready"
    # one task comes back as an object, not a list
    one = lambda a, timeout=30: types.SimpleNamespace(returncode=0, stdout=json.dumps({"name": "AgentHQ - Job Hunter", "state": "Ready"}), stderr="")
    assert len(Tasks(run=one, bots_dir=d / "bots").list()) == 1
    state["AgentHQ - Job Hunter"] = "Ready"
    # Task Scheduler refuses
    def refuse(a, timeout=30):
        if a[0] == "schtasks":
            return types.SimpleNamespace(returncode=1, stdout="", stderr="ERROR: Access is denied.")
        return fake(a)
    assert "Access is denied" in Tasks(run=refuse, bots_dir=d / "bots", logs_dir=d / "logs").act("run", "AgentHQ - Job Hunter")["error"]

    # the helper answers on its socket with the request id
    sent = []
    h = hq_shell.Helper.__new__(hq_shell.Helper)
    h.tasks = t
    h.send = sent.append
    h.task({"t": "task", "id": "abc", "action": "list", "email": "a@b.c"})
    assert sent[0]["t"] == "task" and sent[0]["id"] == "abc" and sent[0]["ok"]
print("hq_shell tasks test passed")
