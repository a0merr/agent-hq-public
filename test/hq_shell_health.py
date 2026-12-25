"""PC health: what the helper tells the HQ about this PC (scripts/hq_shell.py pc_health).
Run: python test/hq_shell_health.py
On Windows the last line also says what this PC answered for real (counts only), so a ship shows the check works."""
import json, os, re, subprocess, sys, time, types
from pathlib import Path
sys.path.insert(0, sys.argv[1] if len(sys.argv) > 1 else str(Path(__file__).resolve().parent.parent / "scripts"))
import hq_shell

asked = []
def answers(raw):
    def run(args, timeout=30):
        asked.append((args, timeout))
        return types.SimpleNamespace(returncode=0, stdout=raw if isinstance(raw, str) else json.dumps(raw), stderr="")
    return run

DAY, MIN = 86_400_000, 60_000
T = 1_798_000_000_000
WHEA, KP, EL, WER = "Microsoft-Windows-WHEA-Logger", "Microsoft-Windows-Kernel-Power", "EventLog", "Microsoft-Windows-WER-SystemErrorReporting"
def ev(t, eid, src, lvl=4, m=""):
    return {"t": t, "id": eid, "src": src, "lvl": lvl, "m": m}

# ---- a PC like the one this was written for: two kinds of device with a driver problem, a healthy disk with room,
# five WHEA notes (information only), two shutdowns without warning (each written twice by Windows), no update waiting
real = {
    "dev": [{"n": "Microsoft Basic Display Adapter", "c": 10}, {"n": "UCM-UCSI ACPI Device", "c": 31}, {"n": "UCM-UCSI ACPI Device", "c": 31}],
    "disk": [{"n": "Example NVMe 1TB", "h": "Healthy"}],
    "vol": [{"d": "C:", "size": 999_558_262_784.0, "free": 612_000_000_000.0}],
    "ev": [ev(T - 5 * DAY, 3, WHEA), ev(T - 4 * DAY, 3, WHEA), ev(T - 3 * DAY, 3, WHEA), ev(T - 2 * DAY, 3, WHEA), ev(T - 2 * DAY + 5, 3, WHEA),
           ev(T - 2 * DAY + 9_000, 6008, EL, 2), ev(T - 2 * DAY, 41, KP, 1), ev(T - DAY, 6008, EL, 2), ev(T - DAY - 4_000, 41, KP, 1)],
    "reboot": False,
}
r = hq_shell.pc_health(run=answers(real))
assert r == {"ok": True, "health": {
    "days": 7, "parts": ["dev", "disk", "vol", "ev", "reboot"],
    "devices": [{"name": "Microsoft Basic Display Adapter", "code": 10, "n": 1}, {"name": "UCM-UCSI ACPI Device", "code": 31, "n": 2}],
    "disks": [], "low": [], "crashes": {"n": 2, "last": T - DAY - 4_000}, "reboot": False}}, r

# ---- the one PowerShell call: it reads, with a time limit shorter than the HQ's wait, and stays one argument
args, timeout = asked[-1]
assert args[:4] == ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command"] and len(args) == 5, args[:4]
script = args[4]
assert script == hq_shell.HEALTH_SCRIPT and timeout == hq_shell.HEALTH_TIMEOUT == 20
assert '"' not in script and "\n" not in script, "no double quotes or line breaks: Windows passes it as one argument"
assert script.count("{") == script.count("}") and script.count("(") == script.count(")") and script.count("'") % 2 == 0
# every Word-Word in it: the commands it runs, and the pieces of the one log source it names (Microsoft-Windows-WHEA-Logger)
verbs = set(re.findall(r"\b([A-Za-z]+)-[A-Z][A-Za-z]+", script))
assert verbs == {"Get", "Where", "Select", "ForEach", "Test", "ConvertTo", "Microsoft", "WHEA"}, f"it only reads: {verbs}"
assert not re.search(r">|\bsc\b|Out-File|Set-Content|\.Delete\(|\.Kill\(", script.replace("->", "")), "and writes nothing"
assert "AddDays(-7)" in script and "-MaxEvents 300" in script
for part in ("$r.dev", "$r.disk", "$r.vol", "$r.ev", "$r.reboot"):
    assert script.count(f"{part} = $null") == 1, f"{part}: a part that fails is left out, not guessed"

# ---- devices: a fault counts; one you turned off (22) or unplugged (45) doesn't; names carry plain characters only
r = hq_shell.pc_health(run=answers({"dev": [
    {"n": "Intel(R) Wi-Fi 6E AX211 160MHz", "c": 43}, {"n": "Turned off by you", "c": 22}, {"n": "Unplugged", "c": 45}, {"n": "Fine", "c": 0},
    {"n": "<@1234> **ping** `x` [a](http://b)\r\n@everyone", "c": 28}, {"n": "", "c": 28}, {"n": None, "c": 28}, {"n": "Odd code", "c": 100},
    {"n": "Text code", "c": "ten"}, "not a device", {"n": "N" * 200, "c": 1}, {"n": "Float code", "c": 31.0}]}))
assert r["health"]["parts"] == ["dev"]
assert r["health"]["devices"] == [
    {"name": "1234 ping x a (http b) everyone", "code": 28, "n": 1}, {"name": "A device", "code": 28, "n": 2}, {"name": "Float code", "code": 31, "n": 1},
    {"name": "Intel(R) Wi-Fi 6E AX211 160MHz", "code": 43, "n": 1}, {"name": "N" * 60, "code": 1, "n": 1}], r["health"]["devices"]
assert set(r["health"]) == {"days", "parts", "devices"}, "what couldn't be read isn't reported as fine"
assert hq_shell.plain_name("  a\tb\u00ae\u2122  c  ") == "a b c" and hq_shell.plain_name(None) == "" and hq_shell.plain_name("x" * 59 + " y") == "x" * 59
many = hq_shell.pc_health(run=answers({"dev": [{"n": f"Device {i:02d}", "c": 10} for i in range(40)]}))["health"]["devices"]
assert len(many) == 20 and many[0]["name"] == "Device 00"

# ---- disks: only one that reports Warning or Unhealthy (as a word or as Windows' number), under a plain name
r = hq_shell.pc_health(run=answers({"disk": [{"n": "Example NVMe 1TB", "h": "Healthy"}, {"n": "Old <b>Drive</b>", "h": "Warning"}, {"n": "", "h": "unhealthy"},
                                            {"n": "Numbered", "h": 2}, {"n": "Numbered too", "h": "1"}, {"n": "Who knows", "h": "Unknown"}, {"n": "Zero", "h": 0}, None]}))
assert r["health"]["disks"] == [{"name": "Old b Drive b", "health": "Warning"}, {"name": "A disk", "health": "Unhealthy"},
                                {"name": "Numbered", "health": "Unhealthy"}, {"name": "Numbered too", "health": "Warning"}], r["health"]["disks"]

# ---- almost full: under 20 GB free and under 15% of the drive
GB = 2**30
r = hq_shell.pc_health(run=answers({"vol": [
    {"d": "C:", "size": 931 * GB, "free": 15.9 * GB}, {"d": "d:", "size": 30 * GB, "free": 3 * GB}, {"d": "E:", "size": 64 * GB, "free": 15 * GB},
    {"d": "F:", "size": 2000 * GB, "free": 20 * GB}, {"d": "G:", "size": 931 * GB, "free": 0}, {"d": "\\\\?\\Volume{1}", "size": 1 * GB, "free": 0},
    {"d": "H:", "size": "big", "free": 1}, {"d": "I:", "size": 0, "free": 0}, {"d": "J:", "size": 100 * GB, "free": -1}, {"d": "K:"}, "x"]}))
assert r["health"]["low"] == [{"drive": "C:", "free_gb": 15, "size_gb": 931}, {"drive": "D:", "free_gb": 3, "size_gb": 30},
                              {"drive": "G:", "free_gb": 0, "size_gb": 931}], r["health"]["low"]

# ---- the System log: hardware errors by how bad Windows says they are, blue screens with the last stop code, and
# shutdowns without warning counted once each (a blue screen isn't counted again as one)
BUG = "The computer has rebooted from a bugcheck.  The bugcheck was: 0x0000009f (0x0000000000000003, 0xffff8a0f3c2d1060). A dump was saved in: C:\\WINDOWS\\MEMORY.DMP."
r = hq_shell.pc_health(run=answers({"ev": [
    ev(T - 6 * DAY, 18, WHEA, 2), ev(T - 5 * DAY, 1, WHEA, 1), ev(T - 4 * DAY, 19, WHEA, 3), ev(T - 4 * DAY + 1, 17, WHEA, 3), ev(T - 4 * DAY + 2, 47, WHEA, 3),
    ev(T - 3 * DAY, 3, WHEA, 4), ev(T - 3 * DAY + 1, 3, WHEA, 0),
    ev(T - 2 * DAY, 41, KP, 1), ev(T - 2 * DAY + 2_000, 6008, EL, 2), ev(T - 2 * DAY + 3 * MIN, 1001, WER, 2, BUG),  # one blue screen, three events
    ev(T - DAY, 41, KP, 1), ev(T - DAY + 4 * MIN, 41, KP, 1),  # two shutdowns without warning, four minutes apart
    # another program's events with the same numbers, at times of their own, are none of these
    ev(T - 12 * 60 * MIN, 1001, "Microsoft-Windows-Dhcp-Client", 3, BUG), ev(T - 10 * 60 * MIN, 41, "Some-Other-Provider", 1), ev(T - 8 * 60 * MIN, 6008, "NotEventLog", 2),
    ev(0, 41, KP, 1), ev("soon", 41, KP, 1), ev(T - 7 * DAY, 1001, WER, 2, "The computer has rebooted from a bugcheck, and that is all."), None, "x"]}))
h = r["health"]
assert h["hardware"] == {"errors": 2, "warnings": 3, "last": T - 5 * DAY}, h
assert h["bluescreens"] == {"n": 2, "last": T - 2 * DAY + 3 * MIN, "code": 0x9F}, h
assert h["crashes"] == {"n": 2, "last": T - DAY + 4 * MIN}, h
assert "bugcheck" not in json.dumps(r) and "MEMORY" not in json.dumps(r) and "Dhcp" not in json.dumps(r), "no text from the log leaves the PC"
# corrected errors only, and a blue screen whose line has no stop code
h = hq_shell.pc_health(run=answers({"ev": [ev(T, 19, WHEA, 3), ev(T - 1, 1001, WER, 2, "rebooted")]}))["health"]
assert h["hardware"] == {"errors": 0, "warnings": 1, "last": T} and h["bluescreens"] == {"n": 1, "last": T - 1} and "crashes" not in h, h
# a quiet week: the part was read and found nothing
h = hq_shell.pc_health(run=answers({"ev": [], "reboot": True}))["health"]
assert h == {"days": 7, "parts": ["ev", "reboot"], "reboot": True}, h
assert hq_shell.health_events([]) == {} and hq_shell.health_events([ev(T, 3, WHEA, 4)]) == {}

# ---- a part that couldn't be read is left out, so the HQ can tell "nothing wrong" from "couldn't look"
h = hq_shell.pc_health(run=answers({"dev": None, "disk": [], "vol": None, "ev": None, "reboot": None}))["health"]
assert h == {"days": 7, "parts": ["disk"], "disks": []}, h
h = hq_shell.pc_health(run=answers({"dev": "none", "disk": {"n": "x"}, "vol": 3, "ev": [], "reboot": "False"}))["health"]
assert h == {"days": 7, "parts": ["ev"]}, h
assert hq_shell.pc_health(run=answers({"dev": None, "ev": None})) == {"ok": False, "error": "The PC health check couldn't read anything."}
for bad in ("", "not json", "[]", "3", "null", '"text"'):
    assert hq_shell.pc_health(run=answers(bad)) == {"ok": False, "error": "The PC health check gave no answer."}, bad
def slow(args, timeout=30):
    raise subprocess.TimeoutExpired(args, timeout)
def missing(args, timeout=30):
    raise FileNotFoundError("powershell.exe")
def garbled(args, timeout=30):
    raise UnicodeDecodeError("cp1252", b"\x81", 0, 1, "undefined")
for broken in (slow, missing, garbled):
    assert hq_shell.pc_health(run=broken) == {"ok": False, "error": "The PC health check took too long or couldn't start."}, broken

# ---- the helper answers the HQ's question with it, and with nothing else
class NoTasks:
    def act(self, action, name):
        raise AssertionError(f"health isn't a scheduled-task request: {action}")
hp = hq_shell.Helper.__new__(hq_shell.Helper)
hp.tasks, hp.files, sent = NoTasks(), None, []
hp.send = sent.append
found = hq_shell.pc_health
hq_shell.pc_health = lambda: {"ok": True, "health": {"days": 7, "parts": ["reboot"], "reboot": True}}
hp.task({"t": "task", "id": "h1", "action": "health", "name": "ignored", "email": "HQ"})
assert sent[-1] == {"t": "task", "id": "h1", "ok": True, "health": {"days": 7, "parts": ["reboot"], "reboot": True}}, sent
hq_shell.pc_health = lambda: {"ok": False, "error": "The PC health check gave no answer."}
hp.task({"t": "task", "id": "h2", "action": "health"})
assert sent[-1] == {"t": "task", "id": "h2", "ok": False, "error": "The PC health check gave no answer."}, sent
hq_shell.pc_health = found

# ---- for real
if os.name != "nt":
    assert hq_shell.pc_health() == {"ok": False, "error": "The PC health check only runs on Windows."}
    print("hq_shell health test passed")
else:
    # On Windows, ask this PC once. It doesn't fail the test (a slow PC shouldn't block a ship): the line below says
    # what came back, in counts only, so a broken check shows up where you'll see it.
    began = time.monotonic()
    try:
        r = hq_shell.pc_health()
    except Exception as exc:  # noqa: BLE001
        r = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
    took = time.monotonic() - began
    if r.get("ok"):
        h = r["health"]
        said = (f"parts={','.join(h['parts'])} devices={sum(d['n'] for d in h.get('devices', []))} disks={len(h.get('disks', []))} low={len(h.get('low', []))} "
                f"crashes={h.get('crashes', {}).get('n', 0)} bluescreens={h.get('bluescreens', {}).get('n', 0)} "
                f"hardware={h.get('hardware', {}).get('errors', 0)}+{h.get('hardware', {}).get('warnings', 0)} reboot={h.get('reboot')}")
    else:
        said = f"NOT WORKING HERE: {r.get('error')}"
    print(f"hq_shell health test passed; this PC answered in {took:.1f}s: {said}")
