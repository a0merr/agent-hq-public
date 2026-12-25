"""Application deadlines desk. Run: python test/job_deadlines.py"""
import sys
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
from job_deadlines import plan, when, mark_applied, row_key, letter_text, read_letter, letter_file  # noqa: E402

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
            '2026-12-16,Insmed,Biopharma,Summer Intern - Cybersecurity,internship,portal,drafted,,85,,cv/b.tex,https://x/2,2026-12-21\r\n'
            '2026-12-10,Acme,Tech,Intern,internship,portal,applied,,70,,cv/c.tex,,\r\n')
with tempfile.TemporaryDirectory() as d:
    f = Path(d) / "job_search_tracker.csv"
    f.write_bytes(csv_text.encode("utf-8"))
    ms = {"company": "Microsoft", "role": "Software Engineer Intern, CoreAI"}
    r = mark_applied(row_key(ms), date(2026, 12, 17), f)
    assert r["ok"] and r["note"] == "Marked Microsoft applied in the tracker.", r
    out = f.read_bytes().decode("utf-8")
    assert out == csv_text.replace(',drafted,,90,"Redmond, hybrid; gaps: Rust"', ',applied,,90,"Applied Dec 17 (marked in Agent HQ); Redmond, hybrid; gaps: Rust"'), out
    r = mark_applied(row_key({"company": "Insmed", "role": "Summer Intern - Cybersecurity"}), date(2026, 12, 17), f)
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

# Read it: a drafted application's cover letter as text, for the HQ and Discord
SAMPLE = r"""%%%%%%%%%%
% Cover Letter - Acme
%%%%%%%%%%
\documentclass[]{cover}
\usepackage{fancyhdr}
\rfoot{Page \thepage \hspace{0pt}}
\begin{document}

\namesection{}{\Huge{Pat Example}}{  \href{mailto:pat@example.com}{pat@example.com} | 555-0100 |  \urlstyle{same}\href{https://example.com/in/pat}{LinkedIn}
}

\currentdate{\today}
\lettercontent{Dear Acme Team,}

\lettercontent{I'm applying for the internship. R\&D is 50\% of it -- and I like that. % a note to self
See \href{https://example.com/x}{my project}.}

{\raggedright\fontspec[Path = OpenFonts/fonts/raleway/]{Raleway-Medium}\fontsize{11pt}{13pt}\selectfont
\begin{itemize}
    \item \textbf{Agents:} a research agent that runs 20 experiments a night.
    \item \textbf{Data:} Python and \texttt{SQL} every day.
\end{itemize}\par}
\vspace{6pt}
\lettercontent{I would welcome the chance to talk.}


\begin{flushright}
\closing{Kind regards,}

\signature{Pat Example}
\end{flushright}
\end{document}
"""
LETTER = "\n\n".join([
    "Dear Acme Team,",
    "I'm applying for the internship. R&D is 50% of it \u2013 and I like that. See my project.",
    "- **Agents:** a research agent that runs 20 experiments a night.\n- **Data:** Python and SQL every day.",
    "I would welcome the chance to talk.",
    "Kind regards,",
    "Pat Example"])
assert letter_text(SAMPLE) == LETTER, letter_text(SAMPLE)
assert letter_text("no letter here") == "" and letter_text("") == ""
import tempfile  # noqa: E402
with tempfile.TemporaryDirectory() as tmp:
    jobs = Path(tmp) / "jobs"
    (jobs / "cover_letters").mkdir(parents=True)
    (jobs / "cover_letters" / "cover_acme.tex").write_text(SAMPLE, encoding="utf-8")
    (jobs / "notes.txt").write_text(SAMPLE, encoding="utf-8")
    outside = Path(tmp) / "outside.tex"  # a .tex file, but not in the job search folder
    outside.write_text(SAMPLE, encoding="utf-8")
    f = jobs / "job_search_tracker.csv"
    tracker = ("date,company,role,status,cover_letter_file\n"
               "2026-12-14,Acme,Intern,drafted,cover_letters/cover_acme.tex\n"
               "2026-12-14,Climb,Intern,drafted,../outside.tex\n"
               f'2026-12-14,Abs,Intern,drafted,"{outside}"\n'
               "2026-12-14,Text,Intern,drafted,notes.txt\n"
               "2026-12-14,Gone,Intern,drafted,cover_letters/missing.tex\n"
               "2026-12-14,Bare,Intern,drafted,\n")
    f.write_text(tracker, encoding="utf-8")
    key = lambda company: row_key({"company": company, "role": "Intern"})  # noqa: E731
    got = read_letter(key("Acme"), path=f)
    assert got == {"ok": True, "title": "Acme: Intern", "text": LETTER, "note": "Read cover_letters/cover_acme.tex"}, got
    # only a .tex file inside the tracker's folder is ever read, whatever the tracker says
    for company in ("Climb", "Abs", "Text"):
        got = read_letter(key(company), path=f)
        assert not got["ok"] and "wasn't read" in got["error"] and "Dear" not in str(got), (company, got)
    assert "Can't find cover_letters/missing.tex" in read_letter(key("Gone"), path=f)["error"]
    assert read_letter(key("Bare"), path=f)["error"] == "The tracker names no cover letter for Bare."
    assert read_letter("0123456789abcdef", path=f)["error"] == "That application isn't in the tracker any more."
    assert read_letter("../../etc/passwd", path=f)["error"] == "Unknown application."
    assert "Can't find the job tracker" in read_letter(key("Acme"), path=jobs / "nope.csv")["error"]
    assert f.read_text(encoding="utf-8") == tracker, "it only reads"
    # the same rule for anything else that needs the letter's file (Ask for a change): its path inside the folder
    where = letter_file(key("Acme"), path=f)
    assert where["ok"] and where["rel"] == "cover_letters/cover_acme.tex" and where["file"] == (jobs / "cover_letters" / "cover_acme.tex").resolve()
    assert where["base"] == jobs.resolve() and where["row"]["company"] == "Acme"
    assert not letter_file(key("Climb"), path=f)["ok"] and not letter_file(key("Abs"), path=f)["ok"]
print("job deadlines test passed")
