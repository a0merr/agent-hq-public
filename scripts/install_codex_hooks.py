"""Add the Agent HQ hooks to Codex. Safe to run again: it replaces its own old entries.

Writes %USERPROFILE%\\.codex\\hooks.json (or $CODEX_HOME\\hooks.json), after backing up
the file that's there. Any hooks you already have are kept.

    python scripts\\install_codex_hooks.py            add the hooks
    python scripts\\install_codex_hooks.py --remove   take them out again

Afterwards, start Codex, type /hooks and trust the Agent HQ hooks. Codex skips hooks
you haven't trusted.
"""

import json
import os
import shutil
import sys
from pathlib import Path

MARK = "codex_hook.py"
# event -> matcher (None = every time). SessionStart skips "compact", which happens mid-task.
EVENTS = {
    "SessionStart": "startup|resume|clear",
    "UserPromptSubmit": None,
    "PreToolUse": None,
    "PostToolUse": None,
    "PermissionRequest": None,
    "Stop": None,
    "Interrupt": None,
    "SubagentStart": None,
    "SubagentStop": None,
    "SessionEnd": None,
}
SHORT_LIMIT = {"SessionEnd", "Interrupt"}  # Codex allows these 3 seconds at most


def command():
    script = Path(__file__).resolve().parent / "codex_hook.py"
    exe = sys.executable if sys.executable and " " not in sys.executable else "python"
    path = f'"{script}"' if " " in str(script) else str(script)
    return f"{exe} {path}"


def ours(group):
    return any(MARK in str(h.get("command", "")) for h in group.get("hooks", []))


def main():
    remove = "--remove" in sys.argv
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    if not home.is_dir():
        print(f"Codex isn't set up on this computer yet (no {home} folder).")
        print("Install Codex and run it once, then run this again.")
        return 1
    target = home / "hooks.json"

    data = {"hooks": {}}
    if target.exists():
        try:
            data = json.loads(target.read_text(encoding="utf-8-sig") or "{}")
        except json.JSONDecodeError as e:
            print(f"{target} isn't valid JSON ({e}). Fix or rename it, then run this again. Nothing was changed.")
            return 1
        shutil.copy2(target, target.with_name("hooks.json.bak-agent-hq"))
    hooks = data.setdefault("hooks", {})

    cmd = command()
    for event, matcher in EVENTS.items():
        groups = [g for g in hooks.get(event, []) if not ours(g)]
        if not remove:
            group = {"hooks": [{"type": "command", "command": cmd, "timeout": 3 if event in SHORT_LIMIT else 5}]}
            if matcher:
                group = {"matcher": matcher, **group}
            groups.append(group)
        if groups:
            hooks[event] = groups
        else:
            hooks.pop(event, None)

    target.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    if remove:
        print(f"Removed the Agent HQ hooks from {target}.")
        return 0
    print(f"Added Agent HQ hooks to {target}")
    print(f"  command: {cmd}")
    if not (os.environ.get("HQ_URL") and os.environ.get("HQ_TOKEN")):
        print("Warning: HQ_URL or HQ_TOKEN isn't set in this terminal, so Codex won't report until it is.")
    print("Next: start Codex, type /hooks and trust the Agent HQ hooks.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
