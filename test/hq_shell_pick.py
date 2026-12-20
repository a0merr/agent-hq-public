"""Approve / Decline a GoodPicks pick through the PC helper. Run: python test/hq_shell_pick.py"""
import json, subprocess, sys, tempfile, types
from pathlib import Path
sys.path.insert(0, sys.argv[1] if len(sys.argv) > 1 else str(Path(__file__).resolve().parent.parent / "scripts"))
from hq_shell import review_pick

KEY = "0123456789abcdef"
calls = []
def answering(payload, code=0):
    def run(args, **kw):
        calls.append((args, kw))
        return types.SimpleNamespace(returncode=code, stdout="warming up\n" + json.dumps(payload) + "\n", stderr="")
    return run

with tempfile.TemporaryDirectory() as d:
    gb = Path(d)
    assert "isn't at" in review_pick(KEY, "approve", "a@b.c", run=answering({}), gb_dir=gb)["error"]
    (gb / "scripts").mkdir()
    (gb / "scripts" / "review_pick.py").write_text("# stand-in")
    r = review_pick(KEY, "approve", "owner@example.com", run=answering({"ok": True, "note": "Approved: X."}), gb_dir=gb)
    assert r == {"ok": True, "note": "Approved: X."}, r
    args, kw = calls[-1]
    assert args[1:] == [str(gb / "scripts" / "review_pick.py"), "--key", KEY, "--decision", "approve", "--actor", "owner@example.com"]
    assert kw["cwd"] == str(gb) and kw["timeout"] == 60 and "creationflags" in kw
    r = review_pick(KEY, "decline", "a", run=answering({"ok": False, "error": "X is already approved."}, 1), gb_dir=gb)
    assert r == {"ok": False, "error": "X is already approved."}, r
    n = len(calls)
    assert review_pick("bad", "approve", "a", run=answering({}), gb_dir=gb)["ok"] is False
    assert review_pick(KEY, "publish", "a", run=answering({}), gb_dir=gb)["ok"] is False
    assert len(calls) == n, "bad requests never reach GoodPicks"
    assert "didn't say" in review_pick(KEY, "approve", "a", run=answering("nonsense"), gb_dir=gb)["error"]
    def slow(args, **kw):
        raise subprocess.TimeoutExpired(args, 60)
    assert "too long" in review_pick(KEY, "approve", "a", run=slow, gb_dir=gb)["error"]
print("hq_shell pick: ok")
