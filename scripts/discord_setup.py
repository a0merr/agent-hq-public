"""Connect Agent HQ to your Discord (Dec 21 2026). Standard library only.

Before: in the Discord Developer Portal make an application, then on its Bot page press Reset Token and copy it. In
Discord, turn on Developer Mode (Settings > Advanced), then right-click the channel for Agent HQ > Copy Channel ID.

    python scripts\\discord_setup.py --channel <CHANNEL_ID> --clipboard

--clipboard reads the token you just copied (the portal's Copy button) and then clears the clipboard. Without it, it
asks for the token at a hidden prompt (nothing shows while you paste; press Enter). Either way it's never written to a
file. Then:
  1. checks the bot is in that channel's server (if not, it prints the link that adds it, then stop and run it again)
  2. saves DISCORD_BOT_TOKEN, DISCORD_PUBLIC_KEY, DISCORD_USER_ID and DISCORD_CHANNEL_ID as Worker secrets
     (one `npx wrangler secret bulk`; it deploys the Worker with them)
  3. adds /status and /ask to that server (only server admins see them; the Worker answers only you)
  4. sets the application's Interactions Endpoint URL to <HQ_URL>/api/checkin?type=discord (Discord checks it then)
  5. posts a test message in the channel

Ship the Worker first (npm run ship), so step 4 finds the new route. --skip-secrets skips step 2.
--user sets whose clicks count, when the application belongs to a Discord team (otherwise it's the app's owner).
"""
from __future__ import annotations

import argparse
import getpass
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

API = "https://discord.com/api/v10"
UA = "DiscordBot (https://github.com/a0merr/agent-hq-public, 1.0)"
HQ = Path(__file__).resolve().parent.parent
SNOWFLAKE = re.compile(r"\d{15,22}")
PASTE_MARKS = re.compile(r"\x1b\[20[01]~")
# View Channel, Send Messages, Manage Channels + Manage Webhooks so each room gets a channel and each bot posts under
# its own name (src/discord.js provision), and Create Public Threads + Send Messages in Threads for answers in threads
PERMISSIONS = 1024 + 2048 + 16 + 536870912 + 34359738368 + 274877906944

# the same commands as COMMANDS in src/discord.js (the Worker's cron registers them too; test/discord_setup.py checks
# the two lists match, so running this again never drops one)
_BOT = {"type": 3, "name": "bot", "description": "Which bot (start typing its name)", "required": True, "autocomplete": True, "max_length": 64}
COMMANDS = [
    {"name": "status", "type": 1, "description": "What's waiting on you, what stopped with an error, what's working",
     "default_member_permissions": "0", "contexts": [0]},
    {"name": "ask", "type": 1, "description": "Ask Chief, or one of your bots, a question. It answers here (it doesn't act on it)",
     "default_member_permissions": "0", "contexts": [0],
     "options": [{"type": 3, "name": "question", "description": "Your question", "required": True, "max_length": 1000},
                 {**_BOT, "required": False, "description": "Ask this bot instead of Chief (start typing its name)"}]},
    {"name": "bots", "type": 1, "description": "Every bot by room, with what it's doing", "default_member_permissions": "0", "contexts": [0]},
    {"name": "report", "type": 1, "description": "A bot's latest report (only you see it)", "default_member_permissions": "0",
     "contexts": [0], "options": [_BOT]},
    {"name": "log", "type": 1, "description": "A bot's last terminal lines (only you see them)", "default_member_permissions": "0",
     "contexts": [0], "options": [_BOT, {"type": 4, "name": "lines", "description": "How many (default 15, at most 40)", "required": False,
                                         "min_value": 1, "max_value": 40}]},
    {"name": "spend", "type": 1, "description": "What your bots used today, at API prices (only you see it)", "default_member_permissions": "0",
     "contexts": [0], "options": [{"type": 4, "name": "days", "description": "How many days (default 1: today; at most 30)", "required": False,
                                   "min_value": 1, "max_value": 30}]},
    {"name": "run", "type": 1, "description": "Run or restart one of your bots now (a short list; you confirm first)",
     "default_member_permissions": "0", "contexts": [0],
     "options": [{"type": 3, "name": "task", "description": "Which bot (start typing its name)", "required": True, "autocomplete": True, "max_length": 100},
                 {"type": 3, "name": "action", "description": "Run it now (the default) or restart it", "required": False,
                  "choices": [{"name": "Run now", "value": "run"}, {"name": "Restart", "value": "restart"}]}]},
    {"name": "next", "type": 1, "description": "The next thing on your lists you can finish with one press (only you see it)",
     "default_member_permissions": "0", "contexts": [0]},
]


class DiscordError(Exception):
    def __init__(self, status: int, text: str):
        super().__init__(f"Discord answered {status}: {text[:300]}")
        self.status = status


def api(method: str, path: str, token: str, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(API + path, data=data, method=method, headers={
        "Authorization": f"Bot {token}", "User-Agent": UA, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            raw = res.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        raise DiscordError(e.code, e.read().decode("utf-8", "replace")) from None


def find_token(raw: str) -> str:
    """The token in what was pasted or copied. A paste into a hidden prompt on Windows can carry extra characters
    (Ctrl+V itself, bracketed-paste marks, quotes, a "Token:" label, a line break), so those go; the longest piece
    without spaces is the token. Its format isn't checked here (Discord's has changed before): Discord checks it."""
    t = PASTE_MARKS.sub("", str(raw or ""))
    t = "".join(c for c in t if c >= " " and c != "\x7f")
    pieces = [p.strip("\"'`") for p in t.split()]
    pieces = [p for p in pieces if 30 <= len(p) <= 200 and all("!" <= c <= "~" for c in p) and "://" not in p]  # not a web address
    return max(pieces, key=len) if pieces else ""


def shape(raw: str) -> str:
    """The shape of something that isn't a working token, to see what got copied: each run of letters and digits as
    its length, other characters as they are. Only shown when Discord turned it down, so it holds no live secret."""
    out, n = [], 0
    for c in str(raw or ""):
        if c.isalnum():
            n += 1
            continue
        if n:
            out.append(f"[{n}]")
            n = 0
        out.append({"\r": "<CR>", "\n": "<LF>", "\t": "<TAB>", " ": "<space>"}.get(c, c if "!" <= c <= "~" else "<ctrl>"))
    if n:
        out.append(f"[{n}]")
    return "".join(out)[:300]


def describe(raw: str) -> str:
    """What came in, without showing any of it."""
    raw = str(raw or "")
    if not raw.strip():
        return "nothing came through (the paste didn't reach the prompt)"
    odd = sum(1 for c in raw if not (c.isalnum() or c in "._-"))
    return f"{len(raw)} characters came through, {raw.count('.')} of them dots, {odd} other symbols or invisible characters"


def clipboard(run=subprocess.run) -> str:
    """The clipboard's text (Windows: PowerShell's Get-Clipboard)."""
    if os.name != "nt":
        raise RuntimeError("--clipboard works on Windows; elsewhere use the prompt")
    return run(["powershell", "-NoProfile", "-Command", "Get-Clipboard -Raw"], capture_output=True, text=True).stdout or ""


def clear_clipboard(run=subprocess.run) -> None:
    """So the token doesn't linger on the clipboard."""
    if os.name == "nt":
        run(["powershell", "-NoProfile", "-Command", "Set-Clipboard -Value ' '"], capture_output=True, text=True)


def wait_for_token(read, sleep, seconds: int = 300) -> str:
    """The token from the clipboard: there already, or as soon as you copy it (copying this command to run it puts the
    command there, not the token, so it waits for the copy that comes after)."""
    for i in range(seconds):
        token = find_token(read())
        if token:
            return token
        if i == 0:
            print("Waiting for the token: on the Bot page press Reset Token, then Copy. (Ctrl+C to stop.)", flush=True)
        sleep(1)
    return ""


def put_secrets(values: dict, run=subprocess.run) -> bool:
    """One `wrangler secret bulk`, the values on stdin (never in a file or on the command line)."""
    npx = "npx.cmd" if os.name == "nt" else "npx"
    out = run([npx, "wrangler", "secret", "bulk"], input=json.dumps(values), text=True, cwd=str(HQ))
    return out.returncode == 0


def main(argv=None, *, ask_token=getpass.getpass, run=subprocess.run, sleep=time.sleep, read_clipboard=None,
         clear=None) -> int:
    ap = argparse.ArgumentParser(description="Connect Agent HQ to your Discord.")
    ap.add_argument("--channel", required=True, help="the channel's ID (right-click it > Copy Channel ID)")
    ap.add_argument("--user", help="your Discord user ID, if the application belongs to a team")
    ap.add_argument("--hq", default=os.environ.get("HQ_URL", ""), help="the HQ's address (default: HQ_URL)")
    ap.add_argument("--skip-secrets", action="store_true", help="the Worker's secrets are already set")
    ap.add_argument("--clipboard", action="store_true", help="read the token you just copied, then clear the clipboard")
    a = ap.parse_args(argv)
    if not SNOWFLAKE.fullmatch(a.channel or ""):
        print("--channel should be the channel's ID: a long number (Developer Mode, right-click the channel, Copy Channel ID).")
        return 2
    hq = a.hq.rstrip("/")
    if not hq.startswith("https://"):
        print("Set HQ_URL (or pass --hq https://agent-hq.YOU.workers.dev).")
        return 2
    if a.clipboard:
        try:
            raw = wait_for_token(read_clipboard or (lambda: clipboard(run)), sleep)
            (clear or (lambda: clear_clipboard(run)))()
        except (OSError, RuntimeError) as e:
            print(f"Couldn't read the clipboard ({e}). Run it without --clipboard and paste at the prompt.")
            return 2
        if not raw:
            print("No token was copied in 5 minutes. Run it again, then press Reset Token and Copy.")
            return 2
        print("Got the token from the clipboard (and cleared the clipboard).")
    else:
        raw = ask_token("Bot token (from the Developer Portal's Bot page; hidden, so nothing shows when you paste): ") or ""
    token = find_token(raw)
    if not token:
        print(f"That doesn't look like a bot token: {describe(raw)} (shape: {shape(raw)}).\n"
              "On the Bot page press Reset Token, then the Copy button under it, and run this with --clipboard.")
        return 2

    try:
        app = api("GET", "/applications/@me", token)
    except DiscordError as e:
        print(f"Discord didn't accept that as the bot's token ({e}). What was read has this shape: {shape(token)}\n"
              "(runs of letters and digits shown as their length). Copy the token again with the Copy button right after "
              "Reset Token, and run this with --clipboard.")
        return 1
    app_id, key = str(app.get("id", "")), str(app.get("verify_key", ""))
    owner = a.user or ("" if app.get("team") else str((app.get("owner") or {}).get("id", "")))
    if not SNOWFLAKE.fullmatch(owner):
        print("This application belongs to a Discord team: pass --user <your user ID> (right-click your name > Copy User ID).")
        return 2
    print(f"Application: {app.get('name')} ({app_id}); clicks count from user {owner}.")

    # 1. the bot can see the channel
    try:
        channel = api("GET", f"/channels/{a.channel}", token)
    except DiscordError:
        print("The bot can't see that channel yet. Add it to your server with this link, then run this again:\n"
              f"  https://discord.com/oauth2/authorize?client_id={app_id}&scope=bot+applications.commands&permissions={PERMISSIONS}\n"
              "If the channel is private, also add the bot to it (channel settings > Permissions > Add members or roles).")
        return 1
    guild = str(channel.get("guild_id", ""))
    if not SNOWFLAKE.fullmatch(guild):
        print("That channel isn't in a server. Pick a server channel.")
        return 2
    print(f"Channel: #{channel.get('name')} in server {guild}.")

    # 2. the Worker's secrets
    if not a.skip_secrets:
        print("Saving the Worker's secrets (npx wrangler secret bulk)...")
        values = {"DISCORD_BOT_TOKEN": token, "DISCORD_PUBLIC_KEY": key, "DISCORD_USER_ID": owner, "DISCORD_CHANNEL_ID": a.channel}
        if not put_secrets(values, run):
            print("wrangler couldn't save them. Run this from the agent-hq folder after `npx wrangler login`, or use --skip-secrets "
                  "after setting them with `npx wrangler secret put`.")
            return 1
        sleep(15)  # the new version goes live everywhere

    # 3. /status and /ask on that server
    try:
        api("PUT", f"/applications/{app_id}/guilds/{guild}/commands", token, COMMANDS)
    except DiscordError as e:
        print(f"Couldn't add /status and /ask ({e}). Add the bot with the applications.commands scope:\n"
              f"  https://discord.com/oauth2/authorize?client_id={app_id}&scope=bot+applications.commands&permissions={PERMISSIONS}")
        return 1
    print("Added /status and /ask to the server.")

    # 4. where Discord sends clicks and commands (it checks the Worker answers, signed, right then)
    endpoint = f"{hq}/api/checkin?type=discord"
    for attempt in range(3):
        try:
            api("PATCH", "/applications/@me", token, {"interactions_endpoint_url": endpoint})
            print(f"Interactions Endpoint URL: {endpoint}")
            break
        except DiscordError as e:
            if attempt == 2:
                print(f"Discord couldn't reach the HQ at {endpoint} ({e}).\n"
                      "Check the Worker is shipped with the new code and its secrets are set, then run this again with --skip-secrets.")
                return 1
            sleep(10)

    # 5. a test message
    try:
        api("POST", f"/channels/{a.channel}/messages", token, {
            "content": "\u2705 Agent HQ is connected. Alerts, Chief's briefs and Chief's answers come here. Try /status or /ask.",
            "allowed_mentions": {"parse": []}})
    except DiscordError as e:
        print(f"Everything is set, but the bot couldn't post in #{channel.get('name')} ({e}). Give it View Channel and "
              "Send Messages there (channel settings > Permissions), then run this again with --skip-secrets.")
        return 1
    print("Done: a test message is in the channel.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
