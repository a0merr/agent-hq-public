"""Add the Agent HQ hooks to Claude Code. Safe to run again: it replaces its own old entries.

Copies every event in hooks\\claude-code-hooks.json into the "hooks" part of
%USERPROFILE%\\.claude\\settings.json, after backing that file up to settings.json.bak-agent-hq.
Your other settings and hooks are kept.

    python scripts\\install_claude_hooks.py                    add or update the hooks
    python scripts\\install_claude_hooks.py --remote-control   also turn on Remote Control for every
                                                              session, so each desk links to its live session
    python scripts\\install_claude_hooks.py --remove           take the hooks out again

Claude Code reads hooks when a session starts, so restart open sessions afterwards.
"""

import json
import os
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from codex_hook import setting  # noqa: E402  (HQ_URL from the environment or your saved Windows settings)

TEMPLATE = Path(__file__).resolve().parent.parent / "hooks" / "claude-code-hooks.json"
PLACEHOLDER = "https://agent-hq.YOUR-SUBDOMAIN.workers.dev"


def hook_url(template_text):
    """The check-in URL from the template, with YOUR-SUBDOMAIN filled in from HQ_URL if needed."""
    if PLACEHOLDER not in template_text:
        return template_text, None
    url = setting("HQ_URL").rstrip("/")
    if not url:
        return None, "hooks\\claude-code-hooks.json still says YOUR-SUBDOMAIN and HQ_URL isn't set."
    return template_text.replace(PLACEHOLDER, url), None


def is_ours(group, urls):
    return any(h.get("type") == "http" and h.get("url") in urls for h in group.get("hooks", []))


def main():
    remove = "--remove" in sys.argv
    text, problem = hook_url(TEMPLATE.read_text(encoding="utf-8-sig"))
    if problem:
        print(problem)
        return 1
    wanted = json.loads(text)["hooks"]
    urls = {h["url"] for groups in wanted.values() for g in groups for h in g.get("hooks", []) if h.get("url")}

    folder = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
    if not folder.is_dir():
        print(f"Claude Code isn't set up for this Windows user yet (no {folder} folder). Run  claude  once, then run this again.")
        return 1
    target = folder / "settings.json"
    data = {}
    if target.exists():
        try:
            data = json.loads(target.read_text(encoding="utf-8-sig") or "{}")
        except json.JSONDecodeError as e:
            print(f"{target} isn't plain JSON ({e}). Nothing was changed; add the hooks by hand from docs/MANUAL.md.")
            return 1
        shutil.copy2(target, target.with_name("settings.json.bak-agent-hq"))
    hooks = data.setdefault("hooks", {})

    added = []
    for event in sorted(set(hooks) | set(wanted)):
        groups = [g for g in hooks.get(event, []) if not is_ours(g, urls)]
        if not remove and event in wanted:
            groups += wanted[event]
            added.append(event)
        if groups:
            hooks[event] = groups
        else:
            hooks.pop(event, None)
    if not hooks:
        data.pop("hooks", None)
    if "--remote-control" in sys.argv and not remove:
        data["remoteControlAtStartup"] = True  # same as /config > Enable Remote Control for all sessions

    target.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    if remove:
        print(f"Removed the Agent HQ hooks from {target}. Restart Claude Code sessions to stop them.")
    else:
        print(f"Agent HQ hooks in {target}: {', '.join(added)}")
        if data.get("remoteControlAtStartup") is True:
            print("Remote Control is on for new sessions (claude.ai/code and the Claude app).")
        print("Restart open Claude Code sessions so they load the new hooks.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
