"""Forward Gemini CLI hook events to Agent HQ.

Gemini CLI runs this for each hook event with the event as JSON on stdin. It renames Gemini's
events to the ones Agent HQ already understands, hands them to a background copy of
codex_hook.py (so Gemini never waits on the network), prints {} and exits 0, which tells
Gemini "carry on, nothing to change".

Gemini events -> Agent HQ:
  SessionStart  -> SessionStart       (session started)
  BeforeAgent   -> UserPromptSubmit   (working on a prompt)
  BeforeTool    -> PreToolUse         (using a tool)
  AfterTool     -> PostToolUse        (finished a tool)
  Notification  -> PermissionRequest  (wants your approval; only ToolPermission notices)
  AfterAgent    -> Stop               (done, waiting for you)
  SessionEnd    -> SessionEnd

Install with:  python scripts\\install_gemini_hooks.py
"""

import json
import sys

from codex_hook import forward, read_event

EVENTS = {
    "SessionStart": "SessionStart",
    "BeforeAgent": "UserPromptSubmit",
    "BeforeTool": "PreToolUse",
    "AfterTool": "PostToolUse",
    "Notification": "PermissionRequest",
    "AfterAgent": "Stop",
    "SessionEnd": "SessionEnd",
}


def translate(event):
    """Gemini's event in Agent HQ's shape, or None to ignore it."""
    name = EVENTS.get(event.get("hook_event_name", ""))
    if not name:
        return None
    out = {k: v for k, v in event.items() if k in ("session_id", "cwd", "tool_name", "tool_input", "prompt", "source")}
    out["hook_event_name"] = name
    if name == "PermissionRequest":
        if event.get("notification_type") != "ToolPermission":
            return None
        details = event.get("details") if isinstance(event.get("details"), dict) else {}
        tool = details.get("toolName") or details.get("tool_name") or details.get("name") or details.get("title")
        out["tool_name"] = str(tool or event.get("message") or "a tool")[:60]
        if isinstance(details.get("args"), dict):
            out["tool_input"] = details["args"]
    if name == "Stop" and isinstance(event.get("prompt_response"), str):
        out["last_assistant_message"] = event["prompt_response"]
    return out


def main():
    event = read_event()
    if event:
        translated = translate(event)
        if translated:
            forward(translated, "Gemini")
    sys.stdout.write("{}")  # Gemini parses stdout as JSON; an empty object changes nothing


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.stdout.write("{}")
    sys.exit(0)
