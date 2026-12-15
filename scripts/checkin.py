#!/usr/bin/env python3
"""Report an agent's status to Agent HQ. Standard library only.

Needs two environment variables:
  HQ_URL    e.g. https://agent-hq.YOUR-SUBDOMAIN.workers.dev
  HQ_TOKEN  the same value you set with `npx wrangler secret put HQ_TOKEN`

One-off check-in:
  python scripts/checkin.py --name "Kalshi scanner" --group Ops --status working --message "Pulling forecasts"

Wrap any job (marks it working, runs it, then answered or error by exit code):
  python scripts/checkin.py --name "Kalshi scanner" --group Ops -- python kalshi_scan.py

Remove a desk:
  python scripts/checkin.py --name "Kalshi scanner" --remove

From your own Python code:
  from checkin import checkin
  checkin("Inbox sorter", "answered", group="Ops", system="Grok", message="Sorted 42 emails",
          detail="3 flagged for review, 12 newsletters archived")

Statuses: working, needs_approval, answered, error, idle.
A failed check-in prints a warning and never stops your job.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request

STATUSES = ("working", "needs_approval", "answered", "error", "idle")


def _request(method: str, path: str, body: dict | None = None) -> dict | None:
    url = os.environ.get("HQ_URL", "").rstrip("/")
    token = os.environ.get("HQ_TOKEN", "")
    if not url or not token:
        print("agent-hq: set HQ_URL and HQ_TOKEN to check in", file=sys.stderr)
        return None
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        url + path,
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "User-Agent": "agent-hq-checkin/1.0",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=8) as res:
            text = res.read().decode() or "{}"
            return json.loads(text)
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="replace")[:200]
        print(f"agent-hq: check-in failed ({e.code}): {detail}", file=sys.stderr)
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        print(f"agent-hq: can't reach {url}: {e}", file=sys.stderr)
    return None


def checkin(name: str, status: str, *, group: str = "General", system: str = "Bot", message: str = "", detail: str = "") -> dict | None:
    """Send one status update. Returns the server's reply, or None if it failed.

    message is the short line on the desk; detail is a longer note shown on the robot's card.
    """
    if status not in STATUSES:
        raise ValueError(f"status must be one of {', '.join(STATUSES)}")
    body = {"name": name, "group": group, "system": system, "status": status, "message": message}
    if detail:
        body["detail"] = detail
    return _request("POST", "/api/checkin", body)


def remove(name: str) -> dict | None:
    agent_id = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:64].rstrip("-") or "agent"
    return _request("DELETE", f"/api/agents/{agent_id}")


def main() -> int:
    argv = sys.argv[1:]
    command: list[str] = []
    if "--" in argv:
        i = argv.index("--")
        argv, command = argv[:i], argv[i + 1:]

    p = argparse.ArgumentParser(description="Check in with Agent HQ.")
    p.add_argument("--name", required=True, help="desk name, e.g. 'Kalshi scanner'")
    p.add_argument("--group", default="General", help="room, e.g. Ops or School")
    p.add_argument("--system", default="Bot", help="what runs it, e.g. Python, Grok, Claude")
    p.add_argument("--status", choices=STATUSES, help="status to report (not needed when wrapping a command)")
    p.add_argument("--message", default="", help="short note shown on the desk")
    p.add_argument("--detail", default="", help="longer note shown on the robot's card")
    p.add_argument("--remove", action="store_true", help="remove this desk from the office")
    args = p.parse_args(argv)

    if args.remove:
        return 0 if remove(args.name) is not None else 1

    if command:
        checkin(args.name, "working", group=args.group, system=args.system, message=args.message or "Running")
        try:
            code = subprocess.call(command)
        except OSError as e:
            checkin(args.name, "error", group=args.group, system=args.system, message=f"Couldn't start: {e}"[:140])
            return 1
        if code == 0:
            checkin(args.name, "answered", group=args.group, system=args.system, message="Finished")
        else:
            checkin(args.name, "error", group=args.group, system=args.system, message=f"Exited with code {code}")
        return code

    if not args.status:
        p.error("--status is required unless you wrap a command after --")
    return 0 if checkin(args.name, args.status, group=args.group, system=args.system, message=args.message, detail=args.detail) else 1


if __name__ == "__main__":
    sys.exit(main())
