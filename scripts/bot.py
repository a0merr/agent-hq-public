"""Run one Claude Code bot unattended and report it to Agent HQ.

    python scripts\\bot.py job-hunter            run the bot described in bots\\job-hunter.json
    python scripts\\bot.py job-hunter --dry-run  show what it would run
    python scripts\\bot.py job-hunter --at 08:12 --days Monday,Tuesday,Wednesday,Thursday,Friday
        the scheduled form (schedule-bot.ps1 sets it up): runs only if the latest scheduled time has
        no run yet, so a run missed while the PC was off or asleep happens at the next log-on.
        Several times a day: --at 08:40,21:10
    python scripts\\bot.py logs\\chief-tasks\\goodpicks-2026-12-19-1102.json
        a one-off bot file anywhere (Chief's delegated tasks, scripts\\chief.py)

Each bot is a JSON file in bots\\: a name and room for its desk, the folder Claude Code works in,
the prompt, the tools it may use without asking, and where to save its full report. The runner:

1. sets the desk to "working",
2. runs  claude -p  in that folder with the prompt on stdin (never on the command line, so no
   character in it can be misread by Windows), hooks switched off for this run so the bot shows as
   one desk, and only the tools listed in the bot file allowed,
3. while it runs, sends each step (what Claude says, each tool it uses and whether it worked) to the
   bot's terminal in the office, and prints the same lines here (the log file when scheduled),
4. saves the whole answer to the bot's report folder,
5. reads the answer's last "HQ-REPORT: review|done|error | summary" line and sets the desk:
   review -> yellow (needs your approval), done -> teal, error -> red.

A bot file may also have "run_if": a command (a list, run in the bot's folder; "python" means this Python)
that decides whether there's anything to do. Exit 0 runs the bot; anything else skips it quietly, without
touching its desk. Chief's question-answering bot (bots\\chief-ask.json) uses it so its 15-minute check
starts Claude Code only when a question is waiting.

Nothing here applies, posts, buys or sends anything; a bot's prompt says what it may do.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime, timedelta
from pathlib import Path

from agent_hq import checkin, limit_stop, log_lines, post_report

HQ = Path(__file__).resolve().parent.parent
BOTS = HQ / "bots"
BEAT_S = 60  # how often a running bot says it is still working, and asks whether it has passed its spending limit
REPORT = re.compile(r"^\s*\**\s*HQ-REPORT:\s*(review|done|error)\s*\|\s*(.+?)\s*\**\s*$", re.I | re.M)
STATUS = {"review": "needs_approval", "done": "answered", "error": "error"}


def load(name: str) -> dict:
    path = Path(name) if name.lower().endswith(".json") else BOTS / f"{name}.json"
    if not path.exists():
        have = ", ".join(sorted(p.stem for p in BOTS.glob("*.json"))) or "none"
        raise SystemExit(f"No bot file {path}. Bots: {have}")
    bot = json.loads(path.read_text(encoding="utf-8-sig"))
    for key in ("name", "room", "folder", "prompt"):
        if not bot.get(key):
            raise SystemExit(f"{path} is missing '{key}'")
    bot["folder"] = Path(os.path.expanduser(bot["folder"]))
    return bot


DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]


class Schedule:
    """The times a scheduled bot runs: one or more clock times (08:40,21:10) on some days of the week (local time)."""

    def __init__(self, at: str, days: str):
        self.times = []
        for part in (at or "").split(","):
            m = re.fullmatch(r"\s*(\d{1,2}):(\d{2})\s*", part)
            if not m or int(m.group(1)) > 23 or int(m.group(2)) > 59:
                raise SystemExit(f"--at must look like 08:12 (or 08:12,21:10), not {at!r}")
            self.times.append((int(m.group(1)), int(m.group(2))))
        self.times = sorted(set(self.times))
        self.hour, self.minute = self.times[0]
        names = [d.strip().lower() for d in re.split(r"[,\s]+", days or "") if d.strip()]
        self.days = sorted({DAYS.index(n) for n in names if n in DAYS})
        if not self.days or len(self.days) != len(set(names)):
            raise SystemExit(f"--days must be day names like Monday,Wednesday, not {days!r}")

    def slot(self, day: datetime, hm: tuple | None = None) -> datetime:
        h, m = hm or (self.hour, self.minute)
        return day.replace(hour=h, minute=m, second=0, microsecond=0)

    def last(self, now: datetime) -> datetime:
        """The latest scheduled time at or before now."""
        for back in range(8):
            for hm in reversed(self.times):
                t = self.slot(now - timedelta(days=back), hm)
                if t.weekday() in self.days and t <= now:
                    return t
        raise AssertionError("no scheduled day in a week")

    def next(self, now: datetime) -> datetime:
        """The first scheduled time after now."""
        for ahead in range(8):
            for hm in self.times:
                t = self.slot(now + timedelta(days=ahead), hm)
                if t.weekday() in self.days and t > now:
                    return t
        raise AssertionError("no scheduled day in a week")

    def text(self) -> str:
        clocks = [datetime(2000, 1, 1, h, m).strftime("%I:%M %p").lstrip("0") for h, m in self.times]
        clock = clocks[0] if len(clocks) == 1 else f"{', '.join(clocks[:-1])} and {clocks[-1]}"
        if self.days == [0, 1, 2, 3, 4]:
            when = "Weekdays"
        elif self.days == list(range(7)):
            when = "Every day"
        else:
            when = ", ".join(DAYS[d][:3].title() for d in self.days)
        return f"{when} at {clock}"


def nice(t: datetime) -> str:
    return t.strftime("%a %I:%M %p").replace(" 0", " ")  # Tue 8:12 AM


def last_run_file(key: str) -> Path:
    return HQ / "logs" / f"bot-{key}.lastrun"


def ran_since(key: str, since: datetime) -> bool:
    """True if this bot already started a run at or after `since` (local time)."""
    try:
        return float(last_run_file(key).read_text(encoding="utf-8").strip()) >= since.timestamp()
    except (OSError, ValueError):
        return False


def find_claude() -> str:
    found = shutil.which("claude")
    if found:
        return found
    for guess in (Path.home() / ".local" / "bin" / "claude.exe", Path(os.environ.get("APPDATA", "")) / "npm" / "claude.cmd"):
        if guess.exists():
            return str(guess)
    raise SystemExit("Couldn't find Claude Code (the 'claude' command). Is it installed for this Windows user?")


def parse_report(text: str) -> tuple[str, str]:
    """(status, summary) from the last HQ-REPORT line, or ('', '') if there is none."""
    hits = REPORT.findall(text or "")
    if not hits:
        return "", ""
    kind, summary = hits[-1]
    return STATUS[kind.lower()], summary.strip()[:300]


def last_line(text: str) -> str:
    lines = [l.strip() for l in (text or "").splitlines() if l.strip()]
    return lines[-1][:200] if lines else ""


def short_target(tool_input) -> str:
    """The interesting part of a tool call: its command, file, search or URL."""
    if not isinstance(tool_input, dict):
        return ""
    for key in ("command", "file_path", "notebook_path", "pattern", "url", "query", "skill", "description", "prompt"):
        value = tool_input.get(key)
        if isinstance(value, str) and value.strip():
            value = " ".join(value.split())
            if key in ("file_path", "notebook_path"):
                value = "/".join(re.split(r"[\\/]+", value)[-3:])
            return value[:400]
    return ""


def result_text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(c.get("text", "") for c in content if isinstance(c, dict) and c.get("type") == "text")
    return ""


def term_lines(event: dict) -> list[dict]:
    """Terminal lines for one event of  claude -p --output-format stream-json ."""
    kind = event.get("type")
    sub = "(subagent) " if event.get("parent_tool_use_id") else ""
    lines = []
    if kind == "system" and event.get("subtype") == "init":
        lines.append({"k": "start", "t": f"Claude Code started ({event.get('model', 'default model')})"})
    elif kind == "assistant":
        for part in (event.get("message") or {}).get("content") or []:
            if not isinstance(part, dict):
                continue
            if part.get("type") == "text" and part.get("text", "").strip():
                lines.append({"k": "say", "t": sub + part["text"].strip()})
            elif part.get("type") == "tool_use":
                target = short_target(part.get("input"))
                lines.append({"k": "tool", "t": f"{sub}{part.get('name', 'Tool')}{': ' + target if target else ''}", "ref": part.get("id", "")})
    elif kind == "user":
        for part in (event.get("message") or {}).get("content") or []:
            if isinstance(part, dict) and part.get("type") == "tool_result":
                if part.get("is_error"):
                    text = "\n".join(result_text(part.get("content")).strip().splitlines()[:8])[:600]
                    lines.append({"k": "fail", "t": text or "Failed", "ref": part.get("tool_use_id", "")})
                else:
                    lines.append({"k": "ok", "t": "", "ref": part.get("tool_use_id", "")})
    elif kind == "result":
        turns, ms = event.get("num_turns"), event.get("duration_ms")
        bits = [f"{turns} turns" if turns else "", f"{ms / 60000:.1f} min" if isinstance(ms, (int, float)) else ""]
        lines.append({"k": "error" if event.get("is_error") else "stop", "t": "Finished" + (f" ({', '.join(b for b in bits if b)})" if any(bits) else "")})
    return lines


class Terminal:
    """Prints each line and sends them to Agent HQ in small batches every 2 seconds."""

    MARK = {"say": "", "tool": "> ", "ok": "  ok", "fail": "  FAILED: ", "start": "== ", "stop": "== ", "error": "!! ", "note": "-- "}

    def __init__(self, name: str):
        self.name, self.queue, self.lock = name, [], threading.Lock()
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    def add(self, line: dict):
        print(f"{self.MARK.get(line['k'], '')}{line['t']}", flush=True)
        with self.lock:
            self.queue.append(line)

    def _flush(self):
        with self.lock:
            batch, self.queue = self.queue[:50], self.queue[50:]
        if batch:
            log_lines(self.name, batch)

    def _run(self):
        while not self.stop.wait(2):
            self._flush()

    def close(self):
        self.stop.set()
        self.thread.join(timeout=5)
        while self.queue:
            self._flush()


def stream(cmd: list, prompt: str, folder: Path, limit_s: int, term: Terminal, on_session=None, on_start=None) -> tuple[str, str, int]:
    """Run Claude Code, turning its stream-json output into terminal lines. Returns (answer, stderr, exit code).
    on_session(id) is called once with the session id from Claude Code's first ("init") event.
    on_start(process) is called once it is running, so the caller can end it (a bot past its spending limit)."""
    proc = subprocess.Popen(cmd, cwd=folder, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            text=True, encoding="utf-8", errors="replace")
    if on_start:
        on_start(proc)
    errors: list[str] = []
    threading.Thread(target=lambda: errors.extend(proc.stderr), daemon=True).start()
    fired = threading.Event()  # set when the time limit stops Claude Code
    timer = threading.Timer(limit_s, lambda: (fired.set(), proc.kill()))
    timer.start()
    said: list[str] = []
    answer = None
    try:
        proc.stdin.write(prompt)
        proc.stdin.close()
        for raw in proc.stdout:
            try:
                event = json.loads(raw)
            except ValueError:
                if raw.strip():
                    term.add({"k": "note", "t": raw.strip()[:400]})
                continue
            if not isinstance(event, dict):
                continue
            if on_session and event.get("type") == "system" and event.get("subtype") == "init" and event.get("session_id"):
                try:
                    on_session(str(event["session_id"]))
                except Exception:  # linking the session is for the token counts only; never stop the run for it
                    pass
                on_session = None
            if event.get("type") == "result":
                answer = event.get("result") if isinstance(event.get("result"), str) else answer
            for line in term_lines(event):
                if line["k"] == "say" and not event.get("parent_tool_use_id"):
                    said.append(line["t"])
                term.add(line)
        code = proc.wait()
    finally:
        timer.cancel()
    if fired.is_set() and answer is None:
        return "\n\n".join(said), f"stopped after {limit_s // 60} minutes", 124
    return (answer if answer is not None else "\n\n".join(said)), "".join(errors), code


def lock(bot: dict) -> Path | None:
    """Skip a run if the same bot is still running (a stale lock older than its time limit is ignored)."""
    path = Path(tempfile.gettempdir()) / f"agent-hq-bot-{re.sub(r'[^a-z0-9]+', '-', bot['name'].lower())}.lock"
    limit = 60 * int(bot.get("timeout_minutes", 45))
    if path.exists() and time.time() - path.stat().st_mtime < limit:
        return None
    path.write_text(str(os.getpid()), encoding="utf-8")
    return path


def has_work(bot: dict, runner=subprocess.run) -> bool:
    """The bot's run_if check: True when it has none, or when it exits 0 (anything else, or a crash: skip)."""
    cond = bot.get("run_if")
    if not cond:
        return True
    cmd = [str(x) for x in cond]
    if cmd and cmd[0] == "python":
        cmd[0] = sys.executable
    try:
        return runner(cmd, cwd=str(bot["folder"]), capture_output=True, timeout=60).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def run(bot: dict, *, claude: str | None = None, dry: bool = False, sched: Schedule | None = None, key: str = "") -> int:
    name, room = bot["name"], bot["room"]
    folder: Path = bot["folder"]
    if dry:  # show what would run; touch nothing, report nothing
        settings = {"disableAllHooks": True, "permissions": {"allow": list(bot.get("allow", [])), "deny": list(bot.get("deny", []))}}
        print(f"Would run in {folder} ({'found' if folder.is_dir() else 'NOT FOUND'}):\n  claude -p --output-format stream-json --verbose --settings <temp file>"
              f"\nAllowed tools: {', '.join(settings['permissions']['allow'])}\nPrompt:\n{bot['prompt']}")
        return 0
    if not folder.is_dir():
        checkin(name, "error", group=room, system="Claude Code", message=f"Folder not found: {folder}")
        print(f"Folder not found: {folder}", file=sys.stderr)
        return 1
    if not has_work(bot):
        print(f"{name}: nothing to do ({' '.join(map(str, bot['run_if']))} said no); skipped.")
        return 0
    # past today's spending limit, with "Stop it at the limit" ticked on its card: it doesn't start (the HQ told you
    # the day it passed). Its desk says why, and this counts as the run, so the HQ doesn't call it missed.
    why = limit_stop(name)
    if why:
        checkin(name, "idle", group=room, system="Claude Code", message=why[:140], detail=why,
                next_run=sched.next(datetime.now()).timestamp() if sched else None,
                schedule=sched.text() if sched else "")
        print(f"{name}: not started. {why}")
        return 0
    claude = claude or find_claude()
    settings = {"disableAllHooks": True, "permissions": {"allow": list(bot.get("allow", [])), "deny": list(bot.get("deny", []))}}
    cmd = [claude, "-p", "--output-format", "stream-json", "--verbose"]

    held = lock(bot)
    if held is None:
        print(f"{name} is already running; skipped.")
        return 0
    started = time.time()
    if key:  # remembered so a log-on doesn't run it again (schedule-bot.ps1 also starts it at log-on)
        last_run_file(key).parent.mkdir(parents=True, exist_ok=True)
        last_run_file(key).write_text(str(started), encoding="utf-8")
    stamp = datetime.now().strftime("%Y-%m-%d-%H%M")
    reports = folder / bot.get("save_to", "bot-reports")
    reports.mkdir(parents=True, exist_ok=True)
    report_path = reports / f"{stamp}.md"
    tmp = Path(tempfile.gettempdir()) / f"agent-hq-bot-settings-{os.getpid()}.json"
    tmp.write_text(json.dumps(settings), encoding="utf-8")
    working = bot.get("working_message") or "Running"
    checkin(name, "working", group=room, system="Claude Code", message=working)
    # heartbeat: keeps the desk fresh during long runs (Agent HQ marks "No update" after 15 quiet minutes), and
    # asks whether the run has passed today's spending limit with "Stop it at the limit" on: then Claude Code is ended
    done = threading.Event()
    procs: list = []   # Claude Code's process, once it is running
    halted: list = []  # why the run was stopped at its limit

    def beat():
        while not done.wait(BEAT_S):
            why = limit_stop(name)
            if why and procs:
                halted.append(why)
                try:
                    procs[0].kill()
                except OSError:
                    pass
                return
            checkin(name, "working", group=room, system="Claude Code", log=False,
                    message=f"{working} ({(time.time() - started) / 60:.0f} min so far)")

    threading.Thread(target=beat, daemon=True).start()
    term = Terminal(name)
    term.add({"k": "note", "t": f"Run started {datetime.now():%a %b %d, %I:%M %p} in {folder}"})
    try:
        # hooks are off for the run, so the session id goes with a check-in: its token counts land on this desk
        link = lambda sid: checkin(name, "working", group=room, system="Claude Code", log=False, message=working, session=sid)
        out, err, code = stream([*cmd, "--settings", str(tmp)], bot["prompt"], folder, 60 * int(bot.get("timeout_minutes", 45)), term,
                                on_session=link, on_start=procs.append)
    except OSError as exc:
        out, err, code = "", f"couldn't start Claude Code: {exc}", 127
    finally:
        done.set()
        tmp.unlink(missing_ok=True)
        held.unlink(missing_ok=True)
    if halted:
        term.add({"k": "stop", "t": halted[0][:400]})
    elif code != 0:
        term.add({"k": "error", "t": (err.strip().splitlines() or [f"Claude Code stopped (exit {code})"])[-1][:400]})

    minutes = (time.time() - started) / 60
    report_text = f"# {name}, {stamp}\n\n{out}\n" + (f"\n---\nerrors:\n```\n{err.strip()[-2000:]}\n```\n" if err.strip() else "")
    report_path.write_text(report_text, encoding="utf-8")
    status, summary = parse_report(out)
    if halted:  # stopped on purpose, part-way: not an error, and not a finished report
        status, summary = "idle", halted[0]
    elif code != 0 and status != "error":
        status, summary = "error", f"Claude Code stopped (exit {code}): {last_line(err) or last_line(out) or 'no output'}"
    if not status:
        status, summary = "answered", last_line(out) or "Finished with no summary"
    try:
        rel = report_path.relative_to(folder)
    except ValueError:  # a report folder outside the work folder (Chief's delegated tasks keep theirs in agent-hq\\logs)
        rel = report_path
    shown = str(rel) if rel.is_absolute() else f"{folder.name}\\{rel}"
    term.add({"k": "note", "t": f"Report saved: {shown}"})
    term.close()
    checkin(name, status, group=room, system="Claude Code", message=summary[:140],
            detail=f"{summary}\nFull report: {shown} ({minutes:.0f} min)",
            next_run=sched.next(datetime.now()).timestamp() if sched else None,
            schedule=sched.text() if sched else "")
    if not halted:  # half a report isn't posted (a brief cut short would go to Discord as if it were whole)
        post_report(name, f"{name}, {stamp}", report_text)  # after the check-in, so the card's Report button points at it
    print(f"{name}: {summary}\nReport: {report_path}")
    return 0 if status != "error" else 1


def main() -> int:
    p = argparse.ArgumentParser(description="Run a Claude Code bot unattended and report it to Agent HQ")
    p.add_argument("bot", help="bot file name in bots\\ (without .json), or the path of a bot .json file")
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--at", help="scheduled time, like 08:12 (with --days): skip if that run already happened")
    p.add_argument("--days", default="Monday,Tuesday,Wednesday,Thursday,Friday", help="scheduled days, like Monday,Friday")
    args = p.parse_args()
    bot = load(args.bot)
    if args.bot.lower().endswith(".json"):
        args.bot = Path(args.bot).stem  # the key its last run is remembered under
    if not args.at:
        return run(bot, dry=args.dry_run, key=args.bot)  # a manual run counts too: a log-on won't repeat it
    sched = Schedule(args.at, args.days)
    now = datetime.now()
    due = sched.last(now)
    if ran_since(args.bot, due) and not args.dry_run:
        print(f"{bot['name']}: already ran for {nice(due)}; next run {nice(sched.next(now))}.")
        return 0
    if now - due > timedelta(minutes=15):
        print(f"{bot['name']}: catching up on the {nice(due)} run.")
        bot["working_message"] = f"{bot.get('working_message') or 'Running'} (catching up on the {nice(due)} run)"
    return run(bot, dry=args.dry_run, sched=sched, key=args.bot)


if __name__ == "__main__":
    sys.exit(main())
