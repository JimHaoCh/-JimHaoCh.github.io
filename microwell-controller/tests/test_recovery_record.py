"""Persist failed/successful recovery checks separately from interrupted runs."""
import tempfile
import unittest
from unittest.mock import patch
import uuid

from run_record import RunRecord, encoded


class RecoveryRecordTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.record = RunRecord(directory.name)
        self.record.acquire()
        self.addCleanup(self.record.release)
        self.run = str(uuid.uuid4())
        self.connection = {
            "pump": {"port": "COM5", "address": 128}, "valve": {"port": "COM6", "address": 128},
            "usbPairing": {"pump": {"serial_number": "pump"}, "valve": {"serial_number": "valve"}}
        }
        snapshot = {"runId": self.run,
                    "projectSnapshot": {"hardware": dict(self.connection, tubing={}), "steps": []}}
        self.record.prepare(snapshot)
        self.record.begin(self.run)
        self.record.append({"message": "Start"})
        self.record.release()
        self.record.acquire()

    def path(self, suffix):
        return self.record.runs / (self.run + suffix)

    def test_only_checksums_allow_original_connection_comparison(self):
        self.assertEqual(self.record.read_connection(self.run), self.connection)
        file = self.path(".snapshot.json")
        original = file.read_bytes()
        file.write_bytes(original.replace(b"COM5", b"COM7"))
        self.assertIsNone(self.record.read_connection(self.run))
        file.write_bytes(original)
        self.path(".snapshot.sha256").unlink()
        self.assertIsNone(self.record.read_connection(self.run))
        self.assertEqual(self.record.read(self.run)["events"], [{"message": "Start"}])
        self.assertIsNone(self.record.read_connection(str(uuid.uuid4())))

    def test_append_and_export_after_unlock_preserves_interruption(self):
        prior = self.record.read(self.run)
        self.assertNotIn("recoveryEvents", prior)
        entries = [{"kind": "failed", "error": "閥位不同"}, {"kind": "verified", "port": 8}]
        for entry in entries:
            self.record.record_recovery(self.run, entry)
            self.assertTrue(self.record.interrupted(self.run))
        self.record.complete()
        self.assertFalse(self.record.interrupted(self.run))
        expected = [dict(entry, runId=self.run) for entry in entries]
        self.assertEqual(self.record.read(self.run), dict(prior, recoveryEvents=expected))
        self.assertFalse(self.path(".manifest.json").exists())

    def test_mismatched_marker_and_unlocked_writes_fail_closed(self):
        with self.assertRaises(OSError):
            self.record.record_recovery(str(uuid.uuid4()), {})
        with self.assertRaises(ValueError):
            self.record.record_recovery(self.run, {"runId": str(uuid.uuid4())})
        with self.assertRaises(ValueError):
            self.record.record_recovery("../folder", {})
        self.record.release()
        with self.assertRaises(OSError):
            self.record.record_recovery(self.run, {})
        self.assertTrue(self.record.interrupted(self.run))
        self.assertFalse(self.path(".recovery.jsonl").exists())

    def test_fsync_failure_preserves_latch(self):
        with patch("run_record.os.fsync", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.record.record_recovery(self.run, {"kind": "verified"})
        self.assertTrue(self.record.interrupted(self.run))

    def test_corrupt_and_partial_recovery_events_do_not_hide_other_attempts(self):
        for i in range(3):
            self.record.record_recovery(self.run, {"attempt": i})
        file = self.path(".recovery.jsonl")
        file.write_bytes(file.read_bytes().replace(b'"attempt": 1', b'"attempt": 9')[:-2])
        self.record.record_recovery(self.run, {"attempt": 3})
        result = self.record.read(self.run)
        self.assertEqual([e["attempt"] for e in result["recoveryEvents"]], [0, 3])
        self.assertTrue(result["recoveryEventsDamaged"])
        self.assertEqual(result["archiveState"], "incomplete")
        self.assertEqual(result["events"], [{"message": "Start"}])

    def test_restart_allows_historical_evidence_but_no_live_state(self):
        allowed = {"stopAttempted": True, "stopAcknowledged": False, "stopError": "unavailable",
                   "stopRequestedAt": "T1", "stopResultAt": "T2", "faultDevice": "valve",
                   "interruptedPort": 5, "interruptedMotion": "aspirate", "phase": "preparation",
                   "lastCompletedStepId": "previous", "stepId": "a", "pumpPositionUl": 2, "valvePort": 5}
        summary = dict(allowed, state="fault", checkpoint={"stepId": "confirmed"}, recoveryRequired=False,
                       physicalStopConfirmed=True, projectSnapshot={}, motion="aspirate")
        with self.path(".jsonl").open("ab") as log:
            for i in range(30):
                log.write(encoded({"message": str(i), "label": "x" * 10000}))
            log.write(encoded({"message": "Lost", "interrupted": True, "summary": summary}))
        self.path(".snapshot.json").unlink()
        result = self.record.read_interruption(self.run)
        self.assertTrue(result.pop("eventsTruncated"))
        events = result.pop("events")
        self.assertEqual(len(events), 20)
        self.assertEqual(events[-1], {"message": "Lost"})
        self.assertEqual(result, allowed)

    def test_torn_log_and_unsealed_completion_do_not_reinstate_success(self):
        with self.path(".jsonl").open("ab") as log:
            log.write(encoded({"message": "Complete", "summary": {"state": "completed"}}))
            log.write(b'{"message":"pending"}')
        result = self.record.read_interruption(self.run)
        self.assertEqual(result, {"events": [{"message": "Start"}], "eventsTruncated": True})
        self.record.complete()
        self.assertEqual(self.record.read_interruption(self.run), {})
