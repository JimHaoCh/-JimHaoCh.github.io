"""Per-user run snapshots, append-only events and a hardware interruption latch."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import sys


def state_directory() -> Path:
    base = os.environ.get("LOCALAPPDATA") if sys.platform == "win32" else os.environ.get("XDG_STATE_HOME")
    return (Path(base) if base else Path.home() / ".local" / "state") / "MicrowellFlow"


def encoded(data):
    return (json.dumps(data, ensure_ascii=False, allow_nan=False) + "\n").encode("utf-8")


def write_new(path, data):
    with path.open("xb") as file:
        file.write(data)
        file.flush()
        os.fsync(file.fileno())


def file_sha256(path):
    result = hashlib.sha256()
    with path.open("rb") as file:
        for chunk in iter(lambda: file.read(65536), b""):
            result.update(chunk)
    return result.hexdigest()


def validate_run_id(run_id):
    # Only generated, canonical UUIDs become filenames, never experiment or chip IDs.
    if not isinstance(run_id, str) or not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", run_id):
        raise ValueError("Invalid run ID.")


class RunRecord:
    """Keep the marker across crashes. The OS releases the lock on process exit."""

    def __init__(self, directory):
        self.directory = Path(directory)
        self.runs = self.directory / "runs"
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

    def prepare(self, snapshot):
        """Save the exact accepted job before preflight, without authorizing motion."""
        run_id = snapshot["runId"]
        validate_run_id(run_id)
        self.runs.mkdir(exist_ok=True)
        data = encoded(snapshot)
        write_new(self.runs / (run_id + ".snapshot.json"), data)
        self.snapshot_hash = hashlib.sha256(data).hexdigest()
        self.events_hash = hashlib.sha256()
        self.count = 0
        self.terminal_written = False
        self.run_id = run_id
        self.log = (self.runs / (run_id + ".jsonl")).open("xb")

    def begin(self, run_id):
        write_new(self.marker, (run_id + "\n").encode("ascii"))

    def append(self, entry):
        if self.log is not None:
            data = encoded(entry)
            self.log.write(data)
            self.log.flush()
            self.events_hash.update(data)
            self.count += 1
            self.terminal_written = entry.get("summary", {}).get("state") == "completed"

    def complete(self):
        """Seal the snapshot and terminal event before unlocking hardware.

        Recovery runs have no open log and only clear the hardware latch. They
        must never convert an interrupted archive into a successful one.
        """
        if self.log is not None:
            self.log.flush()
            os.fsync(self.log.fileno())
            manifest = {"runId": self.run_id, "eventCount": self.count,
                        "snapshotSHA256": self.snapshot_hash, "eventsSHA256": self.events_hash.hexdigest()}
            if (not self.terminal_written
                    or file_sha256(self.runs / (self.run_id + ".snapshot.json")) != manifest["snapshotSHA256"]
                    or file_sha256(self.runs / (self.run_id + ".jsonl")) != manifest["eventsSHA256"]):
                raise OSError("The saved run files could not be verified.")
            path = self.runs / (self.run_id + ".manifest.json")
            data = encoded(manifest)
            write_new(path, data)
            if path.read_bytes() != data:
                raise OSError("The run manifest could not be verified.")
        self.marker.unlink(missing_ok=True)

    def read(self, run_id):
        """Check both files before reporting completeness, even on a later launch."""
        validate_run_id(run_id)
        raw = (self.runs / (run_id + ".snapshot.json")).read_bytes()
        snapshot = json.loads(raw)
        if not isinstance(snapshot, dict) or snapshot.get("runId") != run_id:
            raise ValueError("Invalid run ID.")
        events, digest = [], hashlib.sha256()
        try:
            with (self.runs / (run_id + ".jsonl")).open("rb") as log:
                for line in log:
                    if not line.endswith(b"\n"):
                        break  # A crash may leave an unterminated final event.
                    entry = json.loads(line)
                    if not isinstance(entry, dict):
                        break
                    events.append(entry)
                    digest.update(line)
                else:
                    expected = {"runId": run_id, "eventCount": len(events),
                                "snapshotSHA256": hashlib.sha256(raw).hexdigest(),
                                "eventsSHA256": digest.hexdigest()}
                    manifest = json.loads((self.runs / (run_id + ".manifest.json")).read_bytes())
                    summary = events[-1].get("summary") if events else None
                    if (isinstance(summary, dict) and summary.get("state") == "completed"
                            and expected == manifest and not self.interrupted(run_id)):
                        return {**snapshot, "events": events, "archiveState": "complete",
                                "summary": summary, "manifest": manifest}
        except (OSError, ValueError):
            # Keep every recoverable complete event. Never infer success from
            # the final event alone, or from a now-cleared recovery latch.
            pass
        return {**snapshot, "events": events, "archiveState": "incomplete",
                "summary": events[-1].get("summary") if events else None}

    def interrupted(self, run_id):
        try:
            return self.marker.read_text(encoding="ascii").strip() == run_id
        except FileNotFoundError:
            return False

    def release(self):
        try:
            if self.log is not None:
                self.log.close()
        finally:
            self.log = None
            if self.lock is not None:
                self.lock.close()
                self.lock = None
