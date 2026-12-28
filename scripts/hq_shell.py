"""PowerShell in Agent HQ: lets the PowerShell panel in the HQ open PowerShell on this PC.

    python scripts\\hq_shell.py

Leave it running (scripts\\autostart.ps1 can start it at login). It dials out to your HQ, so
nothing on this PC is opened to the internet. When you open the PowerShell panel in the HQ it
starts PowerShell here in a real console, and closing the panel ends that PowerShell.

Safety:
- The HQ only opens a shell for someone with your Cloudflare Access login AND the viewer password.
- This helper connects with SHELL_TOKEN, a key only it and the Worker know
  (scripts\\new-shell-token.ps1 makes one). The hooks' HQ_TOKEN can't connect as this PC.
- A shell nobody types in for 30 minutes is closed. At most 3 shells at once.
- Each shell opened and closed is written to logs\\shell.log (what you type is not).
- Stop this helper (Ctrl+C, or end pythonw.exe in Task Manager) and the HQ can't open a shell.
- Run now / Stop in the HQ: this helper lists, starts and ends only this PC's own Task Scheduler
  tasks named "AgentHQ - ..." (never this helper's own task), with no other command. Each one
  is written to logs\\shell.log.
- When Windows shuts down, restarts or signs you out, this helper tells the HQ so as it goes
  (SessionEnd below), so a PC you turned off yourself isn't reported like one that crashed.

Needs HQ_URL and SHELL_TOKEN (setx), and on Windows:  pip install pywinpty
Set HQ_SHELL to use another shell, for example  setx HQ_SHELL "pwsh.exe -NoLogo".
"""
from __future__ import annotations

import base64
import codecs
import hashlib
import json
import os
import platform
import queue
import re
import select
import shutil
import socket
import ssl
import struct
import subprocess
import sys
import threading
import time
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from codex_hook import setting  # noqa: E402  (HQ_URL / SHELL_TOKEN, also from your saved Windows settings)

LOG = HERE.parent / "logs" / "shell.log"
IDLE_LIMIT = 30 * 60  # seconds with no typing before a shell is closed
MAX_SHELLS = 3
SID = re.compile(r"^[a-z0-9]{6,24}$")
GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


def log(text: str) -> None:
    line = f"{datetime.now():%Y-%m-%d %H:%M:%S}  {text}"
    print(line, flush=True)
    try:
        LOG.parent.mkdir(exist_ok=True)
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


# ---------------------------------------------------------------------------------------------
# A small WebSocket client (RFC 6455), standard library only. One thread does all reading and
# writing, so the TLS connection is never used from two threads at once.
# ---------------------------------------------------------------------------------------------

class Closed(Exception):
    pass


class Refused(Exception):
    def __init__(self, status: int, body: str):
        super().__init__(f"HTTP {status}")
        self.status, self.body = status, body


def _mask(data: bytes, key: bytes) -> bytes:
    if not data:
        return data
    k = (key * (len(data) // 4 + 1))[: len(data)]
    return (int.from_bytes(data, "big") ^ int.from_bytes(k, "big")).to_bytes(len(data), "big")


class WebSocket:
    MAX_MESSAGE = 8 * 1024 * 1024

    def __init__(self, url: str, headers: dict, timeout: float = 20):
        u = urlsplit(url)
        secure = u.scheme == "wss"
        sock = socket.create_connection((u.hostname, u.port or (443 if secure else 80)), timeout=timeout)
        if secure:
            sock = ssl.create_default_context().wrap_socket(sock, server_hostname=u.hostname)
        key = base64.b64encode(os.urandom(16)).decode()
        path = (u.path or "/") + (f"?{u.query}" if u.query else "")
        lines = [f"GET {path} HTTP/1.1", f"Host: {u.netloc}", "Upgrade: websocket", "Connection: Upgrade",
                 f"Sec-WebSocket-Key: {key}", "Sec-WebSocket-Version: 13", "User-Agent: agent-hq-shell/1.0"]
        lines += [f"{k}: {v}" for k, v in headers.items()]
        sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode())
        data = b""
        while b"\r\n\r\n" not in data:
            chunk = sock.recv(4096)
            if not chunk:
                sock.close()
                raise Closed("the HQ closed the connection while connecting")
            data += chunk
            if len(data) > 65536:
                sock.close()
                raise Closed("the HQ sent an odd reply")
        head, self.buf = data.split(b"\r\n\r\n", 1)
        first, *rest = head.decode("latin-1").split("\r\n")
        status = int(first.split()[1])
        if status != 101:
            body = self.buf
            try:
                sock.settimeout(3)
                body += sock.recv(4096)
            except OSError:
                pass
            sock.close()
            raise Refused(status, body.decode("utf-8", "replace").strip()[:300])
        got = {k.strip().lower(): v.strip() for k, _, v in (h.partition(":") for h in rest)}
        if got.get("sec-websocket-accept") != base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode():
            sock.close()
            raise Closed("the HQ's reply didn't check out")
        sock.settimeout(15)
        self.sock = sock
        self.outbox: queue.SimpleQueue = queue.SimpleQueue()
        self.wake_r, self.wake_w = socket.socketpair()
        self.wake_r.setblocking(False)
        self.parts: list[bytes] = []
        self.closed = False

    # any thread
    def send_text(self, text: str) -> None:
        if self.closed:
            return
        self.outbox.put(self._frame_bytes(0x1, text.encode("utf-8")))
        try:
            self.wake_w.send(b"x")
        except OSError:
            pass

    def backlog(self) -> int:
        return self.outbox.qsize()

    @staticmethod
    def _frame_bytes(opcode: int, payload: bytes) -> bytes:
        head = bytearray([0x80 | opcode])
        n = len(payload)
        if n < 126:
            head.append(0x80 | n)
        elif n < 65536:
            head.append(0x80 | 126)
            head += struct.pack("!H", n)
        else:
            head.append(0x80 | 127)
            head += struct.pack("!Q", n)
        key = os.urandom(4)
        return bytes(head) + key + _mask(payload, key)

    def _flush(self) -> None:
        while True:
            try:
                data = self.outbox.get_nowait()
            except queue.Empty:
                return
            self.sock.sendall(data)

    def _next_frame(self):
        """(fin, opcode, payload) from the buffer, or None if a whole frame hasn't arrived yet."""
        b = self.buf
        if len(b) < 2:
            return None
        n, i = b[1] & 0x7F, 2
        if n == 126:
            if len(b) < 4:
                return None
            n, i = struct.unpack("!H", b[2:4])[0], 4
        elif n == 127:
            if len(b) < 10:
                return None
            n, i = struct.unpack("!Q", b[2:10])[0], 10
        if n > self.MAX_MESSAGE:
            raise Closed("the HQ sent a message that was too big")
        masked = b[1] & 0x80
        start = i + (4 if masked else 0)
        if len(b) < start + n:
            return None
        payload = b[start:start + n]
        if masked:
            payload = _mask(payload, b[i:start])
        self.buf = b[start + n:]
        return b[0] & 0x80, b[0] & 0x0F, payload

    # the I/O thread. Every timer here uses time.monotonic(), never the wall clock: when Windows resyncs its clock
    # and jumps back hours, a wall-clock timer would stop the heartbeat until the clock caught up, and the HQ would
    # say "PC offline" the whole time (Dec 19 2026, a 4.4-hour jump).
    def run(self, on_message, ping_every: float = 25, dead_after: float = 75, beat_every: float = 60) -> None:
        last_in = last_ping = last_beat = time.monotonic()
        while True:
            self._flush()
            # a text "ping" the relay answers without waking up, noting the time: the HQ's "PC offline" check
            if time.monotonic() - last_beat > beat_every:
                self.sock.sendall(self._frame_bytes(0x1, b"ping"))
                last_beat = time.monotonic()
            frame = self._next_frame()
            if frame:
                last_in = time.monotonic()
                fin, op, payload = frame
                if op == 0x8:
                    raise Closed("the HQ closed the connection")
                if op == 0x9:
                    self.sock.sendall(self._frame_bytes(0xA, payload))
                    continue
                if op in (0x1, 0x2):
                    self.parts = [payload]
                elif op == 0x0:
                    self.parts.append(payload)
                else:
                    continue
                if fin:
                    message, self.parts = b"".join(self.parts), []
                    on_message(message.decode("utf-8", "replace"))
                continue
            pending = isinstance(self.sock, ssl.SSLSocket) and self.sock.pending()
            if not pending:
                ready, _, _ = select.select([self.sock, self.wake_r], [], [], 5)
                if self.wake_r in ready:
                    try:
                        while self.wake_r.recv(4096):
                            pass
                    except OSError:
                        pass
                if self.sock not in ready:
                    now = time.monotonic()
                    if now - last_in > dead_after:
                        raise Closed("no reply from the HQ")
                    if now - last_ping > ping_every:
                        self.sock.sendall(self._frame_bytes(0x9, b"hq"))
                        last_ping = now
                    continue
            chunk = self.sock.recv(65536)
            if not chunk:
                raise Closed("the HQ closed the connection")
            self.buf += chunk

    def close(self, code: int = 1000) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            self.sock.sendall(self._frame_bytes(0x8, struct.pack("!H", code)))
        except OSError:
            pass
        for s in (self.sock, self.wake_r, self.wake_w):
            try:
                s.close()
            except OSError:
                pass


# ---------------------------------------------------------------------------------------------
# PowerShell in a real console: ConPTY through pywinpty on Windows (a plain pty elsewhere, for tests)
# ---------------------------------------------------------------------------------------------

def shell_command() -> str:
    if os.environ.get("HQ_SHELL"):
        return os.environ["HQ_SHELL"]
    if os.name == "nt":
        return "pwsh.exe -NoLogo" if shutil.which("pwsh") else "powershell.exe -NoLogo"
    return os.environ.get("SHELL") or "/bin/bash"


def child_env() -> dict:
    env = dict(os.environ)
    env.pop("SHELL_TOKEN", None)  # the shell doesn't need this helper's key
    env["AGENT_HQ_SHELL"] = "1"
    return env


class WinConsole:
    def __init__(self, command: str, cwd: Path, rows: int, cols: int):
        try:
            from winpty import PtyProcess
        except ImportError:
            raise RuntimeError("pywinpty isn't installed on this PC. Run:  pip install pywinpty") from None
        self.p = PtyProcess.spawn(command, cwd=str(cwd), env=child_env(), dimensions=(rows, cols))

    def read(self, n: int) -> str:
        data = self.p.read(n)
        if not data:
            if not self.p.isalive():
                raise EOFError
            time.sleep(0.01)
        return data

    def write(self, text: str) -> None:
        self.p.write(text)

    def resize(self, rows: int, cols: int) -> None:
        self.p.setwinsize(rows, cols)

    def kill(self) -> None:
        try:
            self.p.terminate(force=True)
        except Exception:
            pass

    def exit_code(self):
        return getattr(self.p, "exitstatus", None)


class PosixConsole:
    def __init__(self, command: str, cwd: Path, rows: int, cols: int):
        import pty
        self.master, slave = pty.openpty()
        self.resize(rows, cols)
        self.proc = subprocess.Popen(command.split(), cwd=str(cwd), stdin=slave, stdout=slave, stderr=slave,
                                     env=child_env(), start_new_session=True, close_fds=True)
        os.close(slave)
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")

    def read(self, n: int) -> str:
        try:
            data = os.read(self.master, n)
        except OSError:
            data = b""
        if not data:
            raise EOFError
        return self.decoder.decode(data)

    def write(self, text: str) -> None:
        os.write(self.master, text.encode("utf-8"))

    def resize(self, rows: int, cols: int) -> None:
        import fcntl
        import termios
        fcntl.ioctl(self.master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    def kill(self) -> None:
        try:
            self.proc.kill()
        except OSError:
            pass

    def exit_code(self):
        return self.proc.poll()


def open_console(cwd: Path, rows: int, cols: int):
    cls = WinConsole if os.name == "nt" else PosixConsole
    return cls(shell_command(), cwd, rows, cols)


# ---------------------------------------------------------------------------------------------
# The helper: keeps a connection to the HQ and runs the shells it asks for
# ---------------------------------------------------------------------------------------------

class Shell:
    def __init__(self, helper: "Helper", sid: str, cwd: Path, rows: int, cols: int):
        self.helper, self.sid = helper, sid
        self.last_typed = time.monotonic()
        self.console = open_console(cwd, rows, cols)
        threading.Thread(target=self._pump, daemon=True).start()

    def _pump(self) -> None:
        try:
            while True:
                data = self.console.read(8192)
                if data:
                    self.helper.send({"sid": self.sid, "t": "out", "d": data})
                    while self.helper.backlog() > 500:  # let the network catch up with a flood of output
                        time.sleep(0.05)
        except EOFError:
            pass
        except Exception as exc:  # keep the helper alive whatever one shell does
            log(f"shell {self.sid}: {exc}")
        self.helper.ended(self)


# ---------------------------------------------------------------------------------------------
# Run now / Restart / Stop: this PC's "AgentHQ - ..." scheduled tasks, and nothing else
# ---------------------------------------------------------------------------------------------

TASK_PREFIX = "AgentHQ - "
NOT_FROM_HQ = {"AgentHQ - PowerShell helper"}  # stopping it would cut the HQ off this PC
# Tasks whose desks have other names. Any other task runs the desk named after it ("AgentHQ - Money" -> Money).
LOG_WATCH_DESK = f"Log watch ({platform.node() or 'this PC'})"  # scripts/log_watch.py: one desk a PC, named for it
TASK_DESKS = {
    "AgentHQ - Job deadlines": ["Applications"],
    "AgentHQ - Inbox": ["Inbox", "Calendar"],
    "AgentHQ - Price scanner": ["Price scanner", "Kalshi paper desk"],
    "AgentHQ - Log watch": [LOG_WATCH_DESK],
}
TASK_NAME = re.compile(r"^AgentHQ - [\w .&()'-]{1,80}$")
LIST_TASKS = (
    "Get-ScheduledTask -TaskName 'AgentHQ - *' -ErrorAction SilentlyContinue | ForEach-Object { "
    "$i = $_ | Get-ScheduledTaskInfo; [pscustomobject]@{ "
    "name = $_.TaskName; state = [string]$_.State; "
    "last = $(if ($i.LastRunTime -and $i.LastRunTime.Year -gt 2000) { $i.LastRunTime.ToString('o') } else { '' }); "
    "result = $i.LastTaskResult; "
    "next = $(if ($i.NextRunTime) { $i.NextRunTime.ToString('o') } else { '' }) } } | ConvertTo-Json -Compress"
)
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
# Approve / Decline on a GoodPicks draft pick, from the HQ (the owner's phone). The request has passed
# Cloudflare Access and the viewer login; GoodPicks records the decision itself (scripts/review_pick.py:
# approved or rejected, stamped "agent_hq", never over a pick that is no longer a draft). Approve never
# publishes.
GOODPICKS_DIR = Path(os.environ.get("GOODPICKS_DIR") or (Path.home() / "goodpicks"))
PICK_KEY = re.compile(r"^[a-f0-9]{16}$")


def review_pick(key: str, decision: str, email: str, run=subprocess.run, gb_dir: Path | None = None) -> dict:
    gb_dir = gb_dir or GOODPICKS_DIR
    if not PICK_KEY.match(key or "") or decision not in ("approve", "decline"):
        return {"ok": False, "error": "Send a pick key and approve or decline."}
    script = gb_dir / "scripts" / "review_pick.py"
    if not script.is_file():
        return {"ok": False, "error": f"GoodPicks isn't at {gb_dir} (set GOODPICKS_DIR)."}
    try:
        # python.exe beside pythonw.exe (autostart runs this helper windowless), with no console window
        exe = Path(sys.executable)
        if exe.name.lower() == "pythonw.exe" and (exe.parent / "python.exe").is_file():
            exe = exe.parent / "python.exe"
        out = run([str(exe), str(script), "--key", key, "--decision", decision, "--actor", email[:120]],
                  cwd=str(gb_dir), capture_output=True, text=True, timeout=60, creationflags=NO_WINDOW)
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "GoodPicks took too long to answer. Try again in a minute."}
    lines = [ln for ln in (out.stdout or "").splitlines() if ln.strip().startswith("{")]
    try:
        answer = json.loads(lines[-1]) if lines else {}
    except ValueError:
        answer = {}
    if not isinstance(answer, dict) or "ok" not in answer:
        return {"ok": False, "error": "GoodPicks didn't say whether it worked. Check the review queue."}
    return {"ok": bool(answer.get("ok")), **({"note": str(answer.get("note", ""))[:300]} if answer.get("ok")
                                             else {"error": str(answer.get("error", ""))[:300]})}


LOG_LINES = 80  # Read log: the last this-many lines
# Read log hides anything that looks like a key, token or password
SECRET_PATTERNS = [
    (re.compile(r"(?i)(bearer\s+)[A-Za-z0-9._~+/=-]{8,}"), r"\1[hidden]"),
    (re.compile(r"(?i)\b((?:api[_-]?key|apikey|key|token|access_token|refresh_token|client_secret|secret|password|passwd|pwd|authorization)"
                r"[\"']?\s*[:=]\s*[\"']?)[^\s\"'&,;]{4,}"), r"\1[hidden]"),
    (re.compile(r"\b(?:sk|pk|rk)-[A-Za-z0-9_-]{10,}"), "[hidden]"),
    (re.compile(r"\b(?:ghp|gho|github_pat|xox[abpr])_?[A-Za-z0-9_-]{10,}"), "[hidden]"),
    (re.compile(r"\bAIza[0-9A-Za-z_-]{20,}"), "[hidden]"),
    (re.compile(r"\bya29\.[0-9A-Za-z._-]{10,}"), "[hidden]"),
]


def hide_secrets(text: str) -> str:
    for pattern, repl in SECRET_PATTERNS:
        text = pattern.sub(repl, text)
    return text


def task_args_script(name: str) -> str:
    # the task's arguments; the name only has letters, digits, spaces and .&()'- (TASK_NAME), and a '
    # is doubled for PowerShell's single quotes
    quoted = name.replace("'", "''")
    return f"(Get-ScheduledTask -TaskName '{quoted}' -ErrorAction SilentlyContinue).Actions | Select-Object -First 1 -ExpandProperty Arguments"


def _run(args: list, timeout: float = 30) -> subprocess.CompletedProcess:
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout, creationflags=NO_WINDOW)


class Tasks:
    """List, run and stop this PC's AgentHQ scheduled tasks. `run` is swappable for tests."""

    def __init__(self, run=_run, bots_dir: Path = HERE.parent / "bots", logs_dir: Path = HERE.parent / "logs", sleep=time.sleep):
        self.run = run
        self.sleep = sleep
        self.bots_dir = bots_dir
        self.logs_dir = logs_dir

    def list(self) -> list:
        if os.name != "nt" and self.run is _run:
            return []  # Task Scheduler is Windows-only
        out = self.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", LIST_TASKS])
        try:
            data = json.loads(out.stdout or "[]")
        except ValueError:
            data = []
        if isinstance(data, dict):
            data = [data]
        tasks = []
        for t in data if isinstance(data, list) else []:
            name = str(t.get("name") or "")
            if not TASK_NAME.match(name):
                continue
            tasks.append({
                "name": name,
                "bot": name[len(TASK_PREFIX):],
                "bots": TASK_DESKS.get(name, [name[len(TASK_PREFIX):]]),  # the desks this task runs
                "state": str(t.get("state") or ""),          # Ready, Running, Disabled, Queued
                "last": str(t.get("last") or ""),
                "result": t.get("result"),                     # 0 is success
                "next": str(t.get("next") or ""),
                "control": name not in NOT_FROM_HQ,
            })
        return sorted(tasks, key=lambda t: t["name"])

    def read_log(self, name: str) -> dict:
        """The last lines of the log file the task writes to (autostart.ps1 and schedule-bot.ps1 pass it to
        run_hidden.py as its first argument). Only files in agent-hq\\logs; secrets hidden."""
        out = self.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", task_args_script(name)])
        args = re.findall(r'"([^"]+)"', out.stdout or "")
        logs = self.logs_dir.resolve()
        path = None
        for a in args[1:2]:  # run_hidden.py's first argument is the log file
            try:
                p = Path(a).resolve()
                p.relative_to(logs)
            except (OSError, ValueError):
                continue
            if p.suffix.lower() == ".log":
                path = p
        if not path:
            return {"ok": False, "error": f"{name[len(TASK_PREFIX):]} doesn't write a log the HQ can read."}
        try:
            with open(path, "rb") as f:
                f.seek(0, 2)
                size = f.tell()
                f.seek(max(0, size - 64_000))
                raw = f.read()
        except OSError:
            return {"ok": False, "error": f"There's no log yet ({path.name})."}
        lines = raw.decode("utf-8", "replace").replace("\r\n", "\n").split("\n")
        if size > 64_000:
            lines = lines[1:]  # the first may be cut in the middle
        while lines and not lines[-1].strip():
            lines.pop()
        lines = lines[-LOG_LINES:]
        text = hide_secrets("\n".join(lines).strip())[-20_000:]
        return {"ok": True, "text": text or "(The log is empty.)", "note": f"The last {min(len(lines), LOG_LINES)} lines of logs\\{path.name}"}

    def _bot_key(self, bot_name: str):
        """bots\\<key>.json whose "name" is this bot, so a Run now isn't skipped as already done."""
        for f in sorted(self.bots_dir.glob("*.json")):
            try:
                if json.loads(f.read_text(encoding="utf-8")).get("name") == bot_name:
                    return f.stem
            except (OSError, ValueError):
                continue
        return None

    def act(self, action: str, name: str) -> dict:
        if action == "list":
            return {"ok": True, "tasks": self.list()}
        if action not in ("run", "restart", "stop", "log") or not TASK_NAME.match(name):
            return {"ok": False, "error": "Unknown request."}
        if name in NOT_FROM_HQ and action != "log":
            return {"ok": False, "error": "The HQ can't stop or restart its own connection to this PC."}
        known = {t["name"]: t for t in self.list()}
        if name not in known:
            return {"ok": False, "error": f"There's no scheduled task called {name!r} on this PC."}
        if action == "log":
            return self.read_log(name)
        note = ""
        desks = TASK_DESKS.get(name, [name[len(TASK_PREFIX):]])
        if action in ("run", "restart"):
            key = self._bot_key(name[len(TASK_PREFIX):])
            if key:
                # bot.py skips a scheduled start if it already ran for today's time; Run now means now
                try:
                    self.logs_dir.mkdir(exist_ok=True)
                    (self.logs_dir / f"bot-{key}.lastrun").write_text("0", encoding="utf-8")
                except OSError:
                    pass
        if action == "restart" and known[name]["state"] == "Running":
            # end it, wait until Windows has, then start it again (a running task ignores a second start)
            out = self.run(["schtasks", "/End", "/TN", name])
            if out.returncode != 0:
                return {"ok": False, "error": (out.stderr or out.stdout or "Task Scheduler refused.").strip()[:300]}
            for _ in range(8):
                self.sleep(0.5)
                if {t["name"]: t for t in self.list()}.get(name, {}).get("state") != "Running":
                    break
            else:
                return {"ok": False, "error": f"{desks[0]} didn't stop in time. Try again in a moment.", "tasks": self.list()}
            out = self.run(["schtasks", "/Run", "/TN", name])
            if out.returncode != 0:
                return {"ok": False, "error": (out.stderr or out.stdout or "Task Scheduler refused.").strip()[:300], "tasks": self.list()}
            both = " and ".join(desks)
            note = (f"Restarted. {both} run together, so both check in again within a minute." if len(desks) > 1
                    else "Restarted. It checks in again within a minute.")
            return {"ok": True, "note": note, "tasks": self.list()}
        if action in ("run", "restart"):
            if known[name]["state"] == "Running":
                return {"ok": False, "error": f"{name[len(TASK_PREFIX):]} is already running."}
            out = self.run(["schtasks", "/Run", "/TN", name])
            note = "Started."
        else:
            out = self.run(["schtasks", "/End", "/TN", name])
            note = "Stopped. It starts again at its next scheduled time (or Run now)."
        if out.returncode != 0:
            return {"ok": False, "error": (out.stderr or out.stdout or "Task Scheduler refused.").strip()[:300]}
        return {"ok": True, "note": note, "tasks": self.list()}


# ---------------------------------------------------------------------------------------------
# Why the PC went off (Dec 24 2026). Once the PC is back, the HQ asks what Windows logged while it was gone: a shut
# down or restart and who asked for it, going down without warning, sleep, and when Windows started again.
# It only reads. The HQ gets a kind and a "by" from the fixed lists below, the asking program's file name when it is
# none of those, and the account name: never the event's own text, which a program can write into
# (shutdown /c "any words").
# ---------------------------------------------------------------------------------------------

WHY_HOURS_MAX = 240


def wall() -> float:
    """The wall clock, in seconds: only for a time the HQ compares with its own (when this helper started and
    connected, how far back to read Windows' log). Never for a timer: those use the monotonic clock, which a
    clock resync can't move (test/hq_shell_clock.py)."""
    return datetime.now().timestamp()


WHY_EVENTS = (
    "Get-WinEvent -FilterHashtable @{{LogName='System'; Id=1074,6008,41,42,12; StartTime=(Get-Date).AddHours(-{hours})}} "
    "-ErrorAction SilentlyContinue | ForEach-Object {{ [pscustomobject]@{{ "
    "t = ([DateTimeOffset]$_.TimeCreated).ToUnixTimeMilliseconds(); id = $_.Id; src = [string]$_.ProviderName; "
    "m = $(if ($_.Message) {{ $_.Message.Substring(0, [Math]::Min(1200, $_.Message.Length)) }} else {{ '' }}) }} }} "
    "| ConvertTo-Json -Compress"
)
# the program that asked Windows to shut down or restart -> who that is (src/index.js has the sentence for each)
WHY_BY = {
    "startmenuexperiencehost.exe": "start_menu",
    "explorer.exe": "desktop",
    "shutdown.exe": "command",
    "winlogon.exe": "sign_in_screen",
    "logonui.exe": "sign_in_screen",
    "mdsched.exe": "memory_test",
    "monotificationux.exe": "update",
    "mousocoreworker.exe": "update",
    "musnotificationux.exe": "update",
    "musnotifyicon.exe": "update",
    "trustedinstaller.exe": "update",
    "tiworker.exe": "update",
    "usoclient.exe": "update",
    "wuauclt.exe": "update",
}
# Windows' own wording for event 1074 (English): the process, the account, the reason code and the shutdown type
SHUTDOWN_TEXT = re.compile(
    r"The process (?P<proc>.+?) \([^()]*\) has initiated the .+? of computer .+? on behalf of user (?P<user>.+?) "
    r"for the following reason:.*?Reason Code:\s*(?P<code>0x[0-9A-Fa-f]+).*?Shutdown Type:\s*(?P<type>[A-Za-z ]+)", re.S)
OS_UPDATE_MINOR = {0x03, 0x10, 0x11, 0x12, 0x15, 0x16, 0x17}  # upgrade, service pack, hotfix, security fix (and uninstalls)


def why_event(row: dict) -> dict | None:
    """One System event as the HQ gets it: {t (ms), kind: off|restart|crash|sleep|start, by, user, exe}, or None."""
    try:
        t, eid = int(row.get("t")), int(row.get("id"))
    except (TypeError, ValueError, AttributeError):
        return None
    src, text = str(row.get("src") or ""), str(row.get("m") or "")
    if eid == 1074:
        m = SHUTDOWN_TEXT.search(text)
        if not m:
            return {"t": t, "kind": "off", "by": "unknown"} if src == "User32" else None
        exe = re.split(r"[\\/]", m["proc"].strip())[-1]
        code = int(m["code"], 16)
        by = WHY_BY.get(exe.lower(), "other")
        if (code & 0x00FF0000) == 0x00020000 and (code & 0xFFFF) in OS_UPDATE_MINOR:
            by = "update"  # "Operating System: Service pack (Planned)" and the like, whichever program asked
        ev = {"t": t, "kind": "restart" if m["type"].strip().lower() == "restart" else "off", "by": by,
              "user": re.sub(r"[^A-Za-z0-9 ._-]", "", m["user"].strip().split("\\")[-1])[:40]}
        if by == "other":
            ev["exe"] = re.sub(r"[^A-Za-z0-9._-]", "", exe)[:40]
        return ev
    if (eid == 41 and src == "Microsoft-Windows-Kernel-Power") or (eid == 6008 and src == "EventLog"):
        return {"t": t, "kind": "crash"}  # went down without a clean shutdown; Windows writes this at the next start
    if eid == 42 and src == "Microsoft-Windows-Kernel-Power":
        return {"t": t, "kind": "sleep"}
    if eid == 12 and src == "Microsoft-Windows-Kernel-General":
        return {"t": t, "kind": "start"}
    return None


def why_off(since_ms: float, run=_run, now: float | None = None) -> dict:
    """What Windows logged from `since_ms` on, oldest first: {"ok": True, "events": [...]}."""
    if os.name != "nt" and run is _run:
        return {"ok": False, "error": "The Windows event log is only on Windows."}
    now = wall() if now is None else now
    try:
        back = (now - float(since_ms) / 1000) / 3600
    except (TypeError, ValueError):
        back = 24
    hours = int(min(WHY_HOURS_MAX, max(1, back + 1)))
    out = run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", WHY_EVENTS.format(hours=hours)])
    try:
        data = json.loads(out.stdout or "[]")
    except ValueError:
        data = []
    if isinstance(data, dict):
        data = [data]
    events = sorted((e for e in (why_event(r) for r in data if isinstance(r, dict)) if e), key=lambda e: e["t"])
    kept: list = []
    for e in events:
        # Windows writes two events (41 and 6008) for one unclean shutdown: keep one
        if e["kind"] == "crash" and kept and kept[-1]["kind"] == "crash" and e["t"] - kept[-1]["t"] < 180_000:
            continue
        kept.append(e)
    return {"ok": True, "events": kept[-40:]}


# ---------------------------------------------------------------------------------------------
# "Windows is closing me" (Dec 25 2026). A PC that was shut down from the Start menu looked the same to the HQ as one
# that crashed, fell asleep or lost its internet: the connection just stopped, and the HQ said "PC offline" and
# "missed runs" the next morning. Windows tells every program with a window when the session is ending (shut down,
# restart or sign out), so this helper keeps a hidden window, hears it, and says "bye" to the HQ before it is closed,
# with how long ago a key or the mouse was last touched. The HQ decides what that means (offByYou in src/index.js: a
# shut down with someone at the keyboard is yours; one on an idle PC, an update at 3 AM say, still alerts). A crash,
# a power cut, sleep and a lost connection never send it. It only listens: it never holds a shut down up.
# ---------------------------------------------------------------------------------------------

WM_QUERYENDSESSION, WM_ENDSESSION, WM_CLOSE = 0x0011, 0x0016, 0x0010
ENDSESSION_LOGOFF = 0x80000000  # in the message's lParam: you are signing out (else: shut down or restart)
ENDSESSION_CLOSEAPP = 0x1  # an installer wants this program closed to replace its files: the PC isn't going anywhere
SM_SHUTTINGDOWN = 0x2000  # GetSystemMetrics: is this Windows session ending right now?
BYE_HOLD = 90  # seconds without reconnecting after "bye": a helper still alive then wasn't closed after all
BYE_IDLE_MAX = 30 * 86400


def bye_message(lparam: int, idle: float | None) -> dict:
    """What the HQ is told as Windows ends the session: {"t": "bye", "why": "off" | "logoff", "idle": seconds}."""
    msg: dict = {"t": "bye", "why": "logoff" if int(lparam) & ENDSESSION_LOGOFF else "off"}
    if idle is not None and idle >= 0:
        msg["idle"] = int(min(idle, BYE_IDLE_MAX))
    return msg


def idle_seconds() -> float | None:
    """Seconds since a key or the mouse was last touched in this Windows session; None when that can't be told."""
    if os.name != "nt":
        return None
    try:
        import ctypes
        from ctypes import wintypes

        class LASTINPUTINFO(ctypes.Structure):
            _fields_ = [("cbSize", wintypes.UINT), ("dwTime", wintypes.DWORD)]

        info = LASTINPUTINFO()
        info.cbSize = ctypes.sizeof(info)
        if not ctypes.windll.user32.GetLastInputInfo(ctypes.byref(info)):
            return None
        # both are milliseconds since Windows started, in 32 bits (they wrap together every 49.7 days)
        return ((ctypes.windll.kernel32.GetTickCount() - info.dwTime) & 0xFFFFFFFF) / 1000.0
    except Exception:
        return None


class SessionEnd:
    """A hidden window that hears Windows say the session is ending, and calls on_end(lParam) then. Windows only;
    anywhere else, or if the window can't be made, start() returns False and the helper runs as it always did.
    Task Scheduler's Stop asks a program with a window to close before it ends it, so being asked to close ends
    this helper at once (on_close), as Stop always has."""

    made = 0  # windows made in this process, so each gets a class name of its own

    def __init__(self, on_end, on_close=None):
        self.on_end = on_end
        self.on_close = on_close or (lambda: os._exit(0))
        self.hwnd = None
        self.ready = threading.Event()
        self._proc = None  # kept so the callback isn't freed while Windows still calls it

    def start(self, wait: float = 5) -> bool:
        if os.name != "nt":
            return False
        threading.Thread(target=self._run, daemon=True).start()
        self.ready.wait(wait)
        return bool(self.hwnd)

    def _run(self) -> None:
        try:
            import ctypes
            from ctypes import wintypes

            user32 = ctypes.WinDLL("user32", use_last_error=True)
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            lresult = ctypes.c_ssize_t
            wndproc = ctypes.WINFUNCTYPE(lresult, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)

            class WNDCLASSW(ctypes.Structure):
                _fields_ = [("style", wintypes.UINT), ("lpfnWndProc", wndproc), ("cbClsExtra", ctypes.c_int),
                            ("cbWndExtra", ctypes.c_int), ("hInstance", wintypes.HANDLE), ("hIcon", wintypes.HANDLE),
                            ("hCursor", wintypes.HANDLE), ("hbrBackground", wintypes.HANDLE),
                            ("lpszMenuName", wintypes.LPCWSTR), ("lpszClassName", wintypes.LPCWSTR)]

            user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
            user32.DefWindowProcW.restype = lresult
            user32.RegisterClassW.argtypes = [ctypes.POINTER(WNDCLASSW)]
            user32.RegisterClassW.restype = wintypes.ATOM
            user32.CreateWindowExW.argtypes = [wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
                                               ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.HWND,
                                               wintypes.HANDLE, wintypes.HANDLE, wintypes.LPVOID]
            user32.CreateWindowExW.restype = wintypes.HWND
            user32.GetMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT]
            user32.GetMessageW.restype = ctypes.c_int
            user32.TranslateMessage.argtypes = [ctypes.POINTER(wintypes.MSG)]
            user32.DispatchMessageW.argtypes = [ctypes.POINTER(wintypes.MSG)]
            user32.DispatchMessageW.restype = lresult
            user32.GetSystemMetrics.argtypes = [ctypes.c_int]
            user32.GetSystemMetrics.restype = ctypes.c_int
            kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
            kernel32.GetModuleHandleW.restype = wintypes.HANDLE

            def tell(lparam):
                try:
                    self.on_end(int(lparam))
                except Exception as exc:  # whatever happens here, Windows gets its answer
                    log(f"couldn't tell the HQ that Windows is closing: {exc}")

            def proc(hwnd, msg, wparam, lparam):
                if msg == WM_QUERYENDSESSION:
                    return 1  # fine by this helper: it never holds a shut down up
                if msg == WM_ENDSESSION:
                    # wparam 0: something called the shut down off
                    if wparam and not (int(lparam) & ENDSESSION_CLOSEAPP):
                        tell(lparam)
                    return 0
                if msg == WM_CLOSE:
                    if user32.GetSystemMetrics(SM_SHUTTINGDOWN):
                        tell(0)  # asked to close because the session is ending: the HQ still hears why
                    log("asked to close (Task Scheduler's Stop, or Windows closing): stopping")
                    self.on_close()
                    return 0
                return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

            self._proc = wndproc(proc)
            # a class name of its own: Windows refuses a second class by the same name in one process
            SessionEnd.made += 1
            name = f"AgentHQShellHelper{os.getpid()}n{SessionEnd.made}"
            cls = WNDCLASSW()
            cls.lpfnWndProc = self._proc
            cls.hInstance = kernel32.GetModuleHandleW(None)
            cls.lpszClassName = name
            if not user32.RegisterClassW(ctypes.byref(cls)):
                raise OSError(f"RegisterClass failed ({ctypes.get_last_error()})")
            # a top-level window that is never shown: Windows tells those when the session ends (a message-only
            # window isn't told)
            hwnd = user32.CreateWindowExW(0, name, "Agent HQ PowerShell helper", 0, 0, 0, 0, 0, None, None, cls.hInstance, None)
            if not hwnd:
                raise OSError(f"CreateWindow failed ({ctypes.get_last_error()})")
            self.hwnd = hwnd
            self.ready.set()
            msg = wintypes.MSG()
            while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
        except Exception as exc:
            log(f"can't hear Windows shutting down ({exc}); a shut down will look like the PC going offline")
        finally:
            self.hwnd = None
            self.ready.set()


# ---------------------------------------------------------------------------------------------
# PC health (Dec 25 2026). Once a day the HQ asks for the checks you would otherwise run by hand in PowerShell:
# devices Windows says have a problem, a disk that doesn't report Healthy or is almost full, hardware errors, blue
# screens and shutdowns without warning in the last 7 days, and whether an update is waiting for a restart.
# It only reads. The HQ gets counts, codes and times, plus device and disk names cut down to plain characters:
# never an event's own text.
# ---------------------------------------------------------------------------------------------

HEALTH_DAYS = 7
HEALTH_TIMEOUT = 20  # seconds: the HQ's relay waits 25 for an answer
# One PowerShell call. Each part is read on its own, and a part that fails is left out (null), so the HQ can tell
# "nothing wrong" from "couldn't look". Event text is only kept for a blue screen's line, to read its stop code here.
# Names and that line come out as plain ASCII, so this helper can always read the answer whatever the code page.
HEALTH_SCRIPT = (
    "$r = @{}; "
    "try { $r.dev = @(Get-CimInstance Win32_PnPEntity -ErrorAction Stop | Where-Object { $_.ConfigManagerErrorCode -ne 0 } | "
    "Select-Object -First 40 | ForEach-Object { @{ n = (([string]$_.Name) -replace '[^\\x20-\\x7E]', ' '); c = [int]$_.ConfigManagerErrorCode } }) } catch { $r.dev = $null }; "
    "try { $r.disk = @(Get-PhysicalDisk -ErrorAction Stop | ForEach-Object { @{ n = (([string]$_.FriendlyName) -replace '[^\\x20-\\x7E]', ' '); h = [string]$_.HealthStatus } }) } "
    "catch { $r.disk = $null }; "
    "try { $r.vol = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' -ErrorAction Stop | "
    "ForEach-Object { @{ d = [string]$_.DeviceID; size = [double]$_.Size; free = [double]$_.FreeSpace } }) } catch { $r.vol = $null }; "
    "try { $since = (Get-Date).AddDays(-" + str(HEALTH_DAYS) + "); "
    "$found = @(Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Microsoft-Windows-WHEA-Logger'; StartTime=$since} -MaxEvents 300 -ErrorAction SilentlyContinue) "
    "+ @(Get-WinEvent -FilterHashtable @{LogName='System'; Id=41,6008,1001; StartTime=$since} -MaxEvents 300 -ErrorAction SilentlyContinue); "
    "$r.ev = @($found | ForEach-Object { @{ t = ([DateTimeOffset]$_.TimeCreated).ToUnixTimeMilliseconds(); id = [int]$_.Id; "
    "src = [string]$_.ProviderName; lvl = [int]$_.Level; "
    "m = $(if ($_.Id -eq 1001 -and $_.Message) { ($_.Message.Substring(0, [Math]::Min(200, $_.Message.Length)) -replace '[^\\x20-\\x7E]', ' ') } else { '' }) } }) } catch { $r.ev = $null }; "
    "try { $r.reboot = [bool](Test-Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate\\Auto Update\\RebootRequired') } "
    "catch { $r.reboot = $null }; "
    "$r | ConvertTo-Json -Compress -Depth 4"
)
DEVICE_SKIP = {22, 45}  # 22: you turned the device off yourself; 45: it isn't plugged in right now. Neither is a fault.
DISK_BAD = {"warning": "Warning", "unhealthy": "Unhealthy", "1": "Warning", "2": "Unhealthy"}  # as words, or as Windows' own numbers
BUGCHECK = re.compile(r"bugcheck was:\s*(0x[0-9A-Fa-f]{1,8})")
LOW_FREE_GB = 20  # a drive is "almost full" under this much free space, when that is also under 15% of it
LOW_FREE_SHARE = 0.15
CRASH_PAIR_MS = 180_000  # Windows writes two events (41 and 6008) for one shutdown without warning
BLUE_PAIR_MS = 10 * 60_000  # and a blue screen writes those two as well as its own


def plain_name(text, cap: int = 60) -> str:
    """A device's or disk's name as the HQ gets it: letters, digits, spaces and . _ ( ) + # - only."""
    return re.sub(r"\s+", " ", re.sub(r"[^A-Za-z0-9 ._()+#-]", " ", str(text or ""))).strip()[:cap].strip()


def _whole(value, default: int = 0) -> int:
    try:
        return int(float(value))
    except (TypeError, ValueError, OverflowError):
        return default


def health_events(rows: list) -> dict:
    """The last days' trouble in the System log, counted: shutdowns without warning, blue screens (with the last
    one's stop code) and hardware errors. {crashes: {n, last}, bluescreens: {n, last, code}, hardware: {errors,
    warnings, last}}, each only when there was any."""
    crashes, blues, errors, warnings, code = [], [], [], [], None
    for r in sorted((r for r in rows if isinstance(r, dict)), key=lambda r: _whole(r.get("t"))):
        t, eid, src, lvl = _whole(r.get("t")), _whole(r.get("id")), str(r.get("src") or ""), _whole(r.get("lvl"))
        if t <= 0:
            continue
        if src == "Microsoft-Windows-WHEA-Logger":
            if lvl in (1, 2):
                errors.append(t)  # critical or error: a fault Windows couldn't correct
            elif lvl == 3:
                warnings.append(t)  # warning: one it corrected (information, level 4, is only a note)
        elif (eid == 41 and src == "Microsoft-Windows-Kernel-Power") or (eid == 6008 and src == "EventLog"):
            if not crashes or t - crashes[-1] >= CRASH_PAIR_MS:
                crashes.append(t)
        elif eid == 1001 and src == "Microsoft-Windows-WER-SystemErrorReporting":
            blues.append(t)
            m = BUGCHECK.search(str(r.get("m") or ""))
            code = int(m[1], 16) if m else None
    # a blue screen is also logged as a shutdown without warning: count it once, as the blue screen
    crashes = [c for c in crashes if not any(abs(b - c) < BLUE_PAIR_MS for b in blues)]
    out: dict = {}
    if crashes:
        out["crashes"] = {"n": len(crashes), "last": crashes[-1]}
    if blues:
        out["bluescreens"] = {"n": len(blues), "last": blues[-1], **({"code": code} if code else {})}
    if errors or warnings:
        out["hardware"] = {"errors": len(errors), "warnings": len(warnings), "last": (errors or warnings)[-1]}
    return out


def pc_health(run=_run) -> dict:
    """This PC's health as Windows reports it: {"ok": True, "health": {days, parts: [what could be read], devices,
    disks, low, crashes, bluescreens, hardware, reboot}}. It reads, nothing more."""
    if os.name != "nt" and run is _run:
        return {"ok": False, "error": "The PC health check only runs on Windows."}
    try:
        out = run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", HEALTH_SCRIPT], HEALTH_TIMEOUT)
    except (subprocess.TimeoutExpired, OSError, ValueError):  # ValueError: an answer that isn't text
        return {"ok": False, "error": "The PC health check took too long or couldn't start."}
    try:
        raw = json.loads(out.stdout or "")
    except ValueError:
        raw = None
    if not isinstance(raw, dict):
        return {"ok": False, "error": "The PC health check gave no answer."}
    health: dict = {"days": HEALTH_DAYS, "parts": []}
    if isinstance(raw.get("dev"), list):
        health["parts"].append("dev")
        counts: dict = {}
        for d in raw["dev"]:
            code = _whole(d.get("c")) if isinstance(d, dict) else 0
            if not 1 <= code <= 99 or code in DEVICE_SKIP:
                continue
            key = (plain_name(d.get("n")) or "A device", code)
            counts[key] = counts.get(key, 0) + 1
        health["devices"] = [{"name": n, "code": c, "n": k} for (n, c), k in sorted(counts.items())][:20]
    if isinstance(raw.get("disk"), list):
        health["parts"].append("disk")
        health["disks"] = [{"name": plain_name(d.get("n")) or "A disk", "health": DISK_BAD[str(d.get("h") or "").lower()]}
                           for d in raw["disk"] if isinstance(d, dict) and str(d.get("h") or "").lower() in DISK_BAD][:8]
    if isinstance(raw.get("vol"), list):
        health["parts"].append("vol")
        low = []
        for v in raw["vol"]:
            if not isinstance(v, dict) or not re.fullmatch(r"[A-Za-z]:", str(v.get("d") or "")):
                continue
            try:
                size, free = float(v.get("size")), float(v.get("free"))
            except (TypeError, ValueError):
                continue
            if size > 0 and 0 <= free < LOW_FREE_GB * 2**30 and free / size < LOW_FREE_SHARE:
                low.append({"drive": str(v["d"]).upper(), "free_gb": int(free // 2**30), "size_gb": max(1, round(size / 2**30))})
        health["low"] = low[:8]
    if isinstance(raw.get("ev"), list):
        health["parts"].append("ev")
        health.update(health_events(raw["ev"]))
    if isinstance(raw.get("reboot"), bool):
        health["parts"].append("reboot")
        health["reboot"] = raw["reboot"]
    if not health["parts"]:
        return {"ok": False, "error": "The PC health check couldn't read anything."}
    return {"ok": True, "health": health}


# ---------------------------------------------------------------------------------------------
# Open / Show in folder: a file a bot listed on its card (a video to watch, a thumbnail), on this PC
# ---------------------------------------------------------------------------------------------

# Only files that open in a viewer: never programs or scripts, which would run.
OPEN_OK = {
    ".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v", ".mp3", ".wav", ".m4a",
    ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp",
    ".txt", ".md", ".pdf", ".csv", ".json", ".srt", ".vtt", ".log", ".docx", ".xlsx", ".pptx",
}


def _open_default(path: Path) -> None:
    os.startfile(str(path))  # Windows: opens it in its usual app


class Files:
    """Opens a file, or shows it in File Explorer, if it's in your user folder. Swappable parts for tests."""

    def __init__(self, home: Path | None = None, opener=_open_default, run=_run, windows: bool = os.name == "nt"):
        self.home = (home or Path.home()).resolve()
        self.opener = opener
        self.run = run
        self.windows = windows

    def act(self, action: str, raw: str) -> dict:
        if action not in ("open", "reveal") or not isinstance(raw, str) or not raw or len(raw) > 400 or any(ord(c) < 32 for c in raw):
            return {"ok": False, "error": "Unknown request."}
        if not self.windows:
            return {"ok": False, "error": "Opening files works on Windows only."}
        path = Path(raw)
        if not path.is_absolute():
            return {"ok": False, "error": "That isn't a full file path."}
        try:
            path = path.resolve(strict=True)
        except (OSError, RuntimeError):
            return {"ok": False, "error": f"{Path(raw).name} isn't on this PC any more."}
        try:
            path.relative_to(self.home)
        except ValueError:
            return {"ok": False, "error": "The HQ only opens files in your user folder."}
        if action == "reveal":
            # explorer returns 1 even when it worked, so its exit code is ignored
            self.run(["explorer.exe", f"/select,{path}"] if path.is_file() else ["explorer.exe", str(path)])
            return {"ok": True, "note": "Shown in File Explorer on your PC."}
        if not path.is_file():
            return {"ok": False, "error": f"{path.name} is a folder. Use Show in folder."}
        if path.suffix.lower() not in OPEN_OK:
            return {"ok": False, "error": f"The HQ doesn't open {path.suffix or 'files like that'} files. Use Show in folder."}
        try:
            self.opener(path)
        except OSError as exc:
            return {"ok": False, "error": f"Windows couldn't open it: {exc}"[:300]}
        return {"ok": True, "note": f"Opened {path.name} on your PC."}


class Helper:
    def __init__(self, hq_url: str, token: str):
        base = hq_url.rstrip("/")
        self.url = ("wss://" + base[8:] if base.startswith("https://") else "ws://" + base.split("://", 1)[-1]) + "/api/checkin?shell=pc"
        self.token = token
        self.link: WebSocket | None = None
        self.shells: dict[str, Shell] = {}
        self.lock = threading.Lock()
        self.tasks = Tasks()
        self.files = Files()
        self.started = wall()  # when this helper started: at log-on, so about when you signed in
        self.linked = 0.0           # when its connection to the HQ last opened
        self.hold_until = 0.0       # no reconnecting before this (monotonic): it just said "bye" to the HQ
        threading.Thread(target=self._reaper, daemon=True).start()

    def session_ending(self, lparam: int, idle: float | None = None, wait: float = 1.5) -> dict:
        """Windows is ending the session (SessionEnd): say "bye" to the HQ before this helper is closed, and don't
        reconnect for BYE_HOLD seconds, since a new connection would tell the HQ the PC is back. Returns in about
        `wait` seconds at most: Windows gives a program 5 to finish. Said once: {} if it was just said."""
        if time.monotonic() < self.hold_until:
            return {}
        msg = bye_message(lparam, idle_seconds() if idle is None else idle)
        self.hold_until = time.monotonic() + BYE_HOLD
        link = self.link
        if link:
            link.send_text(json.dumps(msg))
            end = time.monotonic() + wait
            while link.backlog() and time.monotonic() < end:
                time.sleep(0.02)
            time.sleep(min(0.2, wait))  # the I/O thread took it off the queue; give it a moment on the wire
        log(f"Windows is {'signing you out' if msg['why'] == 'logoff' else 'shutting down or restarting'}"
            f" (last key or mouse {msg.get('idle', '?')} s ago): {'told the HQ' if link else 'no connection to tell the HQ'}")
        return msg

    def send(self, msg: dict) -> None:
        link = self.link
        if link:
            link.send_text(json.dumps(msg))

    def backlog(self) -> int:
        link = self.link
        return link.backlog() if link else 0

    def handle(self, text: str) -> None:
        try:
            msg = json.loads(text)
        except ValueError:
            return
        if isinstance(msg, dict) and msg.get("t") == "task":
            # PowerShell calls take a second or two: answer from a worker thread
            threading.Thread(target=self.task, args=(msg,), daemon=True).start()
            return
        if not isinstance(msg, dict) or not SID.match(str(msg.get("sid", ""))):
            return
        sid, kind = msg["sid"], msg.get("t")
        with self.lock:
            shell = self.shells.get(sid)
        if kind == "open" and not shell:
            self.open(sid, msg)
        elif kind == "in" and shell:
            shell.last_typed = time.monotonic()
            try:
                shell.console.write(str(msg.get("d", "")))
            except OSError:
                pass
        elif kind == "resize" and shell:
            try:
                shell.console.resize(int(msg.get("rows", 30)), int(msg.get("cols", 100)))
            except (OSError, ValueError):
                pass
        elif kind == "close" and shell:
            self.close(sid, "closed in the HQ")

    def task(self, msg: dict) -> None:
        action, name = str(msg.get("action", "")), str(msg.get("name", ""))
        try:
            if action in ("open", "reveal"):
                name = str(msg.get("path", ""))
                answer = self.files.act(action, name)
            elif action == "applied":
                name = str(msg.get("key", ""))
                answer = self.applied(name)
            elif action == "draft":
                name = str(msg.get("key", ""))
                answer = self.draft(name)
            elif action == "letter":
                name = str(msg.get("key", ""))
                answer = self.letter(name)
            elif action == "revise":
                name = str(msg.get("key", ""))
                answer = self.revise(name, str(msg.get("note", "")))
            elif action == "pick":
                name = str(msg.get("key", ""))
                # no scheduler restart here: it could cut off a running job. The Worker takes the pick
                # off the desk's list itself, and GoodPicks's next check-in reads the tracker fresh.
                answer = review_pick(name, str(msg.get("decision", "")), str(msg.get("email", "")))
            elif action == "bet":
                bet = msg.get("bet") if isinstance(msg.get("bet"), dict) else {}
                name = str(bet.get("ticker", ""))[:60]
                answer = self.log_bet(bet)
            elif action == "why":
                # what Windows logged while this PC was away from the HQ (why_off); it reads, nothing more
                answer = why_off(float(msg.get("since") or 0))
                if answer.get("ok"):
                    answer.update(started=int(self.started * 1000), linked=int(self.linked * 1000))
            elif action == "health":
                answer = pc_health()  # devices, disks and the last days' trouble, as Windows reports them: it reads
            else:
                answer = self.tasks.act(action, name)
        except Exception as exc:  # Task Scheduler not available, timeout, ...
            answer = {"ok": False, "error": f"Couldn't reach Task Scheduler: {exc}"}
        if action in ("run", "restart", "stop", "open", "reveal", "applied", "draft", "letter", "revise", "bet", "pick"):
            log(f"{action} {name} for {msg.get('email') or 'the HQ'}: {answer.get('note') or answer.get('error')}")
        self.send({"t": "task", "id": str(msg.get("id", ""))[:32], **answer})

    def applied(self, key: str) -> dict:
        """Mark applied: that application's status becomes "applied" in the job tracker (you submitted it
        yourself), then the Applications desk checks again so the HQ shows it."""
        import job_deadlines  # the Applications bot owns the tracker; it's next to this file
        answer = job_deadlines.mark_applied(key)
        if answer.get("ok"):
            try:
                if self.tasks.act("restart", "AgentHQ - Job deadlines").get("ok"):
                    answer["note"] += " The Applications desk updates in a minute."
            except Exception:  # the desk catches up at its next hourly check
                pass
        return answer

    def draft(self, key: str) -> dict:
        """Draft application, next to a match on Job Hunter's card: the Career agent runs the ai-job-search /apply
        workflow for that posting (job_drafts.py). It drafts only; you submit it yourself."""
        import job_drafts  # next to this file
        return job_drafts.start(key)

    def letter(self, key: str) -> dict:
        """Read it, next to an application waiting for you to submit: its cover letter as text
        (job_deadlines.read_letter). It reads that one file and changes nothing."""
        import job_deadlines  # next to this file
        return job_deadlines.read_letter(key)

    def revise(self, key: str, note: str) -> dict:
        """Ask for a change, under a drafted cover letter you've just read: the Career agent makes that one change to
        that one letter and rebuilds its PDF (job_drafts.revise). It never submits anything."""
        import job_drafts  # next to this file
        return job_drafts.revise(key, note)

    def log_bet(self, bet: dict) -> dict:
        """Log a Kalshi bet in your P&L ledger (the Money bot's code), then refresh the Money tab."""
        import money  # next to this file; it imports pnl-ledger the same way the Money bot does
        answer = money.log_bet(bet)
        if answer.get("ok"):
            self.refresh_money(money)
        return answer

    def refresh_money(self, money) -> None:
        """Re-send the Money tab after a bet is logged. The Money bot does it when its task is set up and on (restarting
        it runs its check now). On a PC where that task is off or missing, the bet went into this PC's ledger all the
        same, so the same check runs once from here, in the background: until Dec 26 2026 the Money tab, and the
        "Logged" mark on the pick, then stayed as they were."""
        try:
            if self.tasks.act("restart", "AgentHQ - Money").get("ok"):  # it re-sends the Money tab in a few seconds
                return
        except Exception:
            pass

        def once():
            try:
                money.run_once(quiet=True)
            except Exception as exc:
                log(f"couldn't refresh the Money tab after logging a bet ({type(exc).__name__}: {exc})")

        threading.Thread(target=once, name="money-refresh", daemon=True).start()

    def open(self, sid: str, msg: dict) -> None:
        with self.lock:
            busy = len(self.shells) >= MAX_SHELLS
        if busy:
            self.send({"sid": sid, "t": "exit", "reason": f"{MAX_SHELLS} PowerShell windows are already open. Close one first."})
            return
        want = msg.get("cwd")
        folder = Path(want) if isinstance(want, str) and want and Path(want).is_dir() else Path.home()
        try:
            rows, cols = max(5, min(200, int(msg.get("rows", 30)))), max(20, min(500, int(msg.get("cols", 100))))
            shell = Shell(self, sid, folder, rows, cols)
        except Exception as exc:
            self.send({"sid": sid, "t": "exit", "reason": f"Couldn't start PowerShell: {exc}"})
            log(f"couldn't start a shell for {msg.get('email') or 'the HQ'}: {exc}")
            return
        with self.lock:
            self.shells[sid] = shell
        log(f"opened shell {sid} in {folder} for {msg.get('email') or 'the HQ'}")

    def close(self, sid: str, why: str) -> None:
        with self.lock:
            shell = self.shells.pop(sid, None)
        if shell:
            shell.console.kill()
            log(f"closed shell {sid}: {why}")

    def ended(self, shell: Shell) -> None:
        with self.lock:
            mine = self.shells.get(shell.sid) is shell
            if mine:
                del self.shells[shell.sid]
        if mine:
            log(f"shell {shell.sid} exited")
        self.send({"sid": shell.sid, "t": "exit", "code": shell.console.exit_code()})

    def _reaper(self) -> None:
        while True:
            time.sleep(30)
            now = time.monotonic()
            with self.lock:
                idle = [s for s in self.shells.values() if now - s.last_typed > IDLE_LIMIT]
            for s in idle:
                self.send({"sid": s.sid, "t": "exit", "reason": "Closed after 30 minutes with no typing."})
                self.close(s.sid, "30 minutes with no typing")

    def run(self) -> None:
        wait = 2
        while True:
            try:
                link = WebSocket(self.url, {"Authorization": f"Bearer {self.token}", **host_header()})
            except Refused as exc:
                log(f"the HQ refused this PC: {explain(exc)}")
                time.sleep(60)
                continue
            except (OSError, Closed, ValueError) as exc:
                log(f"can't reach the HQ ({exc}); trying again in {wait} s")
                time.sleep(wait)
                wait = min(wait * 2, 60)
                continue
            wait = 2
            self.link = link
            self.linked = wall()
            with self.lock:
                still_open = list(self.shells)
            self.send({"t": "hello", "sids": still_open})
            log("connected: you can open PowerShell from the HQ")
            try:
                link.run(self.handle)
            except (OSError, Closed) as exc:
                if time.monotonic() < self.hold_until:
                    log("the HQ closed the connection after the goodbye")
                else:
                    log(f"lost the HQ connection ({exc}); reconnecting")
            finally:
                self.link = None
                link.close()
            time.sleep(1)
            if time.monotonic() < self.hold_until:
                # still running after saying "bye": if Windows doesn't close this helper, it wasn't shutting down
                # after all, and connecting again puts that right with the HQ
                while time.monotonic() < self.hold_until:
                    time.sleep(1)
                log("still running after the goodbye, so Windows didn't close this session: connecting again")


def pc_name() -> str:
    """This PC's name for the HQ: letters, digits, dot, dash and underscore, at most 40 (it travels in a header)."""
    try:
        return re.sub(r"[^A-Za-z0-9._-]", "-", platform.node())[:40]
    except Exception:
        return ""


def host_header() -> dict:
    """Sent as this helper connects. The HQ lets one PC hold the connection: with a name it can tell this PC connecting
    again (which replaces its old connection) from a second PC (which waits, and is listed on the Two PCs desk)."""
    name = pc_name()
    return {"X-HQ-Host": name} if name else {}


def explain(exc: Refused) -> str:
    if exc.status == 409:
        try:
            other = str(json.loads(exc.body).get("holder") or "")
        except (ValueError, AttributeError):
            other = ""
        return (f"another PC{f' ({other})' if other else ''} is the HQ's PC right now, so this one waits and asks again "
                'each minute. Only one can be: turn the "AgentHQ - PowerShell helper" task off on one of them.')
    if exc.status == 401:
        return "SHELL_TOKEN doesn't match the Worker's. Run scripts\\new-shell-token.ps1, then restart this helper in a new terminal."
    if exc.status == 503:
        return "the Worker has no SHELL_TOKEN yet. Run scripts\\new-shell-token.ps1."
    if exc.status == 404:
        return 'PowerShell is off in the Worker, or the new version isn\'t deployed. Check "SHELL": "on" in wrangler.jsonc and run npx wrangler deploy.'
    if exc.status in (301, 302, 303, 307, 308) or "cloudflareaccess" in exc.body:
        return "Cloudflare Access asked for a login. The Access bypass for /api/checkin must stay in place."
    return f"HTTP {exc.status}: {exc.body[:200]}"


def main() -> int:
    url, token = setting("HQ_URL"), setting("SHELL_TOKEN")
    if not url:
        print("HQ_URL isn't set. Run:  setx HQ_URL https://agent-hq.<your-subdomain>.workers.dev  and open a new terminal.")
        return 1
    if not token:
        print("SHELL_TOKEN isn't set. Run scripts\\new-shell-token.ps1 first, then open a new terminal.")
        return 1
    if os.name == "nt":
        try:
            import winpty  # noqa: F401
        except ImportError:
            print("pywinpty isn't installed. Run:  pip install pywinpty")
            return 1
    log(f"PowerShell helper started ({shell_command()}). Press Ctrl+C to stop.")
    try:
        helper = Helper(url, token)
        if SessionEnd(helper.session_ending).start():
            log("will tell the HQ when Windows shuts down, restarts or signs you out")
        helper.run()
    except KeyboardInterrupt:
        log("PowerShell helper stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
