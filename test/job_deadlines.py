"""Application deadlines desk. Run: python test/job_deadlines.py"""
import sys
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
from job_deadlines import plan, when, mark_applied, row_key  # noqa: E402

today = date(2026, 12, 16)
row = lambda company, status, deadline="", fit="80", role="Intern": {  # noqa: E731
    "company": company, "role": role, "status": status, "deadline": deadline, "fit_rating": fit, "source": f"https://example.com/{company}"}

rows = [row("Acme", "drafted", "2026-12-21", "85"), row("Globex", "drafted"), row("Initech", "applied", "2026-12-17"),
        row("Old Co", "drafted", "2026-12-01"), row("Umbrella", "Drafted", "", "70", "SWE | Agents")]

p = plan(rows, today, due_days=1)
assert p["status"] == "idle" and p["count"] == 4, p  # Initech is already applied
assert p["message"] == "4 drafted to submit; next deadline Acme Dec 21 (in 5 days)", p["message"]
assert p["title"] == "Applications to submit (4)"
table = p["report"].splitlines()
assert table[6].startswith("| Old Co |") and "passed Dec 1" in table[6]  # dated first, soonest first
assert table[7].startswith("| Acme |") and "[open](https://example.com/Acme)" in table[7]
assert table[8].startswith("| Globex |") and "not stated" in table[8]  # then by fit
assert "SWE / Agents" in p["report"]  # a pipe can't break the table

# within a week (the default): waiting on you, counting the days down so it comes back each day
p7 = plan(rows, today)
assert p7["status"] == "needs_approval" and p7["message"] == "Acme application closes Dec 21 (in 5 days), not submitted yet", p7
assert plan(rows, date(2026, 12, 13))["status"] == "idle"  # 8 days out
ask = p7["ask"]
assert [i["t"] for i in ask["items"]] == ["Acme: Intern", "Globex: Intern", "Umbrella: SWE | Agents", "Old Co: Intern"], ask
assert ask["items"][0] == {"t": "Acme: Intern", "s": "Closes Dec 21 (in 5 days), fit 85", "u": "https://example.com/Acme",
                           "k": row_key(rows[0]), "a": "applied"}, ask["items"][0]
assert ask["items"][1]["s"] == "No deadline stated, fit 80" and ask["items"][3]["s"] == "Deadline passed Dec 1, fit 80"
assert ask["link"] == {"t": "Open the Acme posting", "u": "https://example.com/Acme"} and "applied" in ask["do"]
assert plan(rows, today, due_days=1)["ask"] is None  # nothing due: nothing waiting on you
lst = plan(rows, today, due_days=1)["listing"]  # but the card still lists them, with Mark applied
assert lst["title"] == "To submit" and [i["t"] for i in lst["items"]] == ["Old Co: Intern", "Acme: Intern", "Globex: Intern", "Umbrella: SWE | Agents"], lst
assert lst["items"][1]["s"] == "Closes Dec 21 (in 5 days), fit 85" and lst["items"][2]["s"] == "No deadline stated, fit 80" and lst["items"][1]["a"] == "applied"
assert p7["listing"] is None  # while waiting, the ask shows them
p2 = plan(rows, date(2026, 12, 20))
assert p2["status"] == "needs_approval" and p2["message"] == "Acme application closes tomorrow (Dec 21), not submitted yet", p2
assert plan(rows, date(2026, 12, 21))["message"] == "Acme application closes today (Dec 21), not submitted yet"
assert plan(rows, date(2026, 12, 22))["status"] == "idle"  # passed
assert plan(rows, date(2026, 12, 19), due_days=1)["status"] == "idle"
assert plan(rows, date(2026, 12, 19), due_days=2)["status"] == "needs_approval"

# the report only changes (and is re-posted) when the list changes
assert plan(rows, date(2026, 12, 17))["key"] == p["key"]
assert plan(rows[:2], today)["key"] != p["key"]

empty = plan([row("Initech", "applied")], today)
assert empty["status"] == "idle" and empty["message"] == "No drafted applications waiting" and empty["count"] == 0
assert when(date(2026, 12, 18), today) == "Dec 18 (in 2 days)"
# Mark applied: only that row's status and notes change; the rest of the file stays byte for byte
import tempfile
csv_text = ('date,company,sector,role,role_type,channel,status,contact_person,fit_rating,notes,cv_file,source,deadline\r\n'
            '2026-12-14,Microsoft,Technology,"Software Engineer Intern, CoreAI",internship,portal,drafted,,90,"Redmond, hybrid; gaps: Rust",cv/a.tex,https://x/1,\r\n'
            '2026-12-16,Acme Bio,Biopharma,Summer Intern - Cybersecurity,internship,portal,drafted,,85,,cv/b.tex,https://x/2,2026-12-21\r\n'
            '2026-12-10,Acme,Tech,Intern,internship,portal,applied,,70,,cv/c.tex,,\r\n')
with tempfile.TemporaryDirectory() as d:
    f = Path(d) / "job_search_tracker.csv"
    f.write_bytes(csv_text.encode("utf-8"))
    ms = {"company": "Microsoft", "role": "Software Engineer Intern, CoreAI"}
    r = mark_applied(row_key(ms), date(2026, 12, 17), f)
    assert r["ok"] and r["note"] == "Marked Microsoft applied in the tracker.", r
    out = f.read_bytes().decode("utf-8")
    assert out == csv_text.replace(',drafted,,90,"Redmond, hybrid; gaps: Rust"', ',applied,,90,"Applied Dec 17 (marked in Agent HQ); Redmond, hybrid; gaps: Rust"'), out
    r = mark_applied(row_key({"company": "Acme Bio", "role": "Summer Intern - Cybersecurity"}), date(2026, 12, 17), f)
    assert r["ok"] and ",applied,,85,Applied Dec 17 (marked in Agent HQ),cv/b.tex," in f.read_text(), f.read_text()
    assert "already applied" in mark_applied(row_key(ms), date(2026, 12, 17), f)["error"]
    assert mark_applied(row_key({"company": "Acme", "role": "Intern"}), path=f)["ok"] is False
    assert "isn't in the tracker" in mark_applied("0123456789abcdef", path=f)["error"]
    assert mark_applied("../../etc", path=f)["ok"] is False
    assert "Can't find" in mark_applied(row_key(ms), path=Path(d) / "missing.csv")["error"]
    # a file that wouldn't come back the same isn't touched
    odd = 'date,company,role,status,notes\n"2026-12-14","Odd","Intern","drafted",""\n'
    f.write_text(odd, encoding="utf-8")
    assert "unusual" in mark_applied(row_key({"company": "Odd", "role": "Intern"}), path=f)["error"]
    assert f.read_text(encoding="utf-8") == odd
print("job deadlines test passed")
