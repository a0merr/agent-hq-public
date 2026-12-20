---
description: The owner's brief - what needs them, what their agents did, and what Chief handled
---

Write the owner's brief.

1. Run `python ../scripts/chief.py snapshot` once, and read `notes.md`.
2. Act within your authority (CLAUDE.md), at most once per bot:
   - A bot in **Error**, or one that **missed a run**: `chief.py log "<bot>"` to see why, then `chief.py restart "<bot>"`
     (or `run` if it isn't running). If the log shows a code error (a traceback), hand the fix to its project's agent with
     `chief.py delegate <project> "<what broke, the error line, what done looks like>"`: at most one handoff per brief.
   - A bot that refused to start because a copy runs outside Task Scheduler: don't touch it, tell the owner.
   - Never approve, decline, apply, send, post, bet, commit or ship.
3. Write the brief. Before 3 PM it's the **morning brief** (focus: what needs them today); after, the **evening brief**
   (focus: what got done, what's left for tomorrow). Keep it under 25 lines:

   **Needs you** - each thing waiting on you, with the exact click or command (none: say "Nothing"). Every
   `NEEDS YOU:` line under **GoodPicks model** goes here: an engine that cleared the go-live bar (the exact
   edit to rules.py is in the line) or a prop tuning verdict that says to change a setting. It's their call:
   never make the edit or hand it to an agent unless they ask.
   **I handled** - what you ran, restarted or handed off, and to whom.
   **Agents** - one line per room: green/red, the one thing worth knowing.
   **Handoffs** - each handoff of the last 3 days and how it ended (skip when none).
   **Ready to ship** - projects with uncommitted work an agent finished, and the ship command (skip when none).

   On **Sunday's evening brief**, also run `python ../scripts/chief.py week` and add a **Week in review** (up to 15 more
   lines): what each room got done and what failed; GoodPicks's model record (engine 1.6.0's graded picks and CLV once
   it has some, whether anything is overpromising), the consensus paper record and Odds API credits left; your
   handoffs and how they ended; what's waiting to ship; and the one thing you'd have the owner change next week.

4. When this run is unattended (the prompt says so), end with exactly one last line:
   `HQ-REPORT: review | <N> thing(s) need you: <the most important, briefly>` when anything is under Needs you, or
   `HQ-REPORT: done | All clear: <one-line summary>` when nothing is, or
   `HQ-REPORT: error | <why the brief couldn't be written>` when chief.py couldn't read Agent HQ at all.
