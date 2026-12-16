"""Prints the Authorization header Claude Code sends with its usage metrics to the HQ.

Claude Code runs this itself (otelHeadersHelper, set by scripts\\enable_usage.py), so HQ_TOKEN
stays in your Windows settings and never gets written into .claude\\settings.json.
Prints only JSON: {"Authorization": "Bearer ..."}, or {} when HQ_TOKEN isn't set.
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from codex_hook import setting  # noqa: E402

token = setting("HQ_TOKEN")
print(json.dumps({"Authorization": f"Bearer {token}"} if token else {}))
