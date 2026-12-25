"""scripts/discord_setup.py with a fake Discord and a fake wrangler. Run: python test/discord_setup.py"""
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import discord_setup as ds  # noqa: E402

TOKEN = f"{'x' * 24}.{'y' * 6}.{'z' * 38}"
APP = {"id": "222222222222222222", "name": "Agent HQ", "verify_key": "ab" * 32, "owner": {"id": "123456789012345678"}}
CHANNEL = "111111111111111111"


def fake(seen: bool = True, endpoint_fails: int = 0):
    calls, state = [], {"fails": endpoint_fails}

    def api(method, path, token, body=None):
        assert token == TOKEN
        calls.append((method, path, body))
        if path == "/applications/@me" and method == "GET":
            return APP
        if path == f"/channels/{CHANNEL}" and method == "GET":
            if not seen:
                raise ds.DiscordError(403, "Missing Access")
            return {"id": CHANNEL, "name": "agent-hq", "guild_id": "333333333333333333"}
        if method == "PATCH" and state["fails"]:
            state["fails"] -= 1
            raise ds.DiscordError(400, "interactions_endpoint_url: could not be verified")
        return {}
    return api, calls


class Run:
    def __init__(self, code=0):
        self.calls, self.code = [], code

    def __call__(self, args, input=None, text=None, cwd=None):
        self.calls.append((args, json.loads(input)))
        return type("R", (), {"returncode": self.code})()


argv = ["--channel", CHANNEL, "--hq", "https://hq.example/"]
quiet = lambda *_: None  # noqa: E731

# the whole setup
api, calls = fake()
ds.api, run = api, Run()
assert ds.main(argv, ask_token=lambda _: TOKEN, run=run, sleep=quiet) == 0
assert run.calls[0][0][-3:] == ["wrangler", "secret", "bulk"]
assert run.calls[0][1] == {"DISCORD_BOT_TOKEN": TOKEN, "DISCORD_PUBLIC_KEY": "ab" * 32, "DISCORD_USER_ID": "123456789012345678",
                           "DISCORD_CHANNEL_ID": CHANNEL}, "on stdin, never on the command line"
assert TOKEN not in " ".join(run.calls[0][0])
put = next(c for c in calls if c[0] == "PUT")
assert put[1] == "/applications/222222222222222222/guilds/333333333333333333/commands" and [c["name"] for c in put[2]] == ["status", "ask", "bots", "report", "log", "spend", "run", "next"]
assert ("PATCH", "/applications/@me", {"interactions_endpoint_url": "https://hq.example/api/checkin?type=discord"}) in calls
assert calls[-1][0] == "POST" and calls[-1][1] == f"/channels/{CHANNEL}/messages"
assert all(c["default_member_permissions"] == "0" for c in ds.COMMANDS), "only server admins see the commands"

# the same commands as the Worker's list (the cron registers that one; a rerun of this must not drop any)
import subprocess as _sp
root = Path(__file__).resolve().parent.parent
js_cmds = json.loads(_sp.run(["node", "-e", "import('./src/discord.js').then(m => console.log(JSON.stringify(m.COMMANDS)))"],
                             cwd=str(root), capture_output=True, text=True, check=True).stdout)
assert js_cmds == ds.COMMANDS, "scripts/discord_setup.py COMMANDS differs from src/discord.js"

# the bot isn't in the server yet: the link that adds it, and nothing saved
api, calls = fake(seen=False)
ds.api, run = api, Run()
assert ds.main(argv, ask_token=lambda _: TOKEN, run=run, sleep=quiet) == 1
assert run.calls == [] and not any(c[0] in ("PUT", "PATCH") for c in calls)

# Discord checks the endpoint while the new version is still going out: it tries again
api, calls = fake(endpoint_fails=2)
ds.api, run = api, Run()
assert ds.main(argv + ["--skip-secrets"], ask_token=lambda _: TOKEN, run=run, sleep=quiet) == 0 and run.calls == []
api, calls = fake(endpoint_fails=3)
ds.api = api
assert ds.main(argv + ["--skip-secrets"], ask_token=lambda _: TOKEN, run=Run(), sleep=quiet) == 1

# bad input stops before anything
ds.api = lambda *a, **k: (_ for _ in ()).throw(AssertionError("no call"))
assert ds.main(["--channel", "general", "--hq", "https://hq.example"], ask_token=lambda _: TOKEN, run=Run(), sleep=quiet) == 2
assert ds.main(["--channel", CHANNEL, "--hq", "http://hq.example"], ask_token=lambda _: TOKEN, run=Run(), sleep=quiet) == 2
assert ds.main(argv, ask_token=lambda _: "not a token", run=Run(), sleep=quiet) == 2

# a team's application: say whose clicks count
api, calls = fake()
ds.api = lambda m, p, t, b=None: {**APP, "team": {"id": "9"}} if p == "/applications/@me" else api(m, p, t, b)
assert ds.main(argv, ask_token=lambda _: TOKEN, run=Run(), sleep=quiet) == 2
assert ds.main(argv + ["--user", "444444444444444444"], ask_token=lambda _: TOKEN, run=(r := Run()), sleep=quiet) == 0
assert r.calls[0][1]["DISCORD_USER_ID"] == "444444444444444444"
assert re.fullmatch(r"\d+", str(ds.PERMISSIONS))
# the bot can't post in the channel: says what to fix
api, calls = fake()
ds.api = lambda m, p, t, b=None: (_ for _ in ()).throw(ds.DiscordError(403, "Missing Permissions")) if m == "POST" else api(m, p, t, b)
assert ds.main(argv + ["--skip-secrets"], ask_token=lambda _: TOKEN, run=Run(), sleep=quiet) == 1
# what a paste into the hidden prompt can carry on Windows: Ctrl+V itself, bracketed-paste marks, quotes, a label
for messy in (f"\x16{TOKEN}", f"\x1b[200~{TOKEN}\x1b[201~", f'"{TOKEN}"', f"Token: {TOKEN}\r\n"):
    assert ds.find_token(messy) == TOKEN, repr(messy[:6])
assert ds.find_token("") == "" and ds.find_token("hello") == "" and ds.find_token("\x16") == ""
# a token in another format (one dot, base64 symbols) is passed on: Discord decides
other = "MTU4NDcwODU5ODE5NjYwMDg3NA+abc/def=ghi.jklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUV=="
assert ds.find_token(other + "\r\n") == other
assert ds.find_token("https://discord.com/developers/applications/1584708598196600874/bot") == "", "the Bot page's address isn't a token"
assert ds.shape("https://discord.com/x\r\n") == "[5]://[7].[3]/[1]<CR><LF>"
assert "nothing came through" in ds.describe("") and TOKEN[:8] not in ds.describe(TOKEN + "!"), "never shows the token"
api, calls = fake()
ds.api = api
assert ds.main(argv + ["--skip-secrets"], ask_token=lambda _: f"\x1b[200~{TOKEN}\x1b[201~", run=Run(), sleep=quiet) == 0
# --clipboard: the token you copied, no prompt
api, calls = fake()
ds.api = api
cleared = []
assert ds.main(argv + ["--skip-secrets", "--clipboard"], ask_token=lambda _: (_ for _ in ()).throw(AssertionError("no prompt")),
               run=Run(), sleep=quiet, read_clipboard=lambda: TOKEN + "\r\n", clear=lambda: cleared.append(1)) == 0
assert cleared == [1], "the token doesn't stay on the clipboard"
# the command itself was copied last (to paste it into PowerShell): it waits for the token to be copied after
seq = iter([f"python scripts\\discord_setup.py --channel {CHANNEL} --clipboard\r\n", " ", " ", TOKEN])
api, calls = fake()
ds.api = api
assert ds.main(argv + ["--skip-secrets", "--clipboard"], ask_token=None, run=Run(), sleep=quiet,
               read_clipboard=lambda: next(seq), clear=lambda: None) == 0
assert any(c[0] == "PUT" for c in calls)
assert ds.main(argv + ["--clipboard"], ask_token=TOKEN, run=Run(), sleep=quiet, read_clipboard=lambda: "some other text", clear=lambda: None) == 2
assert ds.find_token(f"python scripts\\discord_setup.py --channel {CHANNEL} --clipboard") == "", "the command isn't a token"
print("discord setup: ok")
