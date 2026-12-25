"""Run a Python script with no window, sending everything it prints to a log file.

Used by autostart.ps1, which starts it with pythonw.exe:
    pythonw run_hidden.py <log file> <script.py> [script args...]

Right after the PC starts or wakes the network can lag, so it first waits (2 minutes at most) until Agent HQ's
address resolves: see net_wait.py. A bot's first check-in then isn't lost.
"""
import os
import runpy
import sys
import time

try:  # net_wait.py, next to this file; without it (or if it's broken) the bot starts at once, as before
    from net_wait import wait_for_network
except Exception:
    wait_for_network = None

log_path, script, *args = sys.argv[1:]
script = os.path.abspath(script)
here = os.path.dirname(script)
os.chdir(here)
sys.path.insert(0, here)  # so the script can import its neighbors (edge_finder, agent_hq, ...)

log = open(log_path, "a", encoding="utf-8", buffering=1)
sys.stdout = sys.stderr = log
print(f"\n=== {time.strftime('%Y-%m-%d %H:%M:%S')} starting {script} ===", flush=True)
if wait_for_network:
    waited = wait_for_network()  # never raises
    if waited:
        print(f"run_hidden: the network wasn't up yet; waited {waited:.0f}s before starting", flush=True)
sys.argv = [script, *args]
runpy.run_path(script, run_name="__main__")
