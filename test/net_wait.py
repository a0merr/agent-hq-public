"""The wait for the network before a bot starts (scripts/net_wait.py), and run_hidden.py still starting its bot.
Run: python test/net_wait.py   (offline: a pretend clock and a pretend name lookup; nothing is contacted)"""
import os
import shutil
import socket
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE / "scripts"))
import net_wait  # noqa: E402


class Fake:
    """A clock that only moves when the code sleeps, and a lookup that fails a set number of times."""

    def __init__(self, fails: float, error: Exception | None = None):
        self.t, self.fails, self.error, self.sleeps, self.asked = 1000.0, fails, error, [], []

    def clock(self) -> float:
        return self.t

    def sleep(self, s: float) -> None:
        self.sleeps.append(s)
        self.t += s

    def resolve(self, host, port):
        self.asked.append((host, port))
        if len(self.asked) <= self.fails:
            raise self.error or socket.gaierror(11001, "getaddrinfo failed")
        return [("ok",)]

    def run(self, url="https://hq.example.workers.dev/x", **kw) -> float:
        return net_wait.wait_for_network(url, resolve=self.resolve, sleep=self.sleep, clock=self.clock, **kw)


# the network is up: one lookup of the HQ's host, no waiting, and it says 0
f = Fake(fails=0)
assert f.run(limit=120) == 0.0 and f.sleeps == [] and f.asked == [("hq.example.workers.dev", 443)], (f.sleeps, f.asked)

# down for three tries, then up: it waited 3 x 3 seconds and stopped as soon as the name resolved
f = Fake(fails=3)
assert f.run(limit=120, every=3) == 9.0 and f.sleeps == [3, 3, 3] and len(f.asked) == 4, (f.sleeps, f.asked)

# never comes up: it gives up at the limit, not a second later, and doesn't raise
f = Fake(fails=float("inf"))
assert f.run(limit=10, every=3) == 10.0 and f.sleeps == [3, 3, 3, 1], f.sleeps
f = Fake(fails=float("inf"))
assert f.run(limit=120, every=3) == 120.0 and sum(f.sleeps) == 120.0 and len(f.asked) == 41, (sum(f.sleeps), len(f.asked))

# nothing to wait for: no HQ_URL, an address with no host, or a limit of 0 (the off switch). No lookup at all.
for url, limit in (("", 120), ("not a url", 120), ("https://hq.example.workers.dev", 0), ("https://hq.example.workers.dev", -5)):
    f = Fake(fails=float("inf"))
    assert f.run(url, limit=limit) == 0.0 and f.asked == [] and f.sleeps == [], (url, limit, f.asked)

# anything unexpected from the lookup: it doesn't raise and doesn't hold the bot up
f = Fake(fails=float("inf"), error=RuntimeError("boom"))
assert f.run(limit=120) == 0.0 and f.sleeps == [], f.sleeps
f = Fake(fails=float("inf"), error=UnicodeError("bad host"))
assert f.run(limit=120) == 0.0

# url=None reads HQ_URL; the limit comes from HQ_WAIT_FOR_NET, and a bad value falls back to the default
old = {k: os.environ.get(k) for k in ("HQ_URL", "HQ_WAIT_FOR_NET")}
try:
    os.environ["HQ_URL"] = "https://env-hq.example.workers.dev"
    os.environ["HQ_WAIT_FOR_NET"] = "6"
    f = Fake(fails=float("inf"))
    assert f.run(None, every=3) == 6.0 and f.asked[0] == ("env-hq.example.workers.dev", 443), (f.sleeps, f.asked)
    os.environ["HQ_WAIT_FOR_NET"] = "0"
    f = Fake(fails=float("inf"))
    assert f.run(None) == 0.0 and f.asked == []
    os.environ["HQ_WAIT_FOR_NET"] = "soon"
    assert net_wait._limit() == net_wait.WAIT_FOR_NET == 120.0
    os.environ.pop("HQ_URL")
    f = Fake(fails=float("inf"))
    assert f.run(None) == 0.0 and f.asked == []
finally:
    for k, v in old.items():
        os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)

# run_hidden.py still starts its script, passes the arguments and writes the log: with nothing to wait for, with
# the wait switched off, and with net_wait.py missing altogether (a copy of run_hidden.py on its own)
tmp = Path(tempfile.mkdtemp())
script = tmp / "bot" / "hello.py"
script.parent.mkdir()
(script.parent / "neighbor.py").write_text("WORD = 'neighbor'\n", encoding="utf-8")
script.write_text("import os, sys\nimport neighbor\nprint('ran', sys.argv[1:], neighbor.WORD, os.path.basename(os.getcwd()))\n",
                  encoding="utf-8")
alone = tmp / "alone"
alone.mkdir()
shutil.copy(HERE / "scripts" / "run_hidden.py", alone / "run_hidden.py")
env = {k: v for k, v in os.environ.items() if k not in ("HQ_URL", "HQ_TOKEN", "HQ_WAIT_FOR_NET")}
cases = (("no HQ_URL", HERE / "scripts" / "run_hidden.py", {}),
         ("wait off", HERE / "scripts" / "run_hidden.py", {"HQ_URL": "https://hq.invalid", "HQ_WAIT_FOR_NET": "0"}),
         ("no net_wait.py", alone / "run_hidden.py", {"HQ_URL": "https://hq.invalid"}))
for i, (what, runner, extra) in enumerate(cases):
    log = tmp / f"log{i}.txt"
    done = subprocess.run([sys.executable, str(runner), str(log), str(script), "one", "two"], env={**env, **extra},
                          capture_output=True, text=True, timeout=60)
    text = log.read_text(encoding="utf-8")
    assert done.returncode == 0, (what, done.stderr, text)
    assert "=== " in text and f"starting {script}" in text, (what, text)
    assert "ran ['one', 'two'] neighbor bot" in text, (what, text)
    assert "waited" not in text, (what, text)

print("net_wait: ok")
