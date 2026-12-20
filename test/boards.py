"""Room boards: Career, Trading (the Kalshi scanner) and My Channel (scripts/boards.py), and the Acme
Media inbox board (inbox_bot.py). Run: python test/boards.py"""
import json, sys, tempfile
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, sys.argv[1] if len(sys.argv) > 1 else str(Path(__file__).resolve().parent.parent / "scripts"))
import boards
import inbox_bot

today = date(2026, 12, 19)

# ---------- Career ----------
rows = [
    {"company": "Acme", "role": "Security Intern", "status": "drafted", "deadline": "2026-12-21", "fit_rating": "70"},
    {"company": "Globex", "role": "SWE Intern", "status": "drafted", "deadline": "", "fit_rating": "90"},
    {"company": "Initech", "role": "ML Intern", "status": "drafted", "deadline": "2026-12-30", "fit_rating": "60"},
    {"company": "Umbrella", "role": "Data Intern", "status": "applied", "deadline": "", "fit_rating": "50"},
    {"company": "Old", "role": "Gone", "status": "drafted", "deadline": "2026-12-01", "fit_rating": "40"},
]
hunter = {"kind": "review", "text": "10 new matches; best: Braze - AppSec Intern", "at": None, "new": 10}
b = boards.career_board([dict(r) for r in rows], today, hunter)
assert b["headline"] == "4 drafted, waiting for you to submit; Acme closes Dec 21 (in 2 days) \u00b7 1 applied", b["headline"]
assert [(t["label"], t["value"], t["tone"]) for t in b["tiles"]] == [
    ("To submit", "4", "warn"), ("Applied", "1", "good"), ("Next deadline", "Dec 21, Acme", "bad"), ("Job Hunter found", "10 new", "plain")]
assert [l["t"] for l in b["lines"]][:3] == [
    "Submit: Old, Gone (closes passed Dec 1)", "Submit: Acme, Security Intern (closes Dec 21 (in 2 days))",
    "Submit: Initech, ML Intern (closes Dec 30 (in 11 days))"], b["lines"]
assert b["lines"][-1] == {"t": "Job Hunter: 10 new matches; best: Braze - AppSec Intern", "tone": "plain"}
assert (b["room"], b["desk"]) == ("Career", "Applications")
empty = boards.career_board([], today, None)
assert empty["headline"] == "Nothing drafted is waiting for you \u00b7 0 applied" and empty["tiles"][3]["value"] == "not yet"

with tempfile.TemporaryDirectory() as d:
    d = Path(d)
    (d / "log").write_text("...\nHQ-REPORT: review | 3 new matches; best: A - B\nmore\n**HQ-REPORT: done | No new matches worth a look (40 new postings checked)**\n")
    (d / "lastrun").write_text("1797608797.13")
    h = boards.hunter_last(d / "log", d / "lastrun")
    assert h["kind"] == "done" and h["new"] is None and h["text"].startswith("No new matches") and h["at"] == 1797608797.13
    assert boards.hunter_last(d / "missing", d / "lastrun") is None

# ---------- Trading: buy-NO record, after Kalshi's taker fee ----------
assert abs(boards.taker_fee(0.5) - 0.0175) < 1e-9
hist = [
    {"date": "2026-12-01", "verdict": "Buy now", "yes_bid": 0.40, "came_true": 0},  # NO at 60c wins: +0.40 - fee
    {"date": "2026-12-01", "verdict": "Buy now", "yes_bid": 0.30, "came_true": 1},  # NO at 70c loses: -0.70 - fee
    {"date": "2026-12-02", "verdict": "Skip", "yes_bid": 0.10, "came_true": 0},
    {"date": "2026-12-02", "verdict": "Buy now", "yes_bid": 0.50, "came_true": None},  # not settled
]
net = (0.40 - boards.taker_fee(0.60)) + (-0.70 - boards.taker_fee(0.70))
morning = {"rows": [
    {"verdict": "Buy now", "city": "Austin", "outcome": "64\u00b0 to 65\u00b0", "yes_bid": 0.34, "forecast_chance": 0.305, "market_chance": 0.345},
    {"verdict": "Buy now", "city": "Miami", "outcome": "71\u00b0 to 72\u00b0", "yes_bid": 0.80, "forecast_chance": 0.58, "market_chance": 0.82},
    {"verdict": "Limit at $0.72", "city": "Denver", "outcome": "50\u00b0 or above", "yes_bid": 0.2, "forecast_chance": 0.1, "market_chance": 0.25},
    {"verdict": "Skip", "city": "Chicago", "outcome": "x", "yes_bid": 0.2},
]}
t = boards.trading_board(hist, morning, today)
assert t["headline"] == f"Buy-NO ranges won 1 of 2 (50%), {boards.cents(net / 2)} a contract after fees", t["headline"]
assert [(x["label"], x["value"], x["tone"]) for x in t["tiles"]] == [
    ("Buy NO today", "2", "plain"), ("Record, buy-NO", "1-1", "plain"), ("Per contract", boards.cents(net / 2), "bad"), ("Days tracked", "2", "plain")]
assert t["lines"][0]["t"] == "Today: NO on Miami 71\u00b0 to 72\u00b0: forecast 58%, priced 82%, NO at 20\u00a2", "the biggest gap first"
assert t["lines"][2]["t"].startswith("Today: Limit at $0.72 for NO on Denver")
assert t["lines"][-1]["t"].startswith("The forecast check's verdicts since November") and "never trades" in t["lines"][-1]["t"]
none_yet = boards.trading_board([], None, today)
assert none_yet["tiles"][0]["value"] == "not read yet" and "between 10 AM and 1 PM" in none_yet["lines"][0]["t"]

# ---------- My Channel ----------
with tempfile.TemporaryDirectory() as d:
    root = Path(d)

    def ep(name, n, title, *, voice=False, pics=False, video=False, vid=None, test=False):
        e = root / "episodes" / name
        (e / "build").mkdir(parents=True)
        (e / "out").mkdir()
        desc = "A short test. Not for upload." if test else "An episode."
        (e / "script.md").write_text(f"---\ntitle: {title}\nepisode: {n}\ndescription: {desc}\n---\n\n## Cold open\n", encoding="utf-8")
        if voice:
            (e / "build" / "voice").mkdir()
            (e / "build" / "voice" / "001.mp3").write_bytes(b"x")
        if pics:
            (e / "build" / "visuals.json").write_text("[]")
        if video:
            (e / "out" / "final.mp4").write_bytes(b"x")
        if vid:
            (e / "state.json").write_text(json.dumps({"video_id": vid}))

    ep("ep00-test", 0, "Pipeline Test", voice=True, pics=True, video=True, test=True)
    ep("ep01-sumer", 1, "Sumer", voice=True, pics=True, video=True, vid="abc")
    ep("ep02-egypt", 2, "Egypt", voice=True)
    (root / "episodes" / "notes").mkdir()  # no script: not an episode
    eps = boards.episodes(root)
    assert [(e["episode"], e["stage"], e["test"]) for e in eps] == [(0, 4, True), (1, 5, False), (2, 2, False)]
    p = boards.plot_board(eps)
    assert p["headline"] == "Ep 2 Egypt: narration made"
    assert p["progress"] == {"label": "Ep 2", "done": 2, "of": 5}
    assert [(x["label"], x["value"]) for x in p["tiles"]] == [("Episodes", "3"), ("Made", "2"), ("Uploaded", "1"), ("Waiting on you", "Ep 0")]
    assert [l["t"] for l in p["lines"]] == ["Ep 2 Egypt: narration made", "Ep 1 Sumer: uploaded privately",
                                            "Ep 0 Pipeline Test: video made, watch it before upload (a test)"]
    assert boards.plot_board([])["headline"].startswith("No episodes yet")

# ---------- sending: only what changed, and every 2 hours regardless ----------
with tempfile.TemporaryDirectory() as d:
    sent = []
    post = lambda key, data: sent.append((key, data)) or True  # noqa: E731
    state = Path(d) / "boards.json"
    two = {"career": {"title": "Career", "headline": "a"}, "plot": {"title": "Plot", "headline": "b"}}
    assert boards.send(two, now=1000, state_path=state, post=post) == ["career", "plot"]
    assert sent[0][1]["updated"] == 1_000_000
    assert boards.send(two, now=1600, state_path=state, post=post) == [], "nothing changed"
    assert boards.send({**two, "plot": {"title": "Plot", "headline": "c"}}, now=1700, state_path=state, post=post) == ["plot"]
    assert boards.send(two, now=1000 + boards.RESEND_SEC + 1, state_path=state, post=post) == ["career", "plot"]
    failing = lambda key, data: False  # noqa: E731
    assert boards.send({"career": {"headline": "z"}}, now=99999, state_path=state, post=failing) == [], "the HQ didn't take it"
    assert boards.send({"career": {"headline": "z"}}, now=99999, state_path=state, post=post) == ["career"], "tried again next time"

# ---------- the Acme Media inbox board (inbox_bot.py) ----------
now = datetime(2026, 12, 19, 14, 0, tzinfo=timezone(timedelta(hours=-5)))
imp = [{"name": "Sponsor", "account": "a@x.com", "subject": "Rate card", "ts": 2}, {"name": "Editor", "account": "a@x.com", "subject": "Cut 2", "ts": 5}]
evs = [{"title": "Team sync", "cal": "Work", "all_day": False, "start": now + timedelta(hours=1), "end": now + timedelta(hours=2)},
       {"title": "Holiday", "cal": "Home", "all_day": True, "start": now, "end": now + timedelta(days=1)},
       {"title": "Done", "cal": "Work", "all_day": False, "start": now - timedelta(hours=2), "end": now - timedelta(hours=1)}]
ib = inbox_bot.inbox_board(imp, 37, evs, now, sorted_n=None)
assert ib["headline"] == "2 important unread email; next: Team sync, today 3:00 PM", ib["headline"]
assert [(x["label"], x["value"], x["tone"]) for x in ib["tiles"]] == [
    ("Unread", "37", "plain"), ("Important", "2", "warn"), ("Next event", "today 3:00 PM", "plain"), ("Sorted today", "off", "plain")]
assert [l["t"] for l in ib["lines"]] == ["Editor: Cut 2", "Sponsor: Rate card", "today 3:00 PM: Team sync (Work)"]
assert (ib["room"], ib["desk"]) == ("Acme Media", "Inbox")
quiet = inbox_bot.inbox_board([], 0, [], now, sorted_n=4)
assert quiet["headline"] == "No important unread email" and quiet["tiles"][1]["tone"] == "good" and quiet["tiles"][3]["value"] == "4"
posted = []
inbox_bot.post_board = lambda key, data: posted.append(key) or True
st = {}
assert inbox_bot.send_board(ib, st, now_s=1000) and posted == ["acme-inbox"]
assert not inbox_bot.send_board(ib, st, now_s=2000), "unchanged"
assert inbox_bot.send_board(ib, st, now_s=1000 + inbox_bot.BOARD_RESEND_S + 1)
print("boards: ok")
