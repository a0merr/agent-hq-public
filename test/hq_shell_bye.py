"""The PC helper says "bye" to the HQ when Windows ends the session (shut down, restart, sign out), so a PC you
turned off yourself isn't reported like one that crashed. Run: python test/hq_shell_bye.py

On Windows this also makes the helper's real hidden window and sends it the messages Windows sends at shut down,
so `npm run ship` proves it on your PC before the helper is restarted. Elsewhere (GitHub's Linux runner) there is
no Windows to ask, so the same window code runs against a stand-in for it."""
import json, os, sys, threading, time, types
from pathlib import Path
sys.path.insert(0, sys.argv[1] if len(sys.argv) > 1 else str(Path(__file__).resolve().parent.parent / "scripts"))
import hq_shell
from hq_shell import BYE_HOLD, ENDSESSION_CLOSEAPP, ENDSESSION_LOGOFF, Closed, Helper, SessionEnd, bye_message

logged = []
hq_shell.log = logged.append  # keep test lines out of your real logs\shell.log

# ---- what it says ----
assert bye_message(0, 4.9) == {"t": "bye", "why": "off", "idle": 4}
assert bye_message(ENDSESSION_LOGOFF, 0) == {"t": "bye", "why": "logoff", "idle": 0}
assert bye_message(-0x80000000, 12) == {"t": "bye", "why": "logoff", "idle": 12}, "a 32-bit Python sees the flag as a negative number"
assert bye_message(0, None) == {"t": "bye", "why": "off"}, "idle time unknown: left out, and the HQ then alerts as before"
assert bye_message(0, -3) == {"t": "bye", "why": "off"}
assert bye_message(0, 10 ** 9)["idle"] == 30 * 86400


# ---- the helper sends it once, on its open connection, and answers Windows quickly ----
class Link:
    def __init__(self):
        self.sent, self.queued = [], 0

    def send_text(self, text):
        self.sent.append(json.loads(text))

    def backlog(self):
        return self.queued


clock = [1000.0]
slept = []
def sleep(s):
    slept.append(s)
    clock[0] += s
hq_shell.time = types.SimpleNamespace(monotonic=lambda: clock[0], sleep=sleep, strftime=time.strftime)

helper = object.__new__(Helper)  # no connection, no threads
helper.link, helper.hold_until = Link(), 0.0
msg = helper.session_ending(0, idle=7.5)
assert msg == {"t": "bye", "why": "off", "idle": 7} and helper.link.sent == [msg]
assert helper.hold_until == 1000.0 + BYE_HOLD, "no reconnecting for a while: a new connection would say the PC is back"
assert clock[0] - 1000.0 < 1, "nothing queued: it answers Windows at once"
assert "shutting down or restarting" in logged[-1] and "told the HQ" in logged[-1] and "7 s ago" in logged[-1]
assert helper.session_ending(0, idle=1) == {} and len(helper.link.sent) == 1, "said once, even if Windows says it twice"
# a connection that can't send right now: it waits a moment, and never longer than Windows allows a program (5 s)
clock[0] += BYE_HOLD + 1
helper.link = Link()
helper.link.queued = 3
start = clock[0]
assert helper.session_ending(ENDSESSION_LOGOFF, idle=0)["why"] == "logoff"
assert 1.4 < clock[0] - start < 3, f"waited {clock[0] - start} s"
assert "signing you out" in logged[-1]
# not connected: nothing to send, nothing breaks
clock[0] += BYE_HOLD + 1
helper.link = None
assert helper.session_ending(0, idle=2)["t"] == "bye" and "no connection" in logged[-1]

# ---- after the goodbye it doesn't reconnect for BYE_HOLD seconds; if it's still running then, it does ----
made = []


class FakeSocket:
    def __init__(self, url, headers):
        made.append(clock[0])
        self.closed = False

    def send_text(self, text):
        pass

    def backlog(self):
        return 0

    def run(self, on_message):
        if len(made) == 1:
            helper2.session_ending(0, idle=3)  # Windows says the session is ending while connected
            raise Closed("the HQ closed the connection")
        raise KeyboardInterrupt  # the second connection: enough for this test

    def close(self):
        self.closed = True


hq_shell.WebSocket = FakeSocket
helper2 = object.__new__(Helper)
helper2.url, helper2.token, helper2.link, helper2.shells, helper2.lock = "wss://hq.example/x", "t", None, {}, threading.Lock()
helper2.linked, helper2.hold_until = 0.0, 0.0
try:
    helper2.run()
except KeyboardInterrupt:
    pass
assert len(made) == 2 and made[1] - made[0] >= BYE_HOLD, f"reconnected after {made[1] - made[0]} s"
assert any("after the goodbye" in line for line in logged) and any("connecting again" in line for line in logged)
assert not any("reconnecting" in line for line in logged[-4:]), "the HQ closing it after a goodbye isn't a lost connection"

# ---- on Windows: the real hidden window, and the messages Windows sends ----
hq_shell.time = time
if os.name == "nt":
    import ctypes
    from ctypes import wintypes

    heard, closed = [], []
    watcher = SessionEnd(heard.append, on_close=lambda: closed.append(1))
    assert watcher.start(), f"the hidden window wasn't made: {logged[-1:]}"
    send = ctypes.WinDLL("user32").SendMessageW
    send.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    send.restype = ctypes.c_ssize_t
    logoff = ENDSESSION_LOGOFF if ctypes.sizeof(ctypes.c_void_p) == 8 else -0x80000000
    assert send(watcher.hwnd, hq_shell.WM_QUERYENDSESSION, 0, 0) == 1, "it must never hold a shut down up"
    assert heard == [], "asked whether it may end: nothing said yet"
    send(watcher.hwnd, hq_shell.WM_ENDSESSION, 0, 0)
    assert heard == [], "the shut down was called off"
    send(watcher.hwnd, hq_shell.WM_ENDSESSION, 1, ENDSESSION_CLOSEAPP)
    assert heard == [], "an installer closing programs isn't the PC going off"
    send(watcher.hwnd, hq_shell.WM_ENDSESSION, 1, 0)
    assert len(heard) == 1 and bye_message(heard[0], 1)["why"] == "off", heard
    send(watcher.hwnd, hq_shell.WM_ENDSESSION, 1, logoff)
    assert len(heard) == 2 and bye_message(heard[1], 1)["why"] == "logoff", heard
    send(watcher.hwnd, hq_shell.WM_CLOSE, 0, 0)
    assert closed == [1] and len(heard) == 2, "Task Scheduler's Stop ends the helper, and isn't a shut down"
    idle = hq_shell.idle_seconds()
    assert idle is None or 0 <= idle < 50 * 86400, idle
    # the whole way, as at a real shut down: the window's message reaches the helper, which sends "bye"
    helper3 = object.__new__(Helper)
    helper3.link, helper3.hold_until = Link(), 0.0
    watcher3 = SessionEnd(helper3.session_ending, on_close=lambda: None)
    assert watcher3.start(), f"a second window in one process wasn't made: {logged[-1:]}"
    t0 = time.monotonic()
    send(watcher3.hwnd, hq_shell.WM_ENDSESSION, 1, 0)
    assert time.monotonic() - t0 < 4, "Windows gives a program 5 seconds"
    assert [m["t"] for m in helper3.link.sent] == ["bye"] and helper3.link.sent[0]["why"] == "off", helper3.link.sent
    print(f"hq_shell bye: ok (with the real window; last key or mouse {idle if idle is None else round(idle)} s ago)")
else:
    assert SessionEnd(lambda lp: None).start() is False, "only Windows has this"
    assert hq_shell.idle_seconds() is None
    # No Windows here (GitHub's Linux runner), so the window code is driven with a stand-in for user32 and kernel32:
    # the real ctypes structures and the real callback are built, every call is checked against the argument types
    # the helper declared, and the stand-in's message loop hands the window procedure what Windows would.
    import ctypes

    class Fn:
        def __init__(self, f):
            self.f, self.argtypes, self.restype = f, None, None

        def __call__(self, *a):
            assert self.argtypes is not None and len(a) == len(self.argtypes), (self.f.__name__, a)
            for v, t in zip(a, self.argtypes):
                if not hasattr(v, "_obj"):  # byref(...) is taken as it is
                    t.from_param(v)
            return self.f(*a)

    classes = set()  # every window class this process has registered: Windows refuses the same name twice

    class User32:
        def __init__(self, script, shutting=0, window=0x1234):
            self.script, self.cls, self.results, self.waiting = list(script), None, [], threading.Event()

            def register(pcls):
                self.cls = pcls._obj
                if self.cls.lpszClassName in classes:
                    return 0
                classes.add(self.cls.lpszClassName)
                return 0xC001

            def create(*a):
                assert a[1] == self.cls.lpszClassName and a[3] == 0 and a[8] is None, "top-level (no parent), never shown"
                return window

            def get_message(pmsg, hwnd, lo, hi):
                if not self.script:
                    self.waiting.set()
                    threading.Event().wait()  # as Windows does: wait for the next message
                self.results.append(self.cls.lpfnWndProc(0x1234, *self.script.pop(0)))  # through the real callback
                return 1

            self.RegisterClassW, self.CreateWindowExW, self.GetMessageW = Fn(register), Fn(create), Fn(get_message)
            self.TranslateMessage, self.DispatchMessageW = Fn(lambda p: 1), Fn(lambda p: 0)
            self.DefWindowProcW = Fn(lambda h, m, w, l: 77)
            self.GetSystemMetrics = Fn(lambda i: shutting if i == hq_shell.SM_SHUTTINGDOWN else 0)

    def drive(script, on_end=None, **kw):
        u = User32(script, **kw)
        ctypes.WinDLL = lambda name, use_last_error=False: u if name == "user32" else types.SimpleNamespace(GetModuleHandleW=Fn(lambda n: 0x400000))
        ctypes.WINFUNCTYPE = ctypes.CFUNCTYPE
        heard, closed = [], []
        hq_shell.os = types.SimpleNamespace(name="nt", getpid=os.getpid)
        try:
            ok = SessionEnd(on_end or heard.append, on_close=lambda: closed.append(1)).start()
            assert not ok or u.waiting.wait(5), "the message loop stopped"
        finally:
            hq_shell.os = os
        return ok, heard, closed, u.results

    ctypes.get_last_error = lambda: 5  # what the stand-in "Windows" gives as its reason when it refuses
    Q, E, C = hq_shell.WM_QUERYENDSESSION, hq_shell.WM_ENDSESSION, hq_shell.WM_CLOSE
    ok, heard, closed, results = drive([(Q, 0, 0), (E, 0, 0), (E, 1, ENDSESSION_CLOSEAPP), (E, 1, 0), (E, 1, ENDSESSION_LOGOFF), (0x0400, 5, 6), (C, 0, 0)])
    assert ok and results == [1, 0, 0, 0, 0, 77, 0], results  # "may I end?" yes, at once; anything else goes to Windows
    assert heard == [0, ENDSESSION_LOGOFF], "only a session that really ends is passed on: not one called off, not an installer"
    assert closed == [1], "asked to close (Task Scheduler's Stop): the helper ends"
    ok, heard, closed, results = drive([(C, 0, 0)], shutting=1)
    assert ok, f"a second window in one process wasn't made: {logged[-1:]}"
    assert heard == [0] and closed == [1], "asked to close because the session is ending: the goodbye is said first"

    def boom(lparam):
        raise RuntimeError("no link")

    ok, heard, closed, results = drive([(E, 1, 0), (Q, 0, 0)], on_end=boom)
    assert results == [0, 1] and "couldn't tell the HQ" in logged[-1], "a goodbye that fails still answers Windows"
    ok, heard, closed, results = drive([], window=None)
    assert ok is False and "CreateWindow failed (5)" in logged[-1], "no window: the helper says so and runs as before"
    print("hq_shell bye: ok (no Windows here: the window code ran against a stand-in)")
