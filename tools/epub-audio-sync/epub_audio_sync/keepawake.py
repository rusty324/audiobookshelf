"""Keep the computer from sleeping while a sync map is being made.

Transcribing a long book takes hours, and a desktop that goes to sleep halfway
pauses (or, after a restart, loses) the run. This holds a "system required"
request for the duration of a ``with keep_awake():`` block. The screen may
still turn off; only system sleep is blocked.

* Windows: ``SetThreadExecutionState`` (released automatically if the process
  ends, including when it is killed).
* macOS: ``caffeinate -i -w <pid>``, which ends by itself when this process does.
* Linux: ``systemd-inhibit`` around a ``tail --pid`` that ends with this process.

Anything that fails only logs a warning: a run that may sleep is still better
than no run.
"""

from __future__ import annotations

import logging
import os
import shutil
import subprocess
import sys
from contextlib import contextmanager
from typing import Iterator, List, Optional

log = logging.getLogger(__name__)

_ES_CONTINUOUS = 0x80000000
_ES_SYSTEM_REQUIRED = 0x00000001


def _helper_command(platform: str, pid: int) -> Optional[List[str]]:
    """Command that blocks sleep until ``pid`` exits, or None if unavailable."""
    if platform == "darwin" and shutil.which("caffeinate"):
        return ["caffeinate", "-i", "-w", str(pid)]
    if platform.startswith("linux") and shutil.which("systemd-inhibit") and shutil.which("tail"):
        return ["systemd-inhibit", "--what=sleep:idle", "--who=epub-audio-sync",
                "--why=Making a sync map", "--mode=block",
                "tail", f"--pid={pid}", "-f", "/dev/null"]
    return None


@contextmanager
def keep_awake(enabled: bool = True) -> Iterator[bool]:
    """Block system sleep inside the block. Yields whether it is active."""
    if not enabled:
        yield False
        return
    if sys.platform == "win32":
        active = False
        try:
            import ctypes
            set_state = ctypes.windll.kernel32.SetThreadExecutionState
            active = bool(set_state(_ES_CONTINUOUS | _ES_SYSTEM_REQUIRED))
        except Exception as exc:  # pragma: no cover - Windows only
            log.warning("Could not keep the computer awake: %s", exc)
        if active:
            log.info("Keeping the computer awake until the map is made")
        try:
            yield active
        finally:
            if active:
                set_state(_ES_CONTINUOUS)
        return

    cmd = _helper_command(sys.platform, os.getpid())
    proc = None
    if cmd:
        try:
            proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            log.info("Keeping the computer awake until the map is made")
        except OSError as exc:
            log.warning("Could not keep the computer awake: %s", exc)
    else:
        log.warning("Could not keep the computer awake: no sleep blocker found on this system")
    try:
        yield proc is not None
    finally:
        if proc is not None and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
