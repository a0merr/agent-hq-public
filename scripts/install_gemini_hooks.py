"""Add the Agent HQ hooks to Gemini CLI. Safe to run again: it replaces its own old entries.

Writes the "hooks" part of %USERPROFILE%\\.gemini\\settings.json (or $GEMINI_CLI_HOME\\.gemini),
after backing the file up. Your other Gemini settings and hooks are kept.

    python scripts\\install_gemini_hooks.py            add the hooks
    python scripts\\install_gemini_hooks.py --remove   take them out again

Then start Gemini CLI and type /hooks to check they're listed and enabled.
"""

import json
import os
import shutil
import sys
from pathlib import Path

MARK = "gemini_hook.py"
EVENTS = ["SessionStart", "BeforeAgent", "BeforeTool", "AfterTool", "Notification", "AfterAgent", "SessionEnd"]
TOOL_EVENTS = {"BeforeTool", "AfterTool"}  # these take a tool-name matcher; "*" means every tool


def command():
    script = Path(__file__).resolve().parent / "gemini_hook.py"
    exe = sys.executable if sys.executable and " " not in sys.executable else "python"
    path = f'"{script}"' if " " in str(script) else str(script)
    return f"{exe} {path}"


def ours(group):
    return any(MARK in str(h.get("command", "")) for h in group.get("hooks", []))


def main():
    remove = "--remove" in sys.argv
    base = Path(os.environ.get("GEMINI_CLI_HOME") or Path.home())
    folder = base / ".gemini"
    if not folder.is_dir():
        print(f"Gemini CLI isn't set up on this computer yet (no {folder} folder).")
        print("Install it with  npm install -g @google/gemini-cli , run  gemini  once to sign in, then run this again.")
        return 1
    target = folder / "settings.json"

    data = {}
    if target.exists():
        try:
            data = json.loads(target.read_text(encoding="utf-8-sig") or "{}")
        except json.JSONDecodeError as e:
            print(f"{target} isn't plain JSON ({e}); it may have comments. Add the hooks by hand from docs/MANUAL.md. Nothing was changed.")
            return 1
        shutil.copy2(target, target.with_name("settings.json.bak-agent-hq"))
    hooks = data.setdefault("hooks", {})

    cmd = command()
    for event in EVENTS:
        groups = [g for g in hooks.get(event, []) if not ours(g)]
        if not remove:
            group = {"hooks": [{"name": "agent-hq", "type": "command", "command": cmd, "timeout": 5000,
                                "description": "Report status to Agent HQ"}]}
            if event in TOOL_EVENTS:
                group = {"matcher": "*", **group}
            groups.append(group)
        if groups:
            hooks[event] = groups
        else:
            hooks.pop(event, None)
    if not hooks:
        data.pop("hooks", None)

    target.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    if remove:
        print(f"Removed the Agent HQ hooks from {target}.")
        return 0
    print(f"Added Agent HQ hooks to {target}")
    print(f"  command: {cmd}")
    print("Next: start Gemini CLI, type /hooks and check the agent-hq hooks are listed and enabled.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
