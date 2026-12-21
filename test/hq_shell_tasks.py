"""Run now / Restart / Stop on the PC helper. Run: python test/hq_shell_tasks.py"""
import json, sys, tempfile, types
from pathlib import Path
sys.path.insert(0, sys.argv[1] if len(sys.argv) > 1 else str(Path(__file__).resolve().parent.parent / "scripts"))
import hq_shell
from hq_shell import Tasks

calls = []
state = {"AgentHQ - Job Hunter": "Ready", "AgentHQ - PowerShell helper": "Running", "AgentHQ - GoodPicks scheduler": "Running"}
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
    t = Tasks(run=fake, bots_dir=d / "bots", logs_dir=d / "logs", sleep=lambda s: None)
    names = [x["name"] for x in t.act("list", "")["tasks"]]
    assert names == ["AgentHQ - GoodPicks scheduler", "AgentHQ - Job Hunter", "AgentHQ - PowerShell helper"], names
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
    r = t.act("stop", "AgentHQ - GoodPicks scheduler")
    assert r["ok"] and state["AgentHQ - GoodPicks scheduler"] == "Ready"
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

    # desks: a task can run desks with other names
    state["AgentHQ - Inbox"] = "Running"
    state["AgentHQ - Job deadlines"] = "Ready"
    by = {x["name"]: x for x in t.list()}
    assert by["AgentHQ - Inbox"]["bots"] == ["Inbox", "Calendar"]
    assert by["AgentHQ - Job deadlines"]["bots"] == ["Applications"]
    assert by["AgentHQ - Job Hunter"]["bots"] == ["Job Hunter"]

    # Restart: a running task is ended, then started again
    calls.clear()
    r = t.act("restart", "AgentHQ - Inbox")
    assert r["ok"] and "Inbox and Calendar run together" in r["note"], r
    ends = [c for c in calls if c[:2] == ["schtasks", "/End"]]
    runs = [c for c in calls if c[:2] == ["schtasks", "/Run"]]
    assert ends == [["schtasks", "/End", "/TN", "AgentHQ - Inbox"]] and runs == [["schtasks", "/Run", "/TN", "AgentHQ - Inbox"]]
    assert calls.index(ends[0]) < calls.index(runs[0])
    assert state["AgentHQ - Inbox"] == "Running"
    # Restart on a task that isn't running just starts it
    r = t.act("restart", "AgentHQ - Job deadlines")
    assert r["ok"] and r["note"] == "Started.", r
    # Restart resets bot.py's "already ran today" too
    (d / "logs" / "bot-job-hunter.lastrun").write_text("1797345166")
    state["AgentHQ - Job Hunter"] = "Running"
    r = t.act("restart", "AgentHQ - Job Hunter")
    assert r["ok"] and r["note"] == "Restarted. It checks in again within a minute.", r
    assert (d / "logs" / "bot-job-hunter.lastrun").read_text() == "0"
    # a task that won't end isn't started a second time
    def stuck(args, timeout=30):
        if args[:2] == ["schtasks", "/End"]:
            calls.append(args)
            return types.SimpleNamespace(returncode=0, stdout="SUCCESS", stderr="")
        return fake(args)
    calls.clear()
    r = Tasks(run=stuck, bots_dir=d / "bots", logs_dir=d / "logs", sleep=lambda s: None).act("restart", "AgentHQ - Inbox")
    assert not r["ok"] and "didn't stop in time" in r["error"], r
    assert not [c for c in calls if c[:2] == ["schtasks", "/Run"]]
    assert t.act("restart", "AgentHQ - PowerShell helper")["ok"] is False

    # the helper answers on its socket with the request id
    sent = []
    h = hq_shell.Helper.__new__(hq_shell.Helper)
    h.tasks = t
    h.send = sent.append
    h.task({"t": "task", "id": "abc", "action": "list", "email": "a@b.c"})
    assert sent[0]["t"] == "task" and sent[0]["id"] == "abc" and sent[0]["ok"]
# Open / Show in folder: viewer files in your user folder only
from hq_shell import Files
with tempfile.TemporaryDirectory() as d:
    home = Path(d) / "andre"
    ep = home / "Documents" / "my-channel" / "episodes" / "ep00-test" / "out"
    ep.mkdir(parents=True)
    (ep / "final.mp4").write_bytes(b"x")
    (ep / "run.bat").write_text("echo hi")
    outside = Path(d) / "elsewhere.mp4"
    outside.write_bytes(b"x")
    opened, ran = [], []
    f = Files(home=home, opener=opened.append, run=lambda a, timeout=30: ran.append(a), windows=True)
    r = f.act("open", str(ep / "final.mp4"))
    assert r["ok"] and r["note"] == "Opened final.mp4 on your PC.", r
    assert opened == [(ep / "final.mp4").resolve()]
    assert "doesn't open .bat" in f.act("open", str(ep / "run.bat"))["error"], "never runs programs or scripts"
    assert "user folder" in f.act("open", str(outside))["error"]
    assert "user folder" in f.act("open", str(ep / ".." / ".." / ".." / ".." / ".." / ".." / "elsewhere.mp4"))["error"], "no climbing out"
    assert "isn't on this PC" in f.act("open", str(ep / "gone.mp4"))["error"]
    assert "folder" in f.act("open", str(ep))["error"]
    assert f.act("open", "final.mp4")["ok"] is False, "full paths only"
    assert f.act("format", str(ep / "final.mp4"))["ok"] is False
    assert f.act("open", str(ep / "final.mp4") + "\n")["ok"] is False
    r = f.act("reveal", str(ep / "run.bat"))
    assert r["ok"] and ran[-1] == ["explorer.exe", f"/select,{(ep / 'run.bat').resolve()}"], ran
    assert f.act("reveal", str(ep))["ok"] and ran[-1] == ["explorer.exe", str(ep.resolve())]
    assert "Windows only" in Files(home=home, windows=False).act("open", str(ep / "final.mp4"))["error"]
    assert len(opened) == 1
    # through the helper: the path rides in "path"
    hq_shell.log = lambda text: None  # keep test lines out of your real logs\shell.log
    sent = []
    h = hq_shell.Helper.__new__(hq_shell.Helper)
    h.tasks, h.files, h.send = None, f, sent.append
    h.task({"t": "task", "id": "x1", "action": "open", "path": str(ep / "final.mp4"), "email": "a@b.c"})
    assert sent[0]["id"] == "x1" and sent[0]["ok"], sent
# Read log: the end of the log file the task writes, only from agent-hq\\logs, secrets hidden
with tempfile.TemporaryDirectory() as d:
    d = Path(d)
    logs = d / "logs"
    logs.mkdir()
    (logs / "job-deadlines.log").write_text("\n".join(f"line {i}" for i in range(200)) + "\nTraceback: token=abc123secret failed\n", encoding="utf-8")
    outside = d / "elsewhere.log"
    outside.write_text("private")
    args = {"AgentHQ - Job deadlines": f'"C:\\x\\run_hidden.py" "{logs / "job-deadlines.log"}" "C:\\x\\job_deadlines.py"',
            "AgentHQ - Money": f'"C:\\x\\run_hidden.py" "{outside}" "C:\\x\\money.py"',
            "AgentHQ - PowerShell helper": f'"C:\\x\\run_hidden.py" "{logs / "shell-helper.log"}" "C:\\x\\hq_shell.py"'}
    def runlog(a, timeout=30):
        if a[0] == "powershell.exe" and "Get-ScheduledTask -TaskName 'AgentHQ - *'" in a[-1]:
            rows = [{"name": n, "state": "Running"} for n in args]
            return types.SimpleNamespace(returncode=0, stdout=json.dumps(rows), stderr="")
        for n, s in args.items():
            if f"-TaskName '{n}'" in a[-1]:
                return types.SimpleNamespace(returncode=0, stdout=s + "\n", stderr="")
        return types.SimpleNamespace(returncode=0, stdout="", stderr="")
    tl = Tasks(run=runlog, bots_dir=d / "bots", logs_dir=logs)
    r = tl.act("log", "AgentHQ - Job deadlines")
    assert r["ok"] and r["note"] == "The last 80 lines of logs\\job-deadlines.log", r
    lines = r["text"].splitlines()
    assert len(lines) == 80 and lines[0] == "line 121" and lines[-1] == "Traceback: token=[hidden] failed", lines[-3:]
    assert "abc123secret" not in r["text"]
    assert "doesn't write a log" in tl.act("log", "AgentHQ - Money")["error"], "only files in agent-hq\\logs"
    assert "no log yet" in tl.act("log", "AgentHQ - PowerShell helper")["error"], "reading its own log is fine; there isn't one here"
    assert hq_shell.task_args_script("AgentHQ - the owner's bot").count("'the owner''s bot'") == 0 and "the owner''s bot" in hq_shell.task_args_script("AgentHQ - the owner's bot")

# Mark applied: the Applications bot changes the tracker, then its desk checks again
import job_deadlines
seen_keys, restarts = [], []
job_deadlines.mark_applied = lambda key: (seen_keys.append(key), {"ok": True, "note": "Marked Acme applied in the tracker."})[1]
class FakeTasks:
    def act(self, action, name):
        restarts.append((action, name))
        return {"ok": True}
h = hq_shell.Helper.__new__(hq_shell.Helper)
h.tasks, h.files, sent = FakeTasks(), None, []
h.send = sent.append
h.task({"t": "task", "id": "m1", "action": "applied", "key": "0123456789abcdef", "email": "a@b.c"})
assert seen_keys == ["0123456789abcdef"] and restarts == [("restart", "AgentHQ - Job deadlines")], (seen_keys, restarts)
assert sent[-1]["ok"] and sent[-1]["note"] == "Marked Acme applied in the tracker. The Applications desk updates in a minute.", sent
# Draft application: the Career agent starts on that match (job_drafts.start); nothing restarts
import job_drafts
drafted, restarts = [], []
job_drafts.start = lambda key: (drafted.append(key), {"ok": True, "note": "The Career agent is drafting Acme: Intern."})[1]
h = hq_shell.Helper.__new__(hq_shell.Helper)
h.tasks, h.files, sent = FakeTasks(), None, []
h.send = sent.append
h.task({"t": "task", "id": "d1", "action": "draft", "key": "fedcba9876543210", "email": "a@b.c"})
assert drafted == ["fedcba9876543210"] and restarts == [] and sent[-1] == {"t": "task", "id": "d1", "ok": True,
                                                                         "note": "The Career agent is drafting Acme: Intern."}, (drafted, sent)
# Log a bet: the Money bot's code logs it, then the Money desk refreshes
import money
logged, restarts = [], []
money.log_bet = lambda bet: (logged.append(bet), {"ok": True, "note": "Logged bet #9."})[1]
h = hq_shell.Helper.__new__(hq_shell.Helper)
h.tasks, h.files, sent = FakeTasks(), None, []
h.send = sent.append
h.task({"t": "task", "id": "b1", "action": "bet", "bet": {"ticker": "KXHIGHNY-26DEC18-B45.5", "side": "no"}, "email": "a@b.c"})
assert logged == [{"ticker": "KXHIGHNY-26DEC18-B45.5", "side": "no"}] and ("restart", "AgentHQ - Money") in restarts and sent[-1]["ok"], (logged, restarts, sent)
print("hq_shell tasks test passed")
