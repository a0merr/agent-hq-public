"""Application deadlines desk. Run: python test/job_deadlines.py"""
import sys
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
from job_deadlines import plan, when  # noqa: E402

today = date(2026, 12, 16)
row = lambda company, status, deadline="", fit="80", role="Intern": {  # noqa: E731
    "company": company, "role": role, "status": status, "deadline": deadline, "fit_rating": fit, "source": f"https://example.com/{company}"}

rows = [row("Acme", "drafted", "2026-12-21", "85"), row("Globex", "drafted"), row("Initech", "applied", "2026-12-17"),
        row("Old Co", "drafted", "2026-12-01"), row("Umbrella", "Drafted", "", "70", "SWE | Agents")]

p = plan(rows, today)
assert p["status"] == "idle" and p["count"] == 4, p  # Initech is already applied
assert p["message"] == "4 drafted to submit; next deadline Acme Dec 21 (in 5 days)", p["message"]
assert p["title"] == "Applications to submit (4)"
table = p["report"].splitlines()
assert table[6].startswith("| Old Co |") and "passed Dec 1" in table[6]  # dated first, soonest first
assert table[7].startswith("| Acme |") and "[open](https://example.com/Acme)" in table[7]
assert table[8].startswith("| Globex |") and "not stated" in table[8]  # then by fit
assert "SWE / Agents" in p["report"]  # a pipe can't break the table

# the day before: waiting on you (one phone alert), and it says so
p2 = plan(rows, date(2026, 12, 20))
assert p2["status"] == "needs_approval" and p2["message"] == "Acme closes tomorrow (Dec 21), still drafted", p2
assert plan(rows, date(2026, 12, 21))["message"] == "Acme closes today (Dec 21), still drafted"
assert plan(rows, date(2026, 12, 19))["status"] == "idle"
assert plan(rows, date(2026, 12, 19), due_days=2)["status"] == "needs_approval"

# the report only changes (and is re-posted) when the list changes
assert plan(rows, date(2026, 12, 17))["key"] == p["key"]
assert plan(rows[:2], today)["key"] != p["key"]

empty = plan([row("Initech", "applied")], today)
assert empty["status"] == "idle" and empty["message"] == "No drafted applications waiting" and empty["count"] == 0
assert when(date(2026, 12, 18), today) == "Dec 18 (in 2 days)"
print("job deadlines test passed")
