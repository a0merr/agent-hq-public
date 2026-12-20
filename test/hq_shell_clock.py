"""The helper's heartbeat survives the PC's clock jumping back. Run: python test/hq_shell_clock.py"""
import itertools, queue, socket, sys, time, types
from pathlib import Path
sys.path.insert(0, sys.argv[1] if len(sys.argv) > 1 else str(Path(__file__).resolve().parent.parent / "scripts"))
import hq_shell

# the wall clock runs backward (a resync), the monotonic clock forward
wall = itertools.count(2_000_000_000, -1000)
mono = itertools.count(0, 100)
hq_shell.time = types.SimpleNamespace(time=lambda: next(wall), monotonic=lambda: next(mono), sleep=time.sleep,
                                      strftime=time.strftime)

pc, hq = socket.socketpair()
wake_r, wake_w = socket.socketpair()
ws = object.__new__(hq_shell.WebSocket)
ws.sock, ws.buf, ws.parts, ws.outbox, ws.wake_r, ws.wake_w, ws.closed = pc, b"", [], queue.Queue(), wake_r, wake_w, False
hq.sendall(bytes([0x88, 0]))  # the HQ closes after the first round, so run() returns
try:
    ws.run(lambda m: None)
except hq_shell.Closed:
    pass
pc.close()

got = b""
while chunk := hq.recv(4096):
    got += chunk
texts = []
while got:
    op, n = got[0] & 0x0F, got[1] & 0x7F
    key, payload = got[2:6], got[6:6 + n]
    if op == 0x1:
        texts.append(hq_shell._mask(payload, key))
    got = got[6 + n:]
assert b"ping" in texts, f"no heartbeat sent while the wall clock ran backward: {texts}"
assert "time.time()" not in (Path(hq_shell.__file__).read_text(encoding="utf-8")), "timers must use time.monotonic()"
print("hq_shell clock: ok")
