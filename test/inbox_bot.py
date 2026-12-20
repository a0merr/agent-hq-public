"""Inbox and Calendar desks, against fake Google answers. Run: python test/inbox_bot.py"""
import json
import os
import sys
import tempfile
import time
import urllib.parse
from datetime import datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import inbox_bot as ib  # noqa: E402

tmp = Path(tempfile.mkdtemp())
os.environ["GOOGLE_DIR"] = str(tmp / "google")
for k in ("INBOX_VIPS", "INBOX_KEYWORDS", "INBOX_CALENDARS", "CALENDAR_ALERT_MIN", "DIGEST_HOUR"):
    os.environ.pop(k, None)
ib.STATE = tmp / "state.json"

# ---- which emails count
msg = lambda addr, subject, labels, name="Someone": {"id": subject, "account": "me@x.com", "name": name,  # noqa: E731
                                                     "addr": addr, "subject": subject, "ts": 1, "labels": labels}
assert ib.why_important(msg("a@dubclub.com", "hi", ["CATEGORY_PROMOTIONS"]), ["dubclub.com"], []) == "sender on your list"
assert ib.why_important(msg("a@mail.dubclub.com", "hi", []), ["@dubclub.com"], []) == "sender on your list"
assert ib.why_important(msg("a@notdubclub.com", "hi", []), ["dubclub.com"], []) == ""
assert ib.why_important(msg("boss@x.com", "hi", []), ["boss@x.com"], []) == "sender on your list"
assert ib.why_important(msg("a@b.com", "Sponsorship for SideChannel", ["CATEGORY_UPDATES"]), [], list(ib.KEYWORDS)) == 'subject says "sponsorship"'
assert ib.why_important(msg("a@b.com", "Sponsorship sale!", ["CATEGORY_PROMOTIONS"]), [], list(ib.KEYWORDS)) == ""
assert ib.why_important(msg("a@b.com", "Contractor news", []), [], ["contract"]) == ""  # whole words only
assert ib.why_important(msg("a@b.com", "Lunch?", ["IMPORTANT", "CATEGORY_PERSONAL"]), [], []) == "Gmail marked it important"
assert ib.why_important(msg("a@b.com", "Lunch?", ["IMPORTANT"]), [], []) == "Gmail marked it important"
assert ib.why_important(msg("a@b.com", "Receipt", ["IMPORTANT", "CATEGORY_UPDATES"]), [], []) == ""

# ---- the Inbox desk
a = {**msg("a@b.com", "Contract for review", []), "id": "m1", "ts": 100, "name": "Ann"}
b = {**msg("c@d.com", "Interview Thursday", []), "id": "m2", "ts": 200, "name": "Ben"}
p = ib.plan_inbox([a], 12, {})
assert p["status"] == "needs_approval" and p["message"] == "Important email from Ann: Contract for review", p
assert "12 unread in the inbox" in p["detail"]
st = p["state"]
p2 = ib.plan_inbox([a], 12, st)  # nothing new: the same words, so Mark seen keeps it quiet
assert p2["status"] == "needs_approval" and p2["message"] == p["message"]
p3 = ib.plan_inbox([a, b], 13, p2["state"])  # only Ben's is new
assert p3["message"] == "Important email from Ben: Interview Thursday", p3["message"]
p4 = ib.plan_inbox([], 10, p3["state"])  # all read: clears by itself
assert p4["status"] == "idle" and p4["message"] == "No important unread email" and p4["state"]["inbox_msg"] == ""
assert p4["ask"] is None and p3["ask"]["items"][0]["t"] == "Ben: Interview Thursday"  # newest first
c = {**b, "id": "m3", "ts": 300, "name": "Cal", "subject": "Payout sent"}
p5 = ib.plan_inbox([b, c], 10, p4["state"])
assert p5["message"] == "Important email from Cal: Payout sent", p5["message"]  # Ben's was already reported
p6 = ib.plan_inbox([{**a, "id": "n1"}, {**b, "id": "n2"}], 5, {}, many=True)
assert p6["message"] == "Important email from Ben (me@x.com): Interview Thursday (+1 more)", p6["message"]

# a missing date (0) or one near 1970 reads as now: Windows can't convert those
_now = datetime(2026, 12, 17, 9, 0).astimezone()
assert ib.received(0, _now) == _now and ib.received(100, _now) == _now
assert ib.received(1797450000, _now) == datetime.fromtimestamp(1797450000).astimezone()

# ---- the Calendar desk (times built in this machine's zone, like the bot does)
now = datetime(2026, 12, 17, 14, 40).astimezone()
ev = lambda title, start, minutes=60, all_day=False, cal="Production": {"id": title, "title": title, "cal": cal,  # noqa: E731
                                                                         "start": start, "end": start + timedelta(minutes=minutes), "all_day": all_day}
shoot = ev("Filming at JACK", now + timedelta(minutes=20))
assert ib.plan_calendar([shoot], now)["message"] == "Filming at JACK starts at 3:00 PM (Production)"
assert ib.plan_calendar([shoot], now)["status"] == "needs_approval"
assert ib.plan_calendar([shoot], now, alert_min=0)["status"] == "idle"
assert ib.plan_calendar([shoot], now, alert_min=15)["message"] == "Next: Filming at JACK, today 3:00 PM (Production)"
assert ib.plan_calendar([ev("Edit", now - timedelta(minutes=10), 80)], now)["message"] == "Now: Edit until 3:50 PM (Production)"
trip = ev("Fly to Cleveland", now + timedelta(days=1, hours=-5), cal="Travel")
assert ib.plan_calendar([trip], now)["message"] == "Next: Fly to Cleveland, tomorrow 9:40 AM (Travel)"
midnight = datetime(2026, 12, 17).astimezone()
holiday = ev("Off", midnight, 24 * 60, all_day=True, cal="Personal")
cp = ib.plan_calendar([holiday], now)
assert cp["message"] == "Nothing on the calendar this week" and "All day: Off (Personal)" in cp["detail"], cp
assert ib.clock(datetime(2026, 1, 1, 0, 5)) == "12:05 AM" and ib.clock(datetime(2026, 1, 1, 12, 0)) == "12:00 PM"

# ---- parsing what Google sends
raw = {"id": "x1", "internalDate": "1797450000000", "labelIds": ["UNREAD", "IMPORTANT"],
       "payload": {"headers": [{"name": "From", "value": '"DubClub Payouts" <Pay@DubClub.com>'}, {"name": "Subject", "value": "  Your\n payout  "}]}}
m = ib.parse_message(raw, "me@x.com")
assert m["name"] == "DubClub Payouts" and m["addr"] == "pay@dubclub.com" and m["subject"] == "Your payout" and m["ts"] == 1797450000
e = ib.parse_event({"id": "e1", "summary": "Shoot", "start": {"dateTime": "2026-12-17T20:00:00Z"}, "end": {"dateTime": "2026-12-17T21:00:00Z"}}, "Production")
assert e["start"] == datetime.fromisoformat("2026-12-17T20:00:00+00:00") and not e["all_day"]
assert ib.parse_event({"status": "cancelled", "start": {"date": "2026-12-17"}}, "X") is None
assert ib.parse_event({"start": {"dateTime": "2026-12-17T20:00:00Z"}, "attendees": [{"self": True, "responseStatus": "declined"}]}, "X") is None
d = ib.parse_event({"id": "d", "summary": "Trip", "start": {"date": "2026-12-18"}, "end": {"date": "2026-12-20"}}, "Travel")
assert d["all_day"] and d["start"].hour == 0 and (d["end"] - d["start"]).days == 2
cals = [{"id": "a@x.com", "summary": "a@x.com", "selected": True}, {"id": "p", "summary": "Production", "selected": True},
        {"id": "g", "summary": "Gambling"}, {"id": "en.usa#holiday@group.v.calendar.google.com", "summary": "Holidays", "selected": True}]
assert [c["id"] for c in ib.choose_calendars(cals, [])] == ["a@x.com", "p"]
assert [c["id"] for c in ib.choose_calendars(cals, ["gambling", "production"])] == ["p", "g"]

# ---- sign-in address: read-only scopes, PKCE, no secret in it
v, ch = ib.pkce()
assert 43 <= len(v) <= 128
url = ib.sign_in_url("cid", "http://127.0.0.1:5000/", ch, "st")
q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
assert q["scope"][0].split() == list(ib.SCOPES) and all(s.endswith(".readonly") for s in ib.SCOPES)
assert q["code_challenge_method"] == ["S256"] and q["access_type"] == ["offline"] and "client_secret" not in q

# ---- a full check against a fake Google
fake = {"calls": [], "token_error": None, "fail": None}


def fake_request(url, *, data=None, headers=None, timeout=20):
    fake["calls"].append(url)
    if fake["fail"]:
        raise fake["fail"]
    if url == ib.TOKEN_URL:
        if fake["token_error"]:
            raise ib._explain(400, {"error": fake["token_error"]})
        assert data["grant_type"] == "refresh_token" and data["refresh_token"] == "rt"
        return {"access_token": "at", "expires_in": 3600}
    assert headers["Authorization"] == "Bearer at"
    path = urllib.parse.urlparse(url).path
    if path.endswith("/messages"):
        return {"messages": [{"id": "m1"}, {"id": "m2"}]}
    if path.endswith("/messages/m1"):
        return {"id": "m1", "internalDate": str(int((now - timedelta(hours=1)).timestamp() * 1000)), "labelIds": ["UNREAD", "IMPORTANT", "CATEGORY_PERSONAL"],
                "payload": {"headers": [{"name": "From", "value": "Ann <ann@acmemedia.example>"}, {"name": "Subject", "value": "Contract | review"}]}}
    if path.endswith("/messages/m2"):
        return {"id": "m2", "internalDate": "0", "labelIds": ["UNREAD", "CATEGORY_UPDATES"],
                "payload": {"headers": [{"name": "From", "value": "news@shop.com"}, {"name": "Subject", "value": "Weekly news"}]}}
    if path.endswith("/labels/INBOX"):
        return {"messagesUnread": 41}
    if path.endswith("/calendarList"):
        return {"items": [{"id": "prod", "summary": "Production", "selected": True}]}
    if path.endswith("/calendars/prod/events"):
        return {"items": [{"id": "e1", "summary": "Filming at JACK", "location": "JACK Cleveland Casino",
                           "htmlLink": "https://www.google.com/calendar/event?eid=abc", "start": {"dateTime": (now + timedelta(minutes=20)).isoformat()},
                           "end": {"dateTime": (now + timedelta(minutes=140)).isoformat()}},
                          {"id": "e2", "summary": "Fly out", "start": {"date": (now + timedelta(days=2)).date().isoformat()},
                           "end": {"date": (now + timedelta(days=3)).date().isoformat()}}]}
    raise AssertionError(f"unexpected call {url}")


sent, reports = [], []
ib._request = fake_request
ib.checkin = lambda name, status, **kw: sent.append((name, status, kw)) or True
ib.post_report = lambda name, title, body, **kw: reports.append((name, title, body)) or True

# no client file / no account yet: both desks say what to do
assert ib.run_once(now, quiet=True) is False
assert {s[0] for s in sent} == {"Inbox", "Calendar"} and all(s[1] == "idle" for s in sent)  # waits quietly, no alert
assert sent[0][2]["message"].startswith("Not set up yet: No Google account") and "--add-account" in sent[0][2]["message"]
(tmp / "google").mkdir()
(tmp / "google" / "tokens").mkdir()
(tmp / "google" / "tokens" / "x.json").write_text("{}")
sent.clear()
ib.run_once(now, quiet=True)  # an account but no client file: also still setting up
assert all(s[1] == "idle" for s in sent) and "No Google client file" in sent[0][2]["message"], sent
(tmp / "google" / "tokens" / "x.json").unlink()

(tmp / "google" / "client_secret.json").write_text(json.dumps({"installed": {"client_id": "cid", "client_secret": "cs"}}))
(tmp / "google" / "tokens" / "media@acmemedia.example.json").write_text(json.dumps({"email": "media@acmemedia.example", "refresh_token": "rt"}))
sent.clear()
ib._cache.clear()
assert ib.run_once(now, quiet=True) is True
inbox = [s for s in sent if s[0] == "Inbox"][-1]
cal = [s for s in sent if s[0] == "Calendar"][-1]
assert inbox[1] == "needs_approval" and inbox[2]["hold"] is True and inbox[2]["group"] == "Acme Media"
assert inbox[2]["message"] == "Important email from Ann: Contract | review", inbox
assert "41 unread in the inbox" in inbox[2]["detail"]
# next_run only from the loop (every 10 minutes): a one-off check doesn't promise another
assert inbox[2]["next_run"] is None and cal[2]["next_run"] is None
ib.LOOP_EVERY = 600
assert abs(ib._next_run() - (time.time() + 600)) < 5
ib.LOOP_EVERY = 0
assert cal[1] == "needs_approval" and cal[2]["hold"] is False and cal[2]["message"] == "Filming at JACK starts at 3:00 PM (Production)"
ask = inbox[2]["ask"]  # what's waiting, for the card and the Inbox
assert ask["items"][0]["t"] == "Ann: Contract | review" and ask["items"][0]["s"] == 'Received today 1:40 PM. Subject says "contract"', ask
assert ask["items"][0]["u"] == "https://mail.google.com/mail/?authuser=media%40acmemedia.example#all/m1"
assert ask["link"] == {"t": "Open Gmail", "u": "https://mail.google.com/mail/?authuser=media%40acmemedia.example#inbox"}
cask = cal[2]["ask"]
assert cask["do"] == "Where: JACK Cleveland Casino." and cask["link"]["u"] == "https://www.google.com/calendar/event?eid=abc", cask
assert cask["items"][0]["s"] == "3:00 PM to 5:00 PM, Production. JACK Cleveland Casino"
assert "Reads 1 calendar: Production." in cal[2]["detail"] and "--calendars" in cal[2]["detail"], cal[2]["detail"]
# --calendars: every calendar it can see, whether it reads it, and counts (no event titles)
import contextlib, io
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    assert ib.calendar_report(now) == 0
out = buf.getvalue()
assert "media@acmemedia.example" in out and "Production" in out and "2 events this week" in out and "reads it" in out, out
assert "Filming at JACK" not in out, "no event titles"
assert len(reports) == 1 and reports[0][1] == "Daily digest, Thu Dec 17"  # 2:40 PM is past DIGEST_HOUR
body = reports[0][2]
assert "| Ann | Contract / review |" in body and "subject says \"contract\"" in body and "Weekly news" not in body
assert "- 3:00 PM to 5:00 PM: Filming at JACK (Production)" in body
assert "Sat Dec 19, all day: Fly out (Production)" in body, body

# the next check: same answers, so no second digest, cached messages aren't fetched again, terminal stays quiet
before = len(fake["calls"])
sent.clear()
ib.run_once(now + timedelta(minutes=10), quiet=True)
assert len(reports) == 1
assert not any("/messages/m" in u for u in fake["calls"][before:])
assert [s for s in sent if s[0] == "Inbox"][-1][2]["log"] is False

# Google offline: the desks stay as they are twice, then say so
sent.clear()
fake["fail"] = ib.GoogleError(0, "Can't reach Google (timed out). Trying again next time.", transient=True)
ib.run_once(now, quiet=True)
ib.run_once(now, quiet=True)
assert sent == []
ib.run_once(now, quiet=True)
assert {s[1] for s in sent} == {"error"} and "Can't reach Google" in sent[0][2]["message"]
fake["fail"] = None
sent.clear()
ib.run_once(now, quiet=True)
assert {s[1] for s in sent} == {"needs_approval"}

# a revoked sign-in is an error right away, with the fix in it
sent.clear()
fake["token_error"] = "invalid_grant"
ib.run_once(now, quiet=True)  # each check signs in afresh, so a revoked sign-in shows at once
assert all(s[1] == "error" for s in sent) and "Sign in again" in sent[0][2]["message"], sent
fake["token_error"] = None

# a damaged sign-in file says how to fix it
bad = tmp / "google" / "tokens" / "zz-broken.json"
bad.write_text("not json")
sent.clear()
ib.run_once(now, quiet=True)
assert all(s[1] == "error" for s in sent) and "zz-broken.json is damaged" in sent[0][2]["message"], sent
bad.unlink()

# a turned-off API says how to turn it on
err = ib._explain(403, {"error": {"code": 403, "message": "Gmail API has not been used in project 123 before or it is disabled.",
                                  "errors": [{"reason": "accessNotConfigured"}]}})
assert "Turn on the Gmail API" in str(err) and not err.signin
assert ib._explain(403, {"error": {"message": "Request had insufficient authentication scopes."}}).signin
assert ib._explain(503, {}).transient

# an expired access token is renewed once, then the call is repeated
acct = ib.Account(tmp / "google" / "tokens" / "media@acmemedia.example.json", {"client_id": "cid", "client_secret": "cs"})
tries = []


def expired_once(url, *, data=None, headers=None, timeout=20):
    if url == ib.TOKEN_URL:
        return {"access_token": "at", "expires_in": 3600}
    tries.append(url)
    if len(tries) == 1:
        raise ib.GoogleError(401, "expired")
    return {"ok": True}


ib._request = expired_once
assert acct.get(ib.GMAIL + "/labels/INBOX") == {"ok": True} and len(tries) == 2

# ---- signing in: the browser comes back to a page on this PC with a code, which becomes a saved sign-in
import threading  # noqa: E402
import urllib.request  # noqa: E402


def browser(url):
    q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
    back = q["redirect_uri"][0] + "?" + urllib.parse.urlencode({"code": "c0de", "state": q["state"][0], "scope": " ".join(ib.SCOPES)})
    threading.Thread(target=lambda: urllib.request.urlopen(back, timeout=5).read(), daemon=True).start()


def sign_in_answers(url, *, data=None, headers=None, timeout=20):
    if url == ib.TOKEN_URL:
        assert data["grant_type"] == "authorization_code" and data["code"] == "c0de" and data["code_verifier"]
        return {"access_token": "at", "refresh_token": "new-rt", "scope": " ".join(ib.SCOPES)}
    assert url == ib.GMAIL + "/profile"
    return {"emailAddress": "owner@acmeholdings.example"}


ib._request = sign_in_answers
os.environ["NO_PROXY"] = "127.0.0.1,localhost"
assert ib.add_account(open_browser=browser, wait_sec=20) == 0
saved = json.loads((tmp / "google" / "tokens" / "owner@acmeholdings.example.json").read_text())
assert saved["refresh_token"] == "new-rt" and saved["email"] == "owner@acmeholdings.example"


def wrong_state(url):
    q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
    back = q["redirect_uri"][0] + "?code=x&state=someone-else"
    threading.Thread(target=lambda: urllib.request.urlopen(back, timeout=5).read(), daemon=True).start()


assert ib.add_account(open_browser=wrong_state, wait_sec=20) == 1  # an answer from another sign-in is refused

# ---- sorting: labels by where mail was sent, only when turned on, only adding labels
rules = [{"to": "partnership@acmemedia.example", "label": "Acme Media/Partnerships"},
         {"to": "@acmemedia.example", "label": "Acme Media"}, {"to": "sidechannel.example", "label": "SideChannel"}]
assert ib.label_for(["partnership@acmemedia.example"], rules) == "Acme Media/Partnerships"
assert ib.label_for(["media@acmemedia.example", "x@y.com"], rules) == "Acme Media"
assert ib.label_for(["hello@sidechannel.example"], rules) == "SideChannel"
assert ib.label_for(["me@notsidechannel.example", "a@sidechannel.example.evil.io"], rules) == ""
assert ib.recipients({"to": '"Partners" <Partnership@AcmeMedia.example>, bob@x.com', "cc": "c@d.com"}) == \
    ["partnership@acmemedia.example", "bob@x.com", "c@d.com"]

gm = {"labels": [{"id": "INBOX", "name": "INBOX"}], "modified": [], "created": []}
mail = {"s1": ("Partners <partnership@acmemedia.example>", []), "s2": ("hello@sidechannel.example", ["Label_9"]),
        "s3": ("me@acmeholdings.example", [])}


def gmail(url, *, data=None, headers=None, timeout=20, json_body=None):
    if url == ib.TOKEN_URL:
        return {"access_token": "at", "expires_in": 3600}
    path = urllib.parse.urlparse(url).path
    q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
    if path.endswith("/messages") and json_body is None:
        return {"messages": [{"id": i} for i in mail]}
    if "/messages/" in path and path.endswith("/modify"):
        gm["modified"].append((path.split("/")[-2], json_body["addLabelIds"]))
        return {}
    if "/messages/" in path:
        mid = path.rsplit("/", 1)[1]
        assert "To" in q["metadataHeaders"]
        to, labels = mail[mid]
        return {"id": mid, "internalDate": "0", "labelIds": ["INBOX", *labels],
                "payload": {"headers": [{"name": "From", "value": "x@y.com"}, {"name": "Subject", "value": f"Mail {mid}"},
                                        {"name": "To", "value": to}]}}
    if path.endswith("/labels") and json_body is None:
        return {"labels": gm["labels"]}
    if path.endswith("/labels"):
        new = {"id": f"Label_{len(gm['labels'])}", "name": json_body["name"]}
        gm["labels"].append(new)
        gm["created"].append(json_body["name"])
        return new
    raise AssertionError(url)


ib._request = gmail
acct = ib.Account(tmp / "google" / "tokens" / "media@acmemedia.example.json", {"client_id": "cid", "client_secret": "cs"})
st = {}
preview = ib.sort_pass(acct, rules, st, dry_run=True)
assert [(m["id"], l) for m, l in preview] == [("s1", "Acme Media/Partnerships"), ("s2", "SideChannel")]
assert gm["modified"] == [] and gm["created"] == [] and st == {}  # a dry run changes nothing
gm["labels"].append({"id": "Label_9", "name": "sidechannel"})  # already there (any case), and s2 already has it
done = ib.sort_pass(acct, rules, st, dry_run=False)
assert gm["created"] == ["Acme Media", "Acme Media/Partnerships"], gm["created"]  # parent first
assert gm["modified"] == [("s1", ["Label_3"])], gm["modified"]  # s2 already labelled, s3 matches nothing
assert len(st["sorted"]) == 3
assert ib.sort_pass(acct, rules, st, dry_run=False) == [] and len(gm["modified"]) == 1  # done ones aren't fetched again

# in the loop: only when sort.json says dry_run false, and only for an account that allowed labels
ib.sort_file().write_text(json.dumps({"dry_run": True, "rules": rules}))
assert ib.sort_in_loop([acct], {}, "2026-12-17") == ""
ib.sort_file().write_text(json.dumps({"dry_run": False, "rules": rules + [{"to": "", "label": "x"}]}))
assert ib.load_rules()["rules"] == rules and ib.load_rules()["dry_run"] is False
assert "--allow-sorting" in ib.sort_in_loop([acct], {}, "2026-12-17")  # this account only allowed reading
acct.scopes.add(ib.SORT_SCOPE)
mail["s4"] = ("partnership@acmemedia.example", [])
st2 = {"sorted": list(st["sorted"])}
assert ib.sort_in_loop([acct], st2, "2026-12-17") == "Sorted 1 email today" and gm["modified"][-1][0] == "s4"
ib.sort_file().write_bytes(b"\xef\xbb\xbf" + json.dumps({"dry_run": False, "rules": rules}).encode())  # saved with a BOM
assert ib.load_rules()["rules"] == rules
ib.sort_file().write_text("{not json")
assert "isn't valid JSON" in ib.sort_in_loop([acct], {}, "2026-12-17")
ib.sort_file().unlink()

# sign-in asks for labels only when you say so
url = ib.sign_in_url("cid", "http://127.0.0.1:1/", "ch", "st", ib.SCOPES + (ib.SORT_SCOPE,))
assert ib.SORT_SCOPE in urllib.parse.parse_qs(urllib.parse.urlparse(url).query)["scope"][0]
assert ib.SORT_SCOPE not in ib.sign_in_url("cid", "http://127.0.0.1:1/", "ch", "st")

# the starter rules: domains you send from or get mail at, single addresses when a domain has several
starter = {"m1": "partnership@acmemedia.example", "m2": "partnership@acmemedia.example", "m3": "partnership@acmemedia.example",
           "m4": "media@acmemedia.example", "m5": "media@acmemedia.example", "m6": "media@acmemedia.example",
           "m7": "hi@sidechannel.example", "m8": "hi@sidechannel.example", "m9": "hi@sidechannel.example",
           "m10": "pal@gmail.com", "m11": "pal@gmail.com", "m12": "pal@gmail.com", "m13": "media@acmemedia.example"}


def starter_gmail(url, *, data=None, headers=None, timeout=20, json_body=None):
    if url == ib.TOKEN_URL:
        return {"access_token": "at", "expires_in": 3600}
    path = urllib.parse.urlparse(url).path
    if path.endswith("/settings/sendAs"):
        return {"sendAs": [{"sendAsEmail": "media@acmemedia.example"}, {"sendAsEmail": "hi@gamingchannel.example"}]}
    if path.endswith("/messages"):
        return {"messages": [{"id": i} for i in starter]}
    mid = path.rsplit("/", 1)[1]
    return {"id": mid, "payload": {"headers": [{"name": "To", "value": starter[mid]}]}}


ib._request = starter_gmail
acct.email = "owner@acmeholdings.example"  # signed in on the main account; acmemedia.example is an alias domain
sugg, notes = ib.suggest_rules(acct)
assert {"to": "partnership@acmemedia.example", "label": "Acmemedia/Partnership"} in sugg, sugg
assert sugg.index({"to": "partnership@acmemedia.example", "label": "Acmemedia/Partnership"}) < sugg.index({"to": "@acmemedia.example", "label": "Acmemedia"})
assert {"to": "@sidechannel.example", "label": "Sidechannel"} in sugg and {"to": "@gamingchannel.example", "label": "Gamingchannel"} in sugg
assert not any("gmail.com" in r["to"] for r in sugg)  # a public mail service is never "yours"
assert not any(r["to"] == "media@acmemedia.example" for r in sugg)  # an address you send from gets its domain's label
assert not any("acmeholdings.example" in r["to"] for r in sugg)  # the main account's domain would label everything

print("inbox bot test passed")
