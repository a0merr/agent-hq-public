"""Forward Codex hook events to Agent HQ (gemini_hook.py reuses this for Gemini CLI).

Codex runs this for each hook event and passes the event as JSON on stdin.
It hands the event to a background copy of itself and exits right away,
so Codex never waits on the network. It prints nothing and always exits 0,
so it can't block or change anything Codex does.

Needs HQ_URL and HQ_TOKEN in the environment (the same ones your other bots use).
Install it with:  python scripts\\install_codex_hooks.py
"""

import json
import os
import subprocess
import sys
import time
import urllib.parse
import urllib.request

# fields Agent HQ uses; everything else (tool output, transcripts) stays on your computer
KEEP = (
    "session_id", "cwd", "hook_event_name", "permission_mode", "source",
    "tool_name", "tool_input", "agent_id", "agent_type", "last_assistant_message", "prompt",
)
MAX_TEXT = 3000
MAX_PAYLOAD = 20000  # Windows command lines top out near 32,000 characters


def trim(value, depth=0):
    if isinstance(value, str):
        return value[:MAX_TEXT]
    if isinstance(value, list):
        return [trim(v, depth + 1) for v in value[:20]] if depth < 3 else []
    if isinstance(value, dict):
        return {str(k): trim(v, depth + 1) for k, v in list(value.items())[:20]} if depth < 3 else {}
    return value


def compact(event):
    out = {k: trim(event[k]) for k in KEEP if k in event}
    for k, n in (("last_assistant_message", 1000), ("prompt", 500)):
        if isinstance(out.get(k), str):
            out[k] = out[k][:n]
    out["hq_ts"] = int(time.time() * 1000)  # lets Agent HQ put late events in order
    data = json.dumps(out, separators=(",", ":"))
    if len(data) > MAX_PAYLOAD:
        out["tool_input"] = {k: v[:300] for k, v in (out.get("tool_input") or {}).items() if isinstance(v, str)}
        data = json.dumps(out, separators=(",", ":"))[:MAX_PAYLOAD]
    return data


def setting(name):
    """From the environment, or on Windows from your saved user settings (setx) when a tool
    runs hooks with a stripped-down environment, as Gemini CLI does."""
    value = os.environ.get(name, "")
    if not value and os.name == "nt":
        try:
            import winreg
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as key:
                value = str(winreg.QueryValueEx(key, name)[0])
        except OSError:
            value = ""
    return value.strip()


def send(data, system="Codex"):
    url = setting("HQ_URL").rstrip("/")
    token = setting("HQ_TOKEN")
    if not url or not token:
        return
    req = urllib.request.Request(
        f"{url}/api/checkin?system={urllib.parse.quote(system)}",
        data=data.encode("utf-8"),
        method="POST",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json", "User-Agent": "agent-hq-hook/1.1",
                 # which app the session runs in (VS Code shows on the desk's card)
                 "X-HQ-App": ";" + os.environ.get("TERM_PROGRAM", "")[:30] + ";" + os.environ.get("VSCODE_PID", "")[:12]},
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as res:
            res.read()
    except Exception:
        pass  # Agent HQ being down must never matter to the agent


def forward(event, system="Codex"):
    """Hand one event to a background copy of this script and return at once."""
    data = compact(event)
    try:
        opts = {"stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL, "close_fds": True}
        if os.name == "nt":
            opts["creationflags"] = 0x08000000 | 0x00000200  # no window, own process group
        else:
            opts["start_new_session"] = True
        subprocess.Popen([sys.executable, os.path.abspath(__file__), "--send", system, data], **opts)
    except Exception:
        send(data, system)  # couldn't start the background copy: send it now instead


def read_event():
    try:
        event = json.loads(sys.stdin.buffer.read().decode("utf-8-sig") or "{}")
    except Exception:
        return None
    return event if isinstance(event, dict) and event.get("hook_event_name") else None


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--send":  # older form
        send(sys.argv[2])
        return
    if len(sys.argv) == 4 and sys.argv[1] == "--send":
        send(sys.argv[3], sys.argv[2])
        return
    event = read_event()
    if event:
        forward(event, "Codex")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass
    sys.exit(0)
