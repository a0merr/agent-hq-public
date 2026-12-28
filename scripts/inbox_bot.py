"""Inbox and Calendar desks in Agent HQ (the Acme Media room).

Reads your Gmail and Google Calendar and keeps two desks up to date. It's read-only: Google only
lets it read, so it can't send, reply, delete, label, or accept or change an event.

  Inbox     amber ("Needs approval", one phone alert) when an important email arrives unread.
            It clears by itself once you've read them, or click Mark seen on its card.
  Calendar  shows what's next; amber CALENDAR_ALERT_MIN minutes before an event starts.

Once a day, at the first check after DIGEST_HOUR, it posts a digest (important unread email,
today's events, the week ahead). Open it from the Inbox desk's Report button; the HQ morning
summary lists it too. Only an email's sender, subject and time go to the HQ, never the email itself.

    python scripts\\inbox_bot.py --add-account   sign in with Google in your browser (once per account)
    python scripts\\inbox_bot.py --once          check now and print what the desks will show
    python scripts\\inbox_bot.py --digest        post today's digest now and print it
    python scripts\\inbox_bot.py                 check every 10 minutes (autostart.ps1 runs it this way)

Sorting (off until you turn it on): labels new inbox mail by the address it was sent to, so mail to
your aliases and groups lands under its own label. It only adds labels: it never archives, deletes
or sends. Rules live in %USERPROFILE%\\.agent-hq\\google\\sort.json.
    python scripts\\inbox_bot.py --add-account --allow-sorting   sign in again, also allowing labels
    python scripts\\inbox_bot.py --sort-setup     write a starter sort.json from your aliases and recent mail
    python scripts\\inbox_bot.py --sort --dry-run  show what would be labelled; --days 30 looks further back
    python scripts\\inbox_bot.py --sort           label now (the bot also does it every 10 minutes once
                                                  sort.json says "dry_run": false)

Files, kept outside the repo so they never reach git:
    %USERPROFILE%\\.agent-hq\\google\\client_secret.json     the Desktop app client from Google Cloud
    %USERPROFILE%\\.agent-hq\\google\\tokens\\<email>.json     one per account you signed in with

Settings (environment, all optional):
    INBOX_VIPS          senders that always count as important: addresses or domains, comma-separated
    INBOX_KEYWORDS      subject words that count as important, comma-separated (default: KEYWORDS below)
    INBOX_CALENDARS     only these calendars, by name, comma-separated (default: the ones ticked in Calendar)
                        python scripts\\inbox_bot.py --calendars lists every calendar it can see, and which it reads
    CALENDAR_ALERT_MIN  minutes before an event to turn the Calendar desk amber (default 30; 0 turns it off)
    DIGEST_HOUR         the digest's hour, 0-23 (default 7)
    GOOGLE_DIR          where the files above live (default %USERPROFILE%\\.agent-hq\\google)
"""
from __future__ import annotations

import base64
import hashlib
import http.server
import json
import os
import re
import secrets
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from datetime import date, datetime, timedelta
from datetime import time as dtime
from collections import Counter
from email.utils import getaddresses, parseaddr
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from agent_hq import checkin, post_board, post_report  # noqa: E402

GROUP = "Acme Media"
INBOX, CALENDAR = "Inbox", "Calendar"
SCHEDULE = "Checks Gmail and Calendar every 10 minutes"
EVERY_SEC = 600
SCOPES = ("https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/calendar.readonly")
SORT_SCOPE = "https://www.googleapis.com/auth/gmail.modify"  # only with --allow-sorting; used only to add labels
AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me"
CAL = "https://www.googleapis.com/calendar/v3"
# unread inbox mail from the last 3 days, minus the tabs that are never urgent
CANDIDATES = "is:unread in:inbox newer_than:3d -category:promotions -category:social -category:forums"
SKIP_LABELS = {"CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL", "CATEGORY_FORUMS", "SPAM", "TRASH"}
KEYWORDS = ("contract", "invoice", "payout", "sponsorship", "partnership", "interview", "offer letter",
            "action required", "urgent", "deadline")
WEEK_DAYS = 8
FAILS_BEFORE_ERROR = 3  # a laptop waking up offline shouldn't page you; three misses in a row (30 min) does
STATE = Path(__file__).resolve().parent.parent / "logs" / "inbox_bot.json"
SIGN_IN = r"python scripts\inbox_bot.py --add-account"
_cache: dict = {}  # message metadata by "<account>:<id>"; a message's sender and subject don't change


class GoogleError(Exception):
    """A Google call that failed, in words you can act on. signin: signing in again fixes it.
    transient: probably the network or a busy server; worth trying again next time.
    setup: the one-time setup isn't done yet, so the desks wait quietly instead of showing an error."""

    def __init__(self, code: int, message: str, *, signin: bool = False, transient: bool = False, setup: bool = False):
        super().__init__(message)
        self.code, self.signin, self.transient, self.setup = code, signin, transient, setup


def _explain(code: int, err: dict) -> GoogleError:
    if isinstance(err.get("error"), str):  # the token endpoint's errors
        if err["error"] in ("invalid_grant", "unauthorized_client", "invalid_client", "deleted_client"):
            return GoogleError(code, f"Google sign-in stopped working. Sign in again: {SIGN_IN}", signin=True)
        return GoogleError(code, f"Google sign-in failed: {err.get('error_description') or err['error']}")
    e = err.get("error") if isinstance(err.get("error"), dict) else {}
    message = str(e.get("message") or f"HTTP {code}")
    reasons = {x.get("reason") for x in e.get("errors") or [] if isinstance(x, dict)}
    if "accessNotConfigured" in reasons or "SERVICE_DISABLED" in json.dumps(e) or "has not been used in project" in message:
        return GoogleError(code, "Turn on the Gmail API and the Google Calendar API in your Google Cloud project, then wait a few minutes.")
    if code == 403 and ("insufficient" in message.lower() or "insufficientPermissions" in reasons):
        return GoogleError(code, f"This account didn't allow both Gmail and Calendar. Sign in again and tick both boxes: {SIGN_IN}", signin=True)
    if code == 429 or code >= 500:
        return GoogleError(code, f"Google is busy (HTTP {code}). Trying again next time.", transient=True)
    return GoogleError(code, f"Google said: {message[:160]}")


def _request(url: str, *, data: dict | None = None, headers: dict | None = None, timeout: float = 20,
             json_body: dict | None = None) -> dict:
    """GET, or POST a form (data) or JSON (json_body), and return the JSON. Raises GoogleError."""
    headers = {"User-Agent": "agent-hq-inbox/1.0", **(headers or {})}
    body = None
    if json_body is not None:
        body, headers["Content-Type"] = json.dumps(json_body).encode(), "application/json"
    elif data is not None:
        body = urllib.parse.urlencode(data).encode()
    req = urllib.request.Request(url, data=body, headers=headers, method="POST" if body is not None else "GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            return json.loads(res.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as exc:
        try:
            err = json.loads(exc.read().decode("utf-8") or "{}")
        except ValueError:
            err = {}
        raise _explain(exc.code, err if isinstance(err, dict) else {}) from None
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        reason = getattr(exc, "reason", exc)
        raise GoogleError(0, f"Can't reach Google ({reason}). Trying again next time.", transient=True) from None


# ---------- sign-in ----------

def google_dir() -> Path:
    return Path(os.environ.get("GOOGLE_DIR") or Path.home() / ".agent-hq" / "google")


def load_client() -> dict:
    path = google_dir() / "client_secret.json"
    if not path.is_file():
        raise GoogleError(0, f"No Google client file at {path}. See \"Inbox and Calendar\" in docs/MANUAL.md.", setup=True)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except ValueError:
        raise GoogleError(0, f"{path} isn't the JSON file Google gave you. Download it again.") from None
    client = data.get("installed") if isinstance(data, dict) else None
    if not client or not client.get("client_id"):
        raise GoogleError(0, "That client_secret.json isn't for a Desktop app. In Google Cloud, create a Desktop app client and download it again.")
    return client


def sign_in_url(client_id: str, redirect: str, challenge: str, state: str, scopes: tuple = SCOPES) -> str:
    return AUTH_URL + "?" + urllib.parse.urlencode({
        "client_id": client_id, "redirect_uri": redirect, "response_type": "code", "scope": " ".join(scopes),
        "access_type": "offline", "prompt": "consent", "code_challenge": challenge, "code_challenge_method": "S256",
        "state": state,
    })


def pkce() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(72)[:96]
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    return verifier, challenge


def token_file(email: str) -> Path:
    return google_dir() / "tokens" / (re.sub(r"[^A-Za-z0-9@._-]", "_", email) + ".json")


def add_account(open_browser=webbrowser.open, wait_sec: int = 300, allow_sorting: bool = False) -> int:
    """Sign in with Google in the browser (a page on this PC catches Google's answer) and save the account.
    allow_sorting also asks to manage labels (Gmail's "modify" permission), which sorting needs."""
    scopes = SCOPES + (SORT_SCOPE,) if allow_sorting else SCOPES
    try:
        client = load_client()
    except GoogleError as exc:
        print(exc, file=sys.stderr)
        return 1
    verifier, challenge = pkce()
    state = secrets.token_urlsafe(24)
    got: dict = {}

    class Catch(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            if "code" not in q and "error" not in q:  # the browser asking for a favicon
                self.send_response(404)
                self.end_headers()
                return
            got.update({k: v[0] for k, v in q.items()})
            ok = "code" in q and got.get("state") == state
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            text = "Signed in. You can close this tab and go back to PowerShell." if ok else "Sign-in didn't finish. Go back to PowerShell."
            self.wfile.write(f"<!doctype html><title>Agent HQ</title><p style='font:16px sans-serif'>{text}</p>".encode())

        def log_message(self, *args):  # keep the code out of the console
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Catch)
    server.timeout = 2
    redirect = f"http://127.0.0.1:{server.server_port}/"
    url = sign_in_url(client["client_id"], redirect, challenge, state, scopes)
    print("Opening Google sign-in in your browser. Sign in with the account you want on the desks.")
    print("If no browser opens, paste this address into one on this PC:\n" + url)
    open_browser(url)
    deadline = time.time() + wait_sec
    try:
        while not got and time.time() < deadline:
            server.handle_request()
    finally:
        server.server_close()
    if not got:
        print("No answer from Google within 5 minutes. Run the command again.", file=sys.stderr)
        return 1
    if got.get("state") != state or "code" not in got:
        print(f"Sign-in didn't finish ({got.get('error') or 'the answer did not match this sign-in'}). Run the command again.", file=sys.stderr)
        return 1
    try:
        tokens = _request(TOKEN_URL, data={
            "code": got["code"], "client_id": client["client_id"], "client_secret": client.get("client_secret", ""),
            "redirect_uri": redirect, "grant_type": "authorization_code", "code_verifier": verifier,
        })
        if not tokens.get("refresh_token"):
            raise GoogleError(0, "Google didn't send a long-lived sign-in. Run the command again.")
        granted = set(str(tokens.get("scope", "")).split())
        if SCOPES[0] not in granted and SORT_SCOPE not in granted:
            raise GoogleError(0, "Gmail wasn't allowed. Run the command again and tick the Gmail box.")
        profile = _request(GMAIL + "/profile", headers={"Authorization": "Bearer " + tokens["access_token"]})
    except GoogleError as exc:
        print(exc, file=sys.stderr)
        return 1
    email = str(profile.get("emailAddress") or "account")
    path = token_file(email)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"email": email, "refresh_token": tokens["refresh_token"], "scope": sorted(granted),
                                "added": datetime.now().astimezone().isoformat(timespec="seconds")}, indent=2), encoding="utf-8")
    print(f"Signed in as {email}. Saved to {path} (keep this file private).")
    if SCOPES[1] not in granted:
        print("Calendar wasn't allowed, so the Calendar desk will stay empty for this account. Run --add-account again to allow it.")
    if allow_sorting and SORT_SCOPE not in granted:
        print("Labels weren't allowed, so sorting won't run for this account. Run --add-account --allow-sorting again to allow it.")
    if allow_sorting and SORT_SCOPE in granted:
        print(r"Labels allowed. Next: python scripts\inbox_bot.py --sort-setup")
    else:
        print(r"Next: python scripts\inbox_bot.py --once")
    return 0


class Account:
    """One signed-in Google account. Swaps its saved sign-in for a short-lived access token as needed."""

    def __init__(self, path: Path, client: dict):
        info = json.loads(path.read_text(encoding="utf-8"))
        self.email = str(info.get("email") or path.stem)
        self.refresh = str(info.get("refresh_token") or "")
        self.scopes = set(info.get("scope") or SCOPES)
        self.client = client
        self.token, self.expires = "", 0.0

    def access(self) -> str:
        if self.token and time.time() < self.expires - 60:
            return self.token
        if not self.refresh:
            raise GoogleError(0, f"{self.email} has no saved sign-in. Sign in again: {SIGN_IN}", signin=True)
        r = _request(TOKEN_URL, data={"client_id": self.client["client_id"], "client_secret": self.client.get("client_secret", ""),
                                      "refresh_token": self.refresh, "grant_type": "refresh_token"})
        self.token, self.expires = str(r.get("access_token") or ""), time.time() + int(r.get("expires_in") or 3600)
        return self.token

    def get(self, url: str, params: dict | None = None) -> dict:
        full = url + ("?" + urllib.parse.urlencode(params, doseq=True) if params else "")
        for attempt in (0, 1):
            try:
                return _request(full, headers={"Authorization": "Bearer " + self.access()})
            except GoogleError as exc:
                if exc.code == 401 and attempt == 0:  # the access token expired early: get a new one once
                    self.token, self.expires = "", 0.0
                    continue
                raise
        return {}

    def post(self, url: str, body: dict) -> dict:
        for attempt in (0, 1):
            try:
                return _request(url, json_body=body, headers={"Authorization": "Bearer " + self.access()})
            except GoogleError as exc:
                if exc.code == 401 and attempt == 0:
                    self.token, self.expires = "", 0.0
                    continue
                raise
        return {}


def accounts() -> list[Account]:
    folder = google_dir() / "tokens"
    files = sorted(folder.glob("*.json")) if folder.is_dir() else []
    if not files:
        raise GoogleError(0, f"No Google account is signed in yet. Run: {SIGN_IN}", signin=True, setup=True)
    client = load_client()
    out = []
    for p in files:
        try:
            out.append(Account(p, client))
        except (OSError, ValueError, AttributeError):
            raise GoogleError(0, f"The saved sign-in {p.name} is damaged. Delete it and sign in again: {SIGN_IN}", signin=True) from None
    return out


# ---------- reading ----------

def clean(text, limit: int = 120) -> str:
    return re.sub(r"\s+", " ", str(text or "")).strip()[:limit]


def parse_message(raw: dict, account: str) -> dict:
    headers = {str(h.get("name", "")).lower(): h.get("value", "") for h in (raw.get("payload") or {}).get("headers") or []}
    name, addr = parseaddr(headers.get("from", ""))
    return {
        "id": str(raw.get("id") or ""), "account": account, "name": clean(name or addr, 60) or "(unknown sender)",
        "addr": addr.lower().strip(), "subject": clean(headers.get("subject")) or "(no subject)",
        "ts": int(raw.get("internalDate") or 0) / 1000, "labels": list(raw.get("labelIds") or []),
    }


def fetch_unread(acct: Account) -> tuple[list[dict], int]:
    """Unread inbox mail from the last 3 days (not promotions, social or forums), and the inbox's unread count."""
    listing = acct.get(GMAIL + "/messages", {"q": CANDIDATES, "maxResults": 25})
    out = []
    for m in listing.get("messages") or []:
        key = f"{acct.email}:{m.get('id')}"
        if key not in _cache:
            raw = acct.get(f"{GMAIL}/messages/{m.get('id')}", {"format": "metadata", "metadataHeaders": ["From", "Subject"]})
            _cache[key] = parse_message(raw, acct.email)
            while len(_cache) > 500:
                _cache.pop(next(iter(_cache)))
        out.append(_cache[key])
    inbox = acct.get(GMAIL + "/labels/INBOX")
    return out, int(inbox.get("messagesUnread") or 0)


def _matches(vip: str, addr: str) -> bool:
    vip = vip.strip().lower().lstrip("@")
    if not vip or not addr:
        return False
    domain = addr.rsplit("@", 1)[-1]
    return addr == vip if "@" in vip else (domain == vip or domain.endswith("." + vip))


def why_important(m: dict, vips: list[str], keywords: list[str]) -> str:
    """Why this email counts as important, or "" if it doesn't."""
    if any(_matches(v, m["addr"]) for v in vips):
        return "sender on your list"
    labels = set(m["labels"])
    if labels & SKIP_LABELS:
        return ""
    subject = m["subject"].lower()
    for k in keywords:
        if k and re.search(rf"\b{re.escape(k)}\b", subject):
            return f'subject says "{k}"'
    if "IMPORTANT" in labels and ("CATEGORY_PERSONAL" in labels or not any(x.startswith("CATEGORY_") for x in labels)):
        return "Gmail marked it important"
    return ""


def _when(dt: datetime) -> datetime:
    return dt if dt.tzinfo else dt.astimezone()


def _parse_time(value: dict, fallback: str = "") -> tuple[datetime | None, bool]:
    if value.get("dateTime"):
        return datetime.fromisoformat(str(value["dateTime"]).replace("Z", "+00:00")).astimezone(), False
    day = value.get("date") or fallback
    if day:
        return datetime.combine(date.fromisoformat(str(day)[:10]), dtime.min).astimezone(), True  # local midnight
    return None, False


def parse_event(e: dict, calendar: str) -> dict | None:
    if e.get("status") == "cancelled":
        return None
    if any(a.get("self") and a.get("responseStatus") == "declined" for a in e.get("attendees") or []):
        return None
    start, all_day = _parse_time(e.get("start") or {})
    if not start:
        return None
    end, _ = _parse_time(e.get("end") or {}, (e.get("start") or {}).get("date", ""))
    return {"id": str(e.get("id") or ""), "title": clean(e.get("summary"), 90) or "(no title)", "cal": clean(calendar, 40),
            "start": start, "end": end or start, "all_day": all_day, "where": clean(e.get("location"), 120),
            "link": str(e.get("htmlLink") or ""), "call": str(e.get("hangoutLink") or "")}


def choose_calendars(cals: list[dict], names: list[str]) -> list[dict]:
    label = lambda c: str(c.get("summaryOverride") or c.get("summary") or "")  # noqa: E731
    if names:
        wanted = [n.strip().lower() for n in names if n.strip()]
        return [c for c in cals if any(w in label(c).lower() for w in wanted)]
    return [c for c in cals if c.get("selected") and not re.search(r"#(holiday|contacts|weeknum)@", str(c.get("id", "")))]


def cal_label(c: dict) -> str:
    return str(c.get("summaryOverride") or c.get("summary") or "Calendar")


def fetch_events(acct: Account, names: list[str], now: datetime, days: int = WEEK_DAYS, read: list | None = None) -> list[dict]:
    cals = acct.get(CAL + "/users/me/calendarList", {"maxResults": 250}).get("items") or []
    day0 = datetime.combine(now.date(), dtime.min).astimezone()
    out = []
    for c in choose_calendars(cals, names):
        if read is not None:
            read.append(cal_label(c))
        r = acct.get(f"{CAL}/calendars/{urllib.parse.quote(str(c.get('id')), safe='')}/events", {
            "timeMin": day0.isoformat(), "timeMax": (day0 + timedelta(days=days)).isoformat(),
            "singleEvents": "true", "orderBy": "startTime", "maxResults": 100,
        })
        for e in r.get("items") or []:
            ev = parse_event(e, str(c.get("summaryOverride") or c.get("summary") or "Calendar"))
            if ev:
                out.append(ev)
    return out


# ---------- sorting: a label by the address mail was sent to ----------

PUBLIC_MAIL = {"gmail.com", "googlemail.com", "yahoo.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
               "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com"}
SORT_HEADERS = ["From", "Subject", "To", "Cc", "X-Original-To"]


def sort_file() -> Path:
    return google_dir() / "sort.json"


def load_rules() -> dict | None:
    """sort.json as {"dry_run": bool, "rules": [{"to", "label"}]}, or None when there isn't one."""
    path = sort_file()
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))  # -sig: Notepad and PowerShell may add a BOM
    except ValueError:
        raise GoogleError(0, f"{path} isn't valid JSON. Fix it, or delete it and run --sort-setup again.") from None
    rules = []
    for r in (data.get("rules") if isinstance(data, dict) else None) or []:
        to, label = str((r or {}).get("to", "")).strip().lower(), clean((r or {}).get("label"), 100).strip("/ ")
        if to and label:
            rules.append({"to": to, "label": label})
    return {"dry_run": data.get("dry_run", True) is not False, "rules": rules}


def recipients(headers: dict) -> list[str]:
    """Where a message was sent: To, Cc and X-Original-To addresses, lowercased."""
    vals = [headers.get(h, "") for h in ("to", "cc", "x-original-to") if headers.get(h)]
    return [a.lower().strip() for _, a in getaddresses(vals) if "@" in a]


def _rule_hits(to: str, addr: str) -> bool:
    if "@" in to and not to.startswith("@"):
        return addr == to                       # one address: partnership@acmemedia.example
    return addr.endswith("@" + to.lstrip("@"))  # a whole domain: @sidechannel.example


def label_for(addrs: list[str], rules: list[dict]) -> str:
    """The first rule that matches any recipient wins, so put single addresses above whole domains."""
    for r in rules:
        if any(_rule_hits(r["to"], a) for a in addrs):
            return r["label"]
    return ""


def _headers(raw: dict) -> dict:
    return {str(h.get("name", "")).lower(): h.get("value", "") for h in (raw.get("payload") or {}).get("headers") or []}


def _list_ids(acct: Account, q: str, limit: int) -> list[str]:
    ids, token = [], None
    while len(ids) < limit:
        params = {"q": q, "maxResults": min(500, limit - len(ids))}
        if token:
            params["pageToken"] = token
        page = acct.get(GMAIL + "/messages", params)
        ids += [str(m.get("id")) for m in page.get("messages") or [] if m.get("id")]
        token = page.get("nextPageToken")
        if not token:
            break
    return ids


def label_ids(acct: Account, names: set[str]) -> dict:
    """Gmail label ids by name, creating any that are missing (parents first, so A/B shows under A)."""
    have = {str(l.get("name", "")).lower(): l.get("id") for l in acct.get(GMAIL + "/labels").get("labels") or []}
    out = {}
    for name in sorted(names):
        parts = name.split("/")
        for i in range(1, len(parts) + 1):
            path = "/".join(parts[:i])
            if path.lower() not in have:
                made = acct.post(GMAIL + "/labels", {"name": path, "labelListVisibility": "labelShow",
                                                     "messageListVisibility": "show"})
                have[path.lower()] = made.get("id")
        out[name] = have[name.lower()]
    return out


def sort_pass(acct: Account, rules: list[dict], state: dict, *, dry_run: bool, days: int = 2) -> list[tuple[dict, str]]:
    """Label inbox mail from the last `days` days by where it was sent. Returns (message, label) pairs.
    Only adds a label: the message stays in the inbox, read or unread as it was."""
    done = list(state.get("sorted") or [])
    seen = set(done)
    todo = []
    for mid in _list_ids(acct, f"in:inbox newer_than:{max(1, days)}d", 200 if days <= 2 else 2000):
        key = f"{acct.email}:{mid}"
        if key in seen and not dry_run:
            continue
        raw = acct.get(f"{GMAIL}/messages/{mid}", {"format": "metadata", "metadataHeaders": SORT_HEADERS})
        msg = parse_message(raw, acct.email)
        label = label_for(recipients(_headers(raw)), rules)
        if label:
            todo.append((msg, label))
        elif not dry_run:
            done.append(key)  # nothing to do for it; don't fetch it again
    if not dry_run and todo:
        ids = label_ids(acct, {label for _, label in todo})
        for msg, label in todo:
            if ids[label] not in msg["labels"]:
                acct.post(f"{GMAIL}/messages/{msg['id']}/modify", {"addLabelIds": [ids[label]]})
            done.append(f"{acct.email}:{msg['id']}")
    if not dry_run:
        state["sorted"] = done[-3000:]
    return todo


def pretty(domain: str) -> str:
    stem = domain.split(".")[0]
    return stem[:1].upper() + stem[1:]


def suggest_rules(acct: Account, scan: int = 200) -> tuple[list[dict], list[str]]:
    """A starter rule set: your send-as aliases' domains, plus addresses at your domains that recent mail was sent to.
    Returns (rules, notes for the person)."""
    own = {acct.email.lower()}
    try:
        own |= {str(x.get("sendAsEmail", "")).lower() for x in acct.get(GMAIL + "/settings/sendAs").get("sendAs") or []}
    except GoogleError:
        pass
    domains = {a.split("@", 1)[1] for a in own if "@" in a} - PUBLIC_MAIL
    to_counts: Counter = Counter()
    for mid in _list_ids(acct, "newer_than:90d -in:spam -in:trash -in:sent", scan):
        raw = acct.get(f"{GMAIL}/messages/{mid}", {"format": "metadata", "metadataHeaders": ["To", "Cc", "X-Original-To"]})
        to_counts.update(set(recipients(_headers(raw))))
    # a domain you get mail at three or more times, that isn't a public mail service, is probably one of yours
    seen_domains = Counter()
    for addr, n in to_counts.items():
        seen_domains[addr.split("@", 1)[1]] += n
    domains |= {d for d, n in seen_domains.items() if n >= 3 and d not in PUBLIC_MAIL}
    rules, notes = [], []
    for d in sorted(domains, key=lambda d: (-seen_domains[d], d)):
        addrs = sorted(((a, n) for a, n in to_counts.items() if a.endswith("@" + d) and a not in own and n >= 3),
                       key=lambda x: -x[1])
        if len(addrs) > 1 or (addrs and seen_domains[d] > addrs[0][1]):
            for a, n in addrs:  # several addresses at one domain: one label each, under the domain's
                rules.append({"to": a, "label": f"{pretty(d)}/{pretty(a.split('@')[0])}"})
                notes.append(f"{a}: {n} emails")
        if d != acct.email.split("@")[-1]:  # not your main address's domain: that would label almost everything
            rules.append({"to": "@" + d, "label": pretty(d)})
            notes.append(f"@{d}: {seen_domains[d]} emails" + (" (you send from it)" if any(a.endswith('@' + d) for a in own) else ""))
    return rules, notes


def sort_setup(force: bool = False) -> int:
    path = sort_file()
    if path.exists() and not force:
        print(f"{path} already exists. Edit it, or run --sort-setup --force to start over.")
        return 1
    try:
        accts = accounts()
        rules, notes = [], []
        for a in accts:
            r, n = suggest_rules(a)
            rules += [x for x in r if x not in rules]
            notes += n
    except GoogleError as exc:
        print(exc, file=sys.stderr)
        return 1
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({
        "dry_run": True,
        "about": "Labels new inbox mail by where it was sent. First matching rule wins: single addresses above "
                 "whole domains. Rename labels as you like (A/B nests B under A). Set dry_run to false to start.",
        "rules": rules}, indent=2), encoding="utf-8")
    print(f"Wrote {len(rules)} rules to {path} (dry run, so nothing is labelled yet). From your last 90 days:")
    for n in notes:
        print("  " + n)
    print("Edit the file: rename labels, delete rules you don't want, then preview:")
    print(r"  python scripts\inbox_bot.py --sort --dry-run --days 30")
    return 0


def sort_now(dry_run: bool, days: int) -> int:
    try:
        cfg = load_rules()
        if not cfg or not cfg["rules"]:
            print(r"No sorting rules yet. Run: python scripts\inbox_bot.py --sort-setup")
            return 1
        dry = dry_run or cfg["dry_run"]
        state = load_state()
        total = 0
        accts = accounts()
        for a in accts:
            if not dry and SORT_SCOPE not in a.scopes:
                print(f"{a.email} didn't allow labels. Run: {SIGN_IN} --allow-sorting")
                continue
            done = sort_pass(a, cfg["rules"], state, dry_run=dry, days=days)
            total += len(done)
            by_label = Counter(label for _, label in done)
            for label, n in by_label.most_common():
                print(f"{'Would label' if dry else 'Labelled'} {n} as {label}" + (f" ({a.email})" if len(accts) > 1 else ""))
            for m, label in done[:15 if dry else 0]:
                print(f"  {label}: {m['name']}: {m['subject']}")
        if not dry:
            save_state(state)
        print(f"{total} email{'' if total == 1 else 's'} {'would be' if dry else 'were'} labelled from the last {days} days."
              + (" Nothing was changed (dry run)." if dry else ""))
        if dry and cfg["dry_run"] and not dry_run:
            print('sort.json still says "dry_run": true. Set it to false to start labelling.')
        return 0
    except GoogleError as exc:
        print(exc, file=sys.stderr)
        return 1


# ---------- what the desks say ----------

def clock(dt: datetime) -> str:
    return f"{dt.hour % 12 or 12}:{dt.minute:02d} {'AM' if dt.hour < 12 else 'PM'}"


def day_word(dt: datetime, now: datetime) -> str:
    days = (dt.date() - now.date()).days
    return {0: "today", 1: "tomorrow", -1: "yesterday"}.get(days, f"{dt:%a} {dt:%b} {dt.day}")


def received(ts: float, now: datetime) -> datetime:
    """When an email arrived, in local time. Windows can't convert times near 1970 (a missing date), so those read as now."""
    if not ts or ts < 2 * 86400:
        return now
    try:
        return datetime.fromtimestamp(ts).astimezone()
    except (OSError, OverflowError, ValueError):
        return now


def gmail_link(account: str, msg_id: str = "") -> str:
    base = "https://mail.google.com/mail/?authuser=" + urllib.parse.quote(account)
    return base + (f"#all/{msg_id}" if msg_id else "#inbox")


def plan_inbox(important: list[dict], unread: int, state: dict, many: bool = False, now: datetime | None = None) -> dict:
    """Amber when there's important unread mail you haven't been told about; quiet once it's all read."""
    now = _when(now or datetime.now().astimezone())
    alerted = list(state.get("alerted") or [])
    keys = [f"{m['account']}:{m['id']}" for m in important]
    new = [m for m, k in zip(important, keys) if k not in alerted]
    newest_first = sorted(important, key=lambda m: -m["ts"])
    who = lambda m: f"{m['name']} ({m['account']})" if many else m["name"]  # noqa: E731
    if new:
        top = max(new, key=lambda m: m["ts"])
        more = f" (+{len(new) - 1} more)" if len(new) > 1 else ""
        status, message = "needs_approval", f"Important email from {who(top)}: {top['subject']}{more}"
    elif important:
        # nothing new since the last alert: say the same thing, so Mark seen keeps it quiet
        status, message = "needs_approval", state.get("inbox_msg") or f"{len(important)} important unread email"
    else:
        status, message = "idle", "No important unread email"
    lines = [f"{who(m)}: {m['subject']}" for m in newest_first[:5]]
    lines.append(f"{unread} unread in the inbox" + (" (all accounts)" if many else ""))
    alerted = [k for k in alerted if k not in keys] + keys  # newest last
    ask = None
    if status == "needs_approval":
        items = []
        for m in newest_first[:25]:
            got = received(m["ts"], now)
            why = m.get("why", "")
            items.append({"t": f"{who(m)}: {m['subject']}", "u": gmail_link(m["account"], m["id"]),
                          "s": f"Received {day_word(got, now)} {clock(got)}" + (f". {why[:1].upper()}{why[1:]}" if why else "")})
        ask = {"do": "Read them in Gmail. The desk clears once they're read, or click Mark seen.", "items": items,
               "link": {"t": "Open Gmail", "u": gmail_link(newest_first[0]["account"])}}
        if len(newest_first) > 25:
            ask["more"] = len(newest_first) - 25
    return {"status": status, "message": message[:140], "detail": "\n".join(lines), "ask": ask,
            "state": {"alerted": alerted[-300:], "inbox_msg": message[:140] if important else ""}}


def plan_calendar(events: list[dict], now: datetime, alert_min: int = 30) -> dict:
    timed = sorted((e for e in events if not e["all_day"] and e["end"] > now), key=lambda e: e["start"])
    current = [e for e in timed if e["start"] <= now]
    upcoming = [e for e in timed if e["start"] > now]
    nxt = upcoming[0] if upcoming else None
    today_all_day = [e for e in events if e["all_day"] and e["start"].date() <= now.date() < e["end"].date()]
    ask = None
    if nxt and alert_min and nxt["start"] - now <= timedelta(minutes=alert_min):
        status, message = "needs_approval", f"{nxt['title']} starts at {clock(nxt['start'])} ({nxt['cal']})"
        soon = [e for e in upcoming if e["start"] - now <= timedelta(minutes=alert_min)]
        ask = {"do": f"Where: {nxt['where']}." if nxt.get("where") else "It's on your calendar.",
               "items": [{"t": e["title"], "s": f"{clock(e['start'])} to {clock(e['end'])}, {e['cal']}" + (f". {e['where']}" if e.get("where") else ""),
                          **({"u": e["link"]} if e.get("link", "").startswith("https://") else {})} for e in soon[:5]]}
        if nxt.get("call", "").startswith("https://"):
            ask["link"] = {"t": "Join the video call", "u": nxt["call"]}
        elif nxt.get("link", "").startswith("https://"):
            ask["link"] = {"t": "Open in Google Calendar", "u": nxt["link"]}
    elif current:
        e = current[0]
        status, message = "idle", f"Now: {e['title']} until {clock(e['end'])} ({e['cal']})"
    elif nxt:
        status, message = "idle", f"Next: {nxt['title']}, {day_word(nxt['start'], now)} {clock(nxt['start'])} ({nxt['cal']})"
    else:
        status, message = "idle", "Nothing on the calendar this week"
    lines = [f"All day: {e['title']} ({e['cal']})" for e in today_all_day[:3]]
    lines += [f"{day_word(e['start'], now)} {clock(e['start'])}: {e['title']} ({e['cal']})" for e in upcoming[:5]]
    return {"status": status, "message": message[:140], "detail": "\n".join(lines), "ask": ask}


BOARD_KEY = "acme-inbox"
BOARD_RESEND_S = 2 * 3600  # an unchanged board still goes out this often, so its "updated" time stays true


def inbox_board(important: list[dict], unread: int, events: list[dict], now: datetime, many: bool = False,
                sorted_n: int | None = None) -> dict:
    """The Acme Media room's inbox screen: unread and important counts and what's next on the calendar.
    Like the desks, only senders, subjects and event titles, never an email itself."""
    upcoming = sorted((e for e in events if not e["all_day"] and e["start"] > now), key=lambda e: e["start"])
    nxt = upcoming[0] if upcoming else None
    who = lambda m: f"{m['name']} ({m['account']})" if many else m["name"]  # noqa: E731
    tiles = [
        {"label": "Unread", "value": str(unread), "tone": "plain"},
        {"label": "Important", "value": str(len(important)), "tone": "warn" if important else "good"},
        {"label": "Next event", "value": f"{day_word(nxt['start'], now)} {clock(nxt['start'])}"[:28] if nxt else "nothing",
         "tone": "plain"},
        {"label": "Sorted today", "value": str(sorted_n) if sorted_n is not None else "off", "tone": "plain"},
    ]
    headline = f"{len(important)} important unread email" if important else "No important unread email"
    if nxt:
        headline += f"; next: {nxt['title']}, {day_word(nxt['start'], now)} {clock(nxt['start'])}"
    lines = [{"t": f"{who(m)}: {m['subject']}", "tone": "warn"} for m in sorted(important, key=lambda m: -m["ts"])[:5]]
    lines += [{"t": f"{day_word(e['start'], now)} {clock(e['start'])}: {e['title']} ({e['cal']})", "tone": "plain"}
              for e in upcoming[:4]]
    return {"title": "Inbox and calendar", "room": GROUP, "desk": INBOX, "headline": headline, "tiles": tiles, "lines": lines}


def send_board(board: dict, state: dict, now_s: float | None = None) -> bool:
    """Send the inbox board when it changed, or BOARD_RESEND_S after it last went out."""
    now_s = now_s or time.time()
    digest_ = hashlib.sha1(json.dumps(board, sort_keys=True).encode("utf-8")).hexdigest()
    last = state.get("board") or {}
    if last.get("hash") == digest_ and now_s - float(last.get("at") or 0) < BOARD_RESEND_S:
        return False
    if post_board(BOARD_KEY, {**board, "updated": int(now_s * 1000)}):
        state["board"] = {"hash": digest_, "at": now_s}
        return True
    return False


def md(text: str) -> str:
    return str(text).replace("|", "/").replace("\n", " ")


def digest(important: list[dict], unread: int, events: list[dict], now: datetime, many: bool = False) -> tuple[str, str]:
    title = f"Daily digest, {now:%a} {now:%b} {now.day}"
    out = [f"# {title}", "", "## Email", ""]
    if important:
        out += [f"{len(important)} important unread, {unread} unread in the inbox.", "",
                "| From | Subject | Received | Why |", "|---|---|---|---|"]
        for m in sorted(important, key=lambda m: -m["ts"]):
            got = received(m["ts"], now)
            sender = f"{m['name']} ({m['account']})" if many else m["name"]
            out.append(f"| {md(sender)} | {md(m['subject'])} | {day_word(got, now)} {clock(got)} | {m['why']} |")
    else:
        out.append(f"No important unread email. {unread} unread in the inbox.")
    out += ["", "## Today", ""]
    day0 = datetime.combine(now.date(), dtime.min).astimezone()
    today = sorted((e for e in events if e["start"].date() <= now.date() and e["end"] > day0),
                   key=lambda e: (not e["all_day"], e["start"]))
    if today:
        for e in today:
            span = "All day" if e["all_day"] else f"{clock(e['start'])} to {clock(e['end'])}"
            out.append(f"- {span}: {md(e['title'])} ({md(e['cal'])})")
    else:
        out.append("Nothing on the calendar today.")
    out += ["", "## Next 7 days", ""]
    later = sorted((e for e in events if e["start"].date() > now.date()), key=lambda e: e["start"])
    if later:
        for e in later:
            at = "all day" if e["all_day"] else clock(e["start"])
            out.append(f"- {e['start']:%a} {e['start']:%b} {e['start'].day}, {at}: {md(e['title'])} ({md(e['cal'])})")
    else:
        out.append("Nothing scheduled.")
    out += ["", "_Read-only: this bot can't send, delete or change anything in Gmail or Calendar._", ""]
    return title, "\n".join(out)


# ---------- one check ----------

def _env(name: str) -> str | None:
    """A setting from the environment or, on Windows, your saved settings (setx), so after a setx
    the bot's Restart button is enough (a bot started at log on doesn't see a later setx otherwise)."""
    if name in os.environ:
        return os.environ[name]
    if os.name == "nt":
        try:
            import winreg
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as key:
                return str(winreg.QueryValueEx(key, name)[0])
        except OSError:
            return None
    return None


def _list(env: str, default: tuple = ()) -> list[str]:
    raw = _env(env)
    return [x.strip().lower() for x in raw.split(",") if x.strip()] if raw is not None else list(default)


def _int(env: str, default: int) -> int:
    try:
        return int(_env(env) or default)
    except ValueError:
        return default


def load_state() -> dict:
    try:
        data = json.loads(STATE.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(state: dict) -> None:
    try:
        STATE.parent.mkdir(parents=True, exist_ok=True)
        STATE.write_text(json.dumps(state, indent=1), encoding="utf-8")
    except OSError:
        pass


# Seconds between checks while running as the loop (autostart.ps1). The check-in then says when
# the next one is due, so the office can flag this bot if it stops. 0 for one-off runs.
LOOP_EVERY = 0


def _next_run() -> float | None:
    return time.time() + LOOP_EVERY if LOOP_EVERY else None


def _report(name: str, plan: dict, state: dict) -> None:
    last = state.setdefault("last", {}).get(name)
    changed = last != [plan["status"], plan["message"]]
    checkin(name, plan["status"], group=GROUP, message=plan["message"], detail=plan.get("detail", ""), log=changed,
            schedule=SCHEDULE, next_run=_next_run(), hold=(name == INBOX and plan["status"] == "needs_approval"), ask=plan.get("ask"))
    state["last"][name] = [plan["status"], plan["message"]]


def _failed(name: str, exc: GoogleError, state: dict) -> dict | None:
    """The plan for a desk whose check failed, or None to leave the desk as it is for now."""
    fails = state.setdefault("fails", {})
    fails[name] = fails.get(name, 0) + 1
    if exc.transient and fails[name] < FAILS_BEFORE_ERROR:
        return None
    return {"status": "error", "message": str(exc)[:140], "detail": str(exc)}


def sort_in_loop(accts: list[Account], state: dict, today: str) -> str:
    """Label new inbox mail when sort.json is on. Returns a line for the Inbox desk, or ""."""
    try:
        cfg = load_rules()
    except GoogleError as exc:
        return str(exc)
    if not cfg or not cfg["rules"] or cfg["dry_run"]:
        return ""
    count = state.get("sorted_today") if (state.get("sorted_today") or {}).get("day") == today else {"day": today, "n": 0}
    for a in accts:
        if SORT_SCOPE not in a.scopes:
            return f"Sorting is on, but {a.email} didn't allow labels. Run: {SIGN_IN} --allow-sorting"
        try:
            count["n"] += len(sort_pass(a, cfg["rules"], state, dry_run=False))
        except GoogleError as exc:
            return f"Sorting: {exc}"
    state["sorted_today"] = count
    return f"Sorted {count['n']} email{'' if count['n'] == 1 else 's'} today" if count["n"] else ""


def run_once(now: datetime | None = None, *, quiet: bool = False, force_digest: bool = False) -> bool:
    now = _when(now or datetime.now().astimezone())
    state = load_state()
    vips, keywords = _list("INBOX_VIPS"), _list("INBOX_KEYWORDS", KEYWORDS)
    names, alert_min = _list("INBOX_CALENDARS"), _int("CALENDAR_ALERT_MIN", 30)
    try:
        accts = accounts()
    except GoogleError as exc:
        for name in (INBOX, CALENDAR):
            plan = ({"status": "idle", "message": "Not set up yet: " + str(exc), "detail": str(exc)} if exc.setup
                    else _failed(name, exc, state))
            if plan:
                _report(name, plan, state)
        save_state(state)
        print(exc, file=sys.stderr)
        return False
    many = len(accts) > 1
    important, unread, events, seen_events, cal_names = [], 0, [], set(), []
    mail_err = cal_err = None
    for a in accts:
        try:
            msgs, n = fetch_unread(a)
            unread += n
            for m in msgs:
                why = why_important(m, vips, keywords)
                if why:
                    important.append({**m, "why": why})
        except GoogleError as exc:
            mail_err = mail_err or GoogleError(exc.code, f"{a.email}: {exc}" if many else str(exc), signin=exc.signin, transient=exc.transient)
        if SCOPES[1] not in a.scopes:
            continue
        try:
            for e in fetch_events(a, names, now, read=cal_names):
                key = (e["id"], e["start"].isoformat())
                if key not in seen_events:  # a calendar shared with two of your accounts shows once
                    seen_events.add(key)
                    events.append(e)
        except GoogleError as exc:
            cal_err = cal_err or GoogleError(exc.code, f"{a.email}: {exc}" if many else str(exc), signin=exc.signin, transient=exc.transient)

    plans = {}
    if mail_err:
        plans[INBOX] = _failed(INBOX, mail_err, state)
    else:
        p = plan_inbox(important, unread, state, many, now)
        state.update(p.pop("state"))
        state.setdefault("fails", {})[INBOX] = 0
        plans[INBOX] = p
    if cal_err:
        plans[CALENDAR] = _failed(CALENDAR, cal_err, state)
    else:
        state.setdefault("fails", {})[CALENDAR] = 0
        plans[CALENDAR] = plan_calendar(events, now, alert_min)
        reads = sorted(set(cal_names))
        note = (f"Reads {len(reads)} calendar{'' if len(reads) == 1 else 's'}: {', '.join(reads[:8])}{' and more' if len(reads) > 8 else ''}."
                if reads else "Reads no calendars: none are ticked in Google Calendar.")
        note += " To see the others: python scripts\\inbox_bot.py --calendars"
        plans[CALENDAR]["detail"] = (plans[CALENDAR].get("detail", "") + "\n" + note).strip()
    today = now.date().isoformat()
    if plans.get(INBOX) and not mail_err:
        note = sort_in_loop(accts, state, today)
        if note:
            plans[INBOX]["detail"] = (plans[INBOX].get("detail", "") + "\n" + note).strip()
    for name, plan in plans.items():
        if plan:
            _report(name, plan, state)
    if not mail_err and not cal_err:
        st = state.get("sorted_today") or {}
        send_board(inbox_board(important, unread, events, now, many, st.get("n") if st.get("day") == today else None), state)

    due = now.hour >= _int("DIGEST_HOUR", 7) and state.get("digest_day") != today
    text = ""
    if (due or force_digest) and not mail_err and not cal_err:
        title, text = digest(important, unread, events, now, many)
        if post_report(INBOX, title, text):
            state["digest_day"] = today
    save_state(state)
    if not quiet:
        for name, plan in plans.items():
            print(f"{name}: " + (f"{plan['status']}: {plan['message']}" if plan else "unchanged (Google didn't answer; trying again next time)"))
            if plan and plan.get("detail"):
                print("  " + plan["detail"].replace("\n", "\n  "))
        if force_digest and text:
            print("\n" + text)
    return not (mail_err or cal_err)


def calendar_report(now: datetime | None = None) -> int:
    """Every calendar each signed-in account can see: whether the Calendar desk reads it, and how many
    events it has this week (counts only, no titles). For when the desk says nothing is on."""
    now = _when(now or datetime.now().astimezone())
    names = _list("INBOX_CALENDARS")
    try:
        accts = accounts()
    except GoogleError as exc:
        print(exc)
        return 1
    day0 = datetime.combine(now.date(), dtime.min).astimezone()
    ok = True
    for a in accts:
        print(f"\n{a.email}")
        if SCOPES[1] not in a.scopes:
            print("  This sign-in can't read Calendar. Sign in again: python scripts\\inbox_bot.py --add-account")
            continue
        try:
            cals = a.get(CAL + "/users/me/calendarList", {"maxResults": 250}).get("items") or []
        except GoogleError as exc:
            print(f"  Couldn't list its calendars: {exc}")
            ok = False
            continue
        if not cals:
            print("  It can't see any calendars.")
        read = {id(c) for c in choose_calendars(cals, names)}
        for c in sorted(cals, key=lambda c: (id(c) not in read, cal_label(c).lower()))[:40]:
            skip_kind = re.search(r"#(holiday|contacts|weeknum)@", str(c.get("id", "")))
            try:
                r = a.get(f"{CAL}/calendars/{urllib.parse.quote(str(c.get('id')), safe='')}/events", {
                    "timeMin": day0.isoformat(), "timeMax": (day0 + timedelta(days=WEEK_DAYS)).isoformat(),
                    "singleEvents": "true", "maxResults": 250,
                })
                n = sum(1 for e in r.get("items") or [] if e.get("status") != "cancelled")
                count = f"{n} event{'' if n == 1 else 's'} this week"
            except GoogleError:
                count = "events not readable"
            if id(c) in read:
                why = "reads it"
            elif names:
                why = "skips it: not in INBOX_CALENDARS"
            elif skip_kind:
                why = "skips it: holidays, birthdays and week numbers aren't read"
            else:
                why = "skips it: not ticked in Google Calendar"
            print(f"  {cal_label(c)[:40]:<40} {count:<22} {why}")
    print("\nTo read a calendar it skips, tick it in Google Calendar (left side, signed in as that account), or set")
    print('INBOX_CALENDARS to the names you want, for example: setx INBOX_CALENDARS "the owner,Production"')
    print("A calendar from another Google account shows up here once it's shared with this account and added in Google Calendar.")
    return 0 if ok else 1


def _days(argv: list[str], default: int = 2) -> int:
    try:
        return max(1, min(365, int(argv[argv.index("--days") + 1])))
    except (ValueError, IndexError):
        return default


def main(argv: list[str]) -> int:
    if "--add-account" in argv:
        return add_account(allow_sorting="--allow-sorting" in argv)
    if "--sort-setup" in argv:
        return sort_setup(force="--force" in argv)
    if "--sort" in argv:
        return sort_now(dry_run="--dry-run" in argv, days=_days(argv))
    if "--digest" in argv:
        return 0 if run_once(force_digest=True) else 1
    if "--calendars" in argv:
        return calendar_report()
    if "--once" in argv:
        return 0 if run_once() else 1
    global LOOP_EVERY
    LOOP_EVERY = EVERY_SEC
    while True:
        try:
            run_once(quiet=True)
        except Exception as exc:  # keep checking; one bad answer shouldn't stop the bot
            print(f"{time.strftime('%Y-%m-%d %H:%M:%S')} check failed: {type(exc).__name__}: {exc}", flush=True)
        time.sleep(EVERY_SEC)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
