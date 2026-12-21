"""Job Hunter's New matches and Draft application (scripts/job_drafts.py). Run: python test/job_drafts.py

Never starts a real agent: spawn, the roster and the paths are fakes.
"""
import json
import sys
import tempfile
from datetime import date, datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import chief  # noqa: E402
import job_drafts as jd  # noqa: E402
import job_deadlines  # noqa: E402

today = date(2026, 12, 21)


def job(company, title, fit="high", first="2026-12-21", status="new", url=None, deadline=""):
    return {"title": title, "company": company, "url": url if url is not None else f"https://jobs.example.com/{company.replace(' ', '-')}",
            "first_seen": first, "fit": fit, "status": status, "deadline": deadline, "source": "linkedin"}


seen = {
    "a": job("Acme", "Security Intern", "medium", "2026-12-21"),
    "b": job("Globex", "ML Intern", "high", "2026-12-18", deadline="2027-01-15"),
    "c": job("Initech", "SWE Intern", "high", "2026-12-21"),
    "d": job("Old Co", "Intern", "high", "2026-12-10"),            # too old for the card
    "e": job("Low Co", "Intern", "low"),                           # low fit
    "f": job("Skip Co", "Intern", status="skipped"),               # skipped
    "g": job("Bad Link", "Intern", url="javascript:alert(1)"),     # no https posting
    "h": job("Hooli", "Data Intern", "high"),                      # already in the tracker
    "i": job("Started Co", "Intern", "high"),                      # a draft already started
    "j": "not a posting",
}
rows = [{"company": "HOOLI", "role": "Data  Intern", "status": "drafted"}]
started = {jd.match_key("i"): 1.0}

items = jd.matches(seen, rows, today, started)
assert [it["t"] for it in items] == ["Initech: SWE Intern", "Globex: ML Intern", "Acme: Security Intern"], items
assert items[0] == {"t": "Initech: SWE Intern", "s": "High fit, found Dec 21", "u": "https://jobs.example.com/Initech",
                    "a": "draft", "k": jd.match_key("c")}, items[0]
assert items[1]["s"] == "High fit, found Dec 18, closes Jan 15", items[1]
assert all(jd.KEY.fullmatch(it["k"]) for it in items)
assert jd.matches({}, [], today) == [] and jd.matches(seen, rows, date(2027, 2, 1)) == []
assert "Started Co: Intern" in [it["t"] for it in jd.matches(seen, rows, today)], "only the started mark keeps it off"

# the files: a missing or broken file is no matches, never an error
with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp)
    assert jd.load_seen(tmp / "nope.json") == {}
    (tmp / "s.json").write_text("{broken", encoding="utf-8")
    assert jd.load_seen(tmp / "s.json") == {}
    (tmp / "s.json").write_text(json.dumps({"seen": seen}), encoding="utf-8")
    assert jd.load_seen(tmp / "s.json")["a"]["company"] == "Acme"
    (tmp / "st.json").write_text(json.dumps({"0123456789abcdef": 2_000_000_000, "1111111111111111": 1.0, "../x": 2e9}))
    assert jd.load_started(tmp / "st.json", now=2_000_000_000) == {"0123456789abcdef": 2_000_000_000}, "old marks and bad keys drop"

    # ---------- start(): what the card's Draft application button runs on the PC ----------
    folder = tmp / "ai-job-search"
    folder.mkdir()
    roster = {"deny": ["Bash(git push:*)", "Read(**/.env)"],
              "projects": {"career": {"desk": "Career agent", "room": "Career", "folder": str(folder), "timeout_minutes": 30}}}
    spawned = []
    kw = dict(now=datetime(2026, 12, 21, 16, 30), spawn=lambda path, key: spawned.append((path, key)), seen=seen, r=roster,
              started_path=tmp / "started.json", drafts=tmp / "drafts")
    real_busy = chief.busy
    chief.busy = lambda desk, minutes: False
    try:
        assert jd.start("not-a-key", **kw)["ok"] is False
        assert "isn't in Job Hunter's list" in jd.start("ffffffffffffffff", **kw)["error"]
        assert "no posting link" in jd.start(jd.match_key("g"), **kw)["error"]
        assert "no Career agent" in jd.start(jd.match_key("c"), **{**kw, "r": {"projects": {}}})["error"]
        gone = {"projects": {"career": {**roster["projects"]["career"], "folder": str(tmp / "missing")}}}
        assert "isn't on this PC" in jd.start(jd.match_key("c"), **{**kw, "r": gone})["error"]
        chief.busy = lambda desk, minutes: (desk, minutes) == ("Career agent", 45)
        assert "still on another task" in jd.start(jd.match_key("c"), **kw)["error"]
        chief.busy = lambda desk, minutes: False

        def fail(path, key):
            raise OSError("no python")
        assert "Couldn't start" in jd.start(jd.match_key("c"), **{**kw, "spawn": fail})["error"]
        assert not (tmp / "started.json").exists(), "a draft that didn't start stays on the list"
        assert spawned == []

        answer = jd.start(jd.match_key("c"), **kw)
        assert answer["ok"] is True and "drafting Initech: SWE Intern" in answer["note"], answer
        assert len(spawned) == 1 and spawned[0][1] == "career"
        bot = json.loads(Path(spawned[0][0]).read_text(encoding="utf-8"))
        assert spawned[0][0].name == f"draft-{jd.match_key('c')}-2026-12-21-163000.json"
        assert bot["name"] == "Career agent" and bot["folder"] == str(folder) and bot["timeout_minutes"] == 45
        assert bot["prompt"].startswith("/apply https://jobs.example.com/Initech\n"), bot["prompt"][:80]
        assert bot["deny"] == roster["deny"], "the roster's deny rules come along"
        assert "Never apply anywhere" in bot["prompt"] and "HQ-REPORT: review" in bot["prompt"]
        # drafting only: nothing that sends, submits, pushes or edits the scraper's file
        allow = " ".join(bot["allow"])
        for word in ("git", "curl", "gmail", "send", "submit", "seen_jobs", "Bash(python:*)", "Bash(rm -rf"):
            assert word not in allow, word
        assert jd.match_key("c") in jd.load_started(tmp / "started.json")
        # once started, it's off the card's list
        assert [it["t"] for it in jd.matches(seen, rows, today, jd.load_started(tmp / "started.json"))] == \
            ["Started Co: Intern", "Globex: ML Intern", "Acme: Security Intern"]
    finally:
        chief.busy = real_busy

# ---------- the Applications bot keeps the list on Job Hunter's card ----------
sent = []
real_post, real_load_seen, real_started = job_deadlines.post_side, jd.load_seen, jd.load_started
job_deadlines.post_side = lambda name, side: sent.append((name, side)) or True
jd.load_seen = lambda path=None: seen
jd.load_started = lambda path=jd.STARTED, now=None: {}
try:
    k1 = job_deadlines.send_matches(rows, today)
    assert sent[-1][0] == "Job Hunter" and sent[-1][1]["title"] == "New matches" and len(sent[-1][1]["items"]) == 4, sent
    assert "more" not in sent[-1][1]
    assert job_deadlines.send_matches(rows, today, k1) == k1 and len(sent) == 1, "unchanged: not sent again"
    assert job_deadlines.send_matches(rows, date(2026, 12, 22), k1) != k1 and len(sent) == 2, "a new day: sent again"
    many = {f"x{n}": job(f"Co{n:02d}", "Intern") for n in range(30)}
    jd.load_seen = lambda path=None: many
    job_deadlines.send_matches([], today)
    assert len(sent[-1][1]["items"]) == 25 and sent[-1][1]["more"] == 5
    jd.load_seen = lambda path=None: {}
    job_deadlines.send_matches([], today)
    assert sent[-1] == ("Job Hunter", None), "no matches clears the list"
    job_deadlines.post_side = lambda name, side: False  # the HQ didn't answer: try again next hour
    assert job_deadlines.send_matches(rows, today, "old") == "old"
    jd.load_seen = lambda path=None: (_ for _ in ()).throw(RuntimeError("boom"))
    assert job_deadlines.send_matches(rows, today, "old") == "old", "a problem with the matches never stops the desk"
finally:
    job_deadlines.post_side, jd.load_seen, jd.load_started = real_post, real_load_seen, real_started

print("job drafts test passed")
