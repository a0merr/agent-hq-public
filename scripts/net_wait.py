"""Wait for the network before a bot starts. Standard library only.

Right after the PC starts or wakes, the network can take a while to come up. A bot that checks in before then
loses that check-in, and its desk shows a missed run until its next one (up to an hour later for the hourly
bots). run_hidden.py calls wait_for_network() before it starts a bot: it waits until Agent HQ's address (HQ_URL)
resolves, WAIT_FOR_NET seconds at most, then starts the bot either way.

    HQ_WAIT_FOR_NET   seconds to wait at most (default 120); 0 turns the wait off
"""
from __future__ import annotations

import os
import socket
import time
import urllib.parse

WAIT_FOR_NET = 120.0  # seconds, at most
TRY_EVERY = 3.0       # seconds between tries


def _limit(default: float = WAIT_FOR_NET) -> float:
    try:
        return max(0.0, float(os.environ.get("HQ_WAIT_FOR_NET", default)))
    except (TypeError, ValueError):
        return default


def wait_for_network(url: str | None = None, *, limit: float | None = None, every: float = TRY_EVERY,
                     resolve=socket.getaddrinfo, sleep=time.sleep, clock=time.monotonic) -> float:
    """Wait until url's host name resolves (url: HQ_URL when not given). Returns the seconds it waited: 0 when the
    name resolved on the first try, or when there is nothing to wait for (no HQ_URL, or a limit of 0).
    Never raises and never waits past the limit, so an offline PC starts its bots as before, only later."""
    try:
        host = urllib.parse.urlsplit(os.environ.get("HQ_URL", "") if url is None else url).hostname
        limit = _limit() if limit is None else max(0.0, float(limit))
        if not host or limit <= 0:
            return 0.0
        every = max(0.1, float(every))
        start, first = clock(), True
        while True:
            try:
                resolve(host, 443)
                return 0.0 if first else clock() - start
            except OSError:  # socket.gaierror (the name didn't resolve) is one of these
                first = False
            left = limit - (clock() - start)
            if left <= 0:
                return clock() - start
            sleep(min(every, left))
    except Exception:  # whatever went wrong, the bot must still start
        return 0.0
