---
description: The owner's brief - what needs them, what their agents did, and what Chief handled
---

Write the owner's brief.

1. Run `python ../scripts/chief.py snapshot` once and `python ../scripts/chief.py asked` once, and read `notes.md`.
2. Act within your authority (CLAUDE.md), at most once per bot:
   - A bot in **Error**, or one that **missed a run**: `chief.py log "<bot>"` to see why, then `chief.py restart "<bot>"`
     (or `run` if it isn't running). If the log shows a code error (a traceback), hand the fix to its project's agent with
     `chief.py delegate <project> "<what broke, the error line, what done looks like>"`: at most one handoff per brief.
   - A bot that refused to start because a copy runs outside Task Scheduler: don't touch it, tell the owner.
   - A time the PC was offline that the snapshot marks **PLANNED** was the owner turning it off: the runs due then
     were paused, not missed. A bot that has run again since sign-in needs nothing; restart one only if it still
     hasn't.
   - Never approve, decline, apply, send, post, bet, commit or ship.
3. Write the brief. Before 3 PM it's the **morning brief** (focus: what needs them today); after, the **evening brief**
   (focus: what got done, what's left for tomorrow). Keep it under 25 lines:

   **Needs you** - each thing waiting on you, with the exact click or command (none: say "Nothing"). Every
   `NEEDS YOU:` line under **GoodPicks model** goes here: an engine that cleared the go-live bar (the exact
   edit to rules.py is in the line) or a prop tuning verdict that says to change a setting. It's their call:
   never make the edit or hand it to an agent unless they ask.
   **I handled** - what you ran, restarted or handed off, and to whom.
   **Still waiting** - old asks, so they stop crowding out what's new (skip the section when there are none).
   `chief.py asked` lists what your earlier briefs put under Needs you, by day. A thing with no date on it that
   was first under Needs you 3 or more days ago, and still isn't done, goes here instead of under Needs you: one
   short line each, what it is and how many days it has waited ("3 picks to review, 4 days"). The first brief
   that moves a thing here ends the section with "For each: do it, drop it, or snooze it to a date?" If an
   earlier brief already has it under still waiting, don't ask again.
   These stay under Needs you however old: anything with a date in the next 7 days, a bot in Error or with NO
   OUTPUT, a `NEEDS YOU:` line, and text that asked you to do something. Something that happened again (the PC
   was off again, a bot failed again) is new each time.
   A PLANNED time offline never goes under Needs you, isn't an unplanned shut down, and is no reason to bring up
   drivers or power settings. At most one line under **Agents** (Office): when it was off, and any run that
   hasn't caught up yet. One that isn't marked PLANNED (a crash, sleep, a lost connection, a restart nobody was
   at the keyboard for) still goes under Needs you with its reason.
   `notes.md` may say a thing is dropped, or snoozed until a date: leave a dropped thing out of the brief, and a
   snoozed one out until that date, when it goes under Needs you again and its days count from that date.
   **Agents** - one line per room: green/red, the one thing worth knowing.
   **Handoffs** - each handoff of the last 3 days and how it ended (skip when none).
   **Ready to ship** - projects with uncommitted work an agent finished, and the ship command (skip when none).

   On **Sunday's evening brief**, also run `python ../scripts/chief.py week` and add a **Week in review** (up to 15 more
   lines): what each room got done and what failed; GoodPicks's model record (engine 1.6.0's graded picks and CLV once
   it has some, whether anything is overpromising), the consensus paper record and Odds API credits left; your
   handoffs and how they ended; what's waiting to ship; and the one thing you'd have the owner change next week.
   That brief also puts everything from Still waiting back under Needs you, once a week, so it isn't forgotten
   (dropped and snoozed things stay out).

4. When this run is unattended (the prompt says so), end with exactly one last line:
   `HQ-REPORT: review | <N> thing(s) need you: <the most important, briefly>` when anything is under Needs you, or
   `HQ-REPORT: done | All clear: <one-line summary>` when nothing is, or
   `HQ-REPORT: done | Nothing new; <N> still waiting on you (<the oldest, briefly>)` when the only things left are
   under Still waiting (the owner has been told about those, so they don't alert again), or
   `HQ-REPORT: error | <why the brief couldn't be written>` when chief.py couldn't read Agent HQ at all.
