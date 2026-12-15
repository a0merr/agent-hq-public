"""Run a Python script with no window, sending everything it prints to a log file.

Used by autostart.ps1, which starts it with pythonw.exe:
    pythonw run_hidden.py <log file> <script.py> [script args...]
"""
import os
import runpy
import sys
import time

log_path, script, *args = sys.argv[1:]
script = os.path.abspath(script)
here = os.path.dirname(script)
os.chdir(here)
sys.path.insert(0, here)  # so the script can import its neighbors (edge_finder, agent_hq, ...)

log = open(log_path, "a", encoding="utf-8", buffering=1)
sys.stdout = sys.stderr = log
print(f"\n=== {time.strftime('%Y-%m-%d %H:%M:%S')} starting {script} ===", flush=True)
sys.argv = [script, *args]
runpy.run_path(script, run_name="__main__")
