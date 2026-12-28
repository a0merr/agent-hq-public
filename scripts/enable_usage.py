"""Send Claude Code's token counts to the HQ, for the Usage tab. Safe to run again.

Adds Claude Code's OpenTelemetry settings to the "env" part of %USERPROFILE%\\.claude\\settings.json
(after backing it up to settings.json.bak-agent-hq-usage). Only token and cost counters are kept by
the HQ, per session; prompts, code and file names are never sent. The token is not written into
settings.json: Claude Code asks scripts\\otel_headers.py for it, which reads HQ_TOKEN.

    python scripts\\enable_usage.py            turn it on
    python scripts\\enable_usage.py --remove   turn it off again

Restart open Claude Code sessions afterwards.
"""

import json
import os
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from codex_hook import setting  # noqa: E402

HELPER = Path(__file__).resolve().parent / "otel_headers.py"
MINE = (
    "CLAUDE_CODE_ENABLE_TELEMETRY",
    "OTEL_METRICS_EXPORTER",
    "OTEL_EXPORTER_OTLP_METRICS_PROTOCOL",
    "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
    "OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE",
)


def wanted(url):
    return {
        "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
        "OTEL_METRICS_EXPORTER": "otlp",
        "OTEL_EXPORTER_OTLP_METRICS_PROTOCOL": "http/json",
        "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT": f"{url}/api/checkin?type=otlp",
        "OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE": "delta",
    }


def helper_command():
    # forward slashes work whether Claude Code runs it through cmd, PowerShell or Git Bash
    return f'"{Path(sys.executable).as_posix()}" "{HELPER.as_posix()}"'


def is_ours(data):
    return "otel_headers.py" in str(data.get("otelHeadersHelper", ""))


def main():
    remove = "--remove" in sys.argv
    url = setting("HQ_URL").rstrip("/")
    if not remove:
        if not url:
            print("HQ_URL isn't set. Set it the same way as for the hooks (see docs/MANUAL.md), then run this again.")
            return 1
        if not setting("HQ_TOKEN"):
            print("HQ_TOKEN isn't set for your Windows user, so Claude Code would have nothing to send. Set it, then run this again.")
            return 1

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
            print(f"{target} isn't plain JSON ({e}). Nothing was changed.")
            return 1
    env = data.get("env") if isinstance(data.get("env"), dict) else {}

    if remove:
        if not is_ours(data):
            print("The HQ usage settings aren't in Claude Code's settings. Nothing to remove.")
            return 0
        for k in MINE:
            env.pop(k, None)
        data.pop("otelHeadersHelper", None)
    else:
        other = env.get("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT") or env.get("OTEL_EXPORTER_OTLP_ENDPOINT") or ""
        if (other and "/api/checkin" not in other) or (data.get("otelHeadersHelper") and not is_ours(data)):
            print(f"Claude Code already sends its metrics somewhere else ({other or 'its own header script'}). "
                  "Nothing was changed, so that keeps working.")
            return 1
        env.update(wanted(url))
        data["otelHeadersHelper"] = helper_command()

    if target.exists():
        shutil.copy2(target, target.with_name("settings.json.bak-agent-hq-usage"))
    if env:
        data["env"] = env
    else:
        data.pop("env", None)
    target.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    if remove:
        print(f"Removed the HQ usage settings from {target}. Restart Claude Code sessions to stop sending.")
    else:
        print(f"Claude Code will send token counts to {url} about once a minute while a session is busy.")
        print("Restart open Claude Code sessions, then check the Usage tab after a few minutes of work.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
