"""Per-user interruption marker and append-only event log for the local service."""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys


def state_directory() -> Path:
    base = os.environ.get("LOCALAPPDATA") if sys.platform == "win32" else os.environ.get("XDG_STATE_HOME")
    return (Path(base) if base else Path.home() / ".local" / "state") / "MicrowellFlow"


class RunRecord:
    """Keep the marker across crashes. The OS releases the lock on process exit."""

    def __init__(self, directory):
        self.directory = Path(directory)
        self.marker = self.directory / "interrupted.run"
        self.lock = None
        self.log = None

    def acquire(self):
        self.directory.mkdir(parents=True, exist_ok=True)
        handle = (self.directory / "control.lock").open("a+b")
        try:
            if sys.platform == "win32":
                import msvcrt
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except Exception:
            handle.close()
            raise
        self.lock = handle

    def begin(self, run_id):
        with self.marker.open("x", encoding="ascii") as file:
            file.write(run_id + "\n")
            file.flush()
            os.fsync(file.fileno())
        log_dir = self.directory / "runs"
        log_dir.mkdir(exist_ok=True)
        self.log = (log_dir / (run_id + ".jsonl")).open("x", encoding="utf-8")

    def append(self, entry):
        if self.log is not None:
            self.log.write(json.dumps(entry, ensure_ascii=False, allow_nan=False) + "\n")
            self.log.flush()

    def complete(self):
        if self.log is not None:
            self.log.flush()
            os.fsync(self.log.fileno())
        self.marker.unlink(missing_ok=True)

    def release(self):
        try:
            if self.log is not None:
                self.log.close()
        finally:
            self.log = None
            if self.lock is not None:
                self.lock.close()
                self.lock = None
