"""Regression checks against the real state machine and simulated positions."""
from copy import deepcopy
import tempfile
import unittest
from unittest.mock import patch
import uuid

import executor
from modbus import ModbusError
from run_record import RunRecord
from test_executor import ACK, ClockRunner, FakeClock, FakeDriver, project


class InterruptedRunTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = tmp.name
        self.clock = FakeClock()
        self.driver = FakeDriver(self.clock)
        self.runner = ClockRunner(lambda _: self.driver, self.clock)
        self.runner.record = RunRecord(self.root)
        self.job = project()
        self.config = self.job["hardware"]

    def finish(self):
        self.runner.start(self.job, ACK)
        self.runner.thread.join(3)
        self.assertFalse(self.runner.thread.is_alive())
        return self.runner.snapshot()

    def interrupt(self):
        self.driver.on_move = lambda *_: self.runner.stop()
        stopped = self.finish()
        self.assertEqual(stopped["state"], "stopped")
        self.assertEqual(self.driver.stop_calls, 1)
        self.driver.pump = (0, 0)
        return stopped

    def restart(self):
        return executor.Runner(lambda _: self.driver, storage=self.root)

    def test_reset_during_pulse_does_not_count_an_entire_dose(self):
        self.job["steps"][0].update(volumeUl=100, transitionUl=20, pulseVolumeUl=1)
        def reset(target, rate, driver):
            if target == 119:
                driver.pump = (0, 0)
        self.driver.on_move = reset
        result = self.finish()
        self.assertEqual(result["state"], "fault")
        self.assertEqual(result["faultDevice"], "pump")
        self.assertEqual(result["formalVolumeUl"], 0)
        self.assertEqual(result["displacedVolumeUl"], 0)
        self.assertEqual(result["interruptedMotion"], "dispense")
        self.assertEqual(result["interruptedPort"], 1)
        self.assertEqual(self.driver.stop_calls, 1)
        self.assertEqual(len(self.driver.moves), 2)

    def test_reversing_position_keeps_last_valid_estimate(self):
        self.job["steps"][0]["flowUlMin"] = 120
        sequence = iter([3, 4])
        def reverse(device, driver):
            if device == "pump" and len(driver.moves) == 2:
                driver.pump = (next(sequence), 0)
        self.driver.on_state = reverse
        status = self.finish()
        self.assertEqual(status["state"], "fault")
        self.assertEqual(status["pumpPositionUl"], 4)
        self.assertEqual(status["displacedVolumeUl"], 1)
        self.assertEqual(status["formalVolumeUl"], 1)
        self.assertEqual(self.driver.stop_calls, 1)

    def test_incorrect_valve_at_end_of_stroke_never_commits_full_dose(self):
        self.job["steps"][0]["flowUlMin"] = 60
        def misroute(target, rate, driver):
            if target == 0:
                driver.valve = (8, 8)
        self.driver.on_move = misroute
        status = self.finish()
        self.assertEqual(status["faultDevice"], "valve")
        self.assertEqual(status["formalVolumeUl"], 0)
        self.assertIsNone(status["lastDispense"])

    def test_manual_stop_and_restart_preserve_history_without_live_route(self):
        status = self.interrupt()
        fresh = self.restart().snapshot()
        for key in ("runId", "stopRequestedAt", "stopResultAt", "interruptedMotion",
                    "interruptedPort", "stopAcknowledged", "pumpPositionUl", "valvePort"):
            self.assertIsNotNone(status[key])
            self.assertEqual(fresh[key], status[key])
        self.assertTrue(fresh["restarted"])
        self.assertTrue(fresh["recoveryRequired"])
        self.assertIsNone(fresh["motion"])
        self.assertIsNone(fresh["pumpAgeSeconds"])
        self.assertNotIn("projectSnapshot", fresh)
        self.assertFalse(fresh["physicalStopConfirmed"])

    def test_stop_rejected_before_write_is_preserved_after_restart(self):
        self.driver.stop_error = ModbusError("USB adapter not found")
        self.interrupt()
        status = self.restart().snapshot()
        self.assertTrue(status["stopWritePrevented"])
        self.assertFalse(status["stopAcknowledged"])
        self.assertEqual(status["stopError"], "USB adapter not found")

    def test_no_motion_at_checkpoint_does_not_claim_a_stop_write(self):
        self.job["steps"].insert(0, {"id": "wait", "type": "checkpoint", "label": "Check"})
        self.runner.on_wait = lambda _, r: r.stop() if r.status.get("checkpoint") else None
        status = self.finish()
        self.assertTrue(status["recoveryRequired"])
        self.assertFalse(status["stopAttempted"])
        self.assertIsNone(status["stopAcknowledged"])
        self.assertEqual(self.driver.commands, [])

    def test_missing_pair_and_changed_com_require_new_verification_and_audit(self):
        self.config["usbPairing"] = {"pump": self.config["pump"], "valve": self.config["valve"]}
        stopped = self.interrupt()
        fresh = self.restart()
        commands = self.driver.commands.copy()
        bindings = deepcopy(self.config)
        del bindings["usbPairing"]
        with self.assertRaisesRegex(executor.ExecutionError, "Pair both"):
            fresh.recover(bindings, "isolated", True, connection_confirmed=True)
        changed = deepcopy(self.config)
        changed["pump"]["port"] = "COM12"
        with self.assertRaisesRegex(executor.ExecutionError, "Connections changed"):
            fresh.recover(changed, "isolated", True)
        self.assertTrue(fresh.record.marker.exists())
        result = fresh.recover(changed, "isolated", True, connection_confirmed=True)
        self.assertEqual(result["state"], "idle")
        self.assertEqual(self.driver.commands, commands)
        archive = fresh.archive(stopped["runId"])
        self.assertEqual(archive["archiveState"], "incomplete")
        self.assertEqual(archive["summary"]["state"], "stopped")
        self.assertEqual([e["kind"] for e in archive["recoveryEvents"]],
                         ["recovery_failed", "recovery_failed", "recovery_verified"])
        self.assertTrue(archive["recoveryEvents"][-1]["changeConfirmed"])

    def test_stale_marker_is_not_cleared_by_a_different_instance(self):
        self.interrupt()
        fresh = self.restart()
        marker = fresh.record.marker
        other = str(uuid.uuid4())
        marker.write_text(other, encoding="ascii")
        reads = len(self.driver.reads)
        with self.assertRaisesRegex(executor.ExecutionError, "interrupted run has changed"):
            fresh.recover(self.config, "isolated", True)
        self.assertEqual(marker.read_text(encoding="ascii"), other)
        self.assertEqual(len(self.driver.reads), reads)

    def test_failed_recovery_write_does_not_unlock(self):
        self.interrupt()
        with patch.object(self.runner.record, "record_recovery", side_effect=OSError("disk full")):
            with self.assertRaisesRegex(executor.ExecutionError, "storage"):
                self.runner.recover(self.config, "isolated", True)
        self.assertTrue(self.runner.record.marker.exists())
        self.assertTrue(self.runner.snapshot()["recoveryRequired"])

    def test_killed_after_logging_intent_is_never_reported_as_a_readback(self):
        record = self.runner.record
        rid = str(uuid.uuid4())
        record.acquire()
        try:
            record.prepare({"runId": rid, "projectSnapshot": self.job})
            record.begin(rid)
            record.append({"kind": "motion_intent", "motion": "select", "portId": 3})
        finally:
            record.release()
        status = self.restart().snapshot()
        self.assertEqual(status["lastPlannedMotion"], "select")
        self.assertEqual(status["lastPlannedPort"], 3)
        self.assertNotIn("valvePort", status)
        self.assertIsNone(status["motion"])
        self.assertTrue(status["recoveryRequired"])
