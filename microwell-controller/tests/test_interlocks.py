"""Fault injection against the real runner. No physical devices or wall-clock waits."""
from pathlib import Path
import tempfile
import unittest
import json
from unittest.mock import patch

import executor
from modbus import ModbusError
from run_record import RunRecord
from test_executor import ACK, ClockRunner, FakeClock, FakeDriver, project


class InterlockTests(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.driver = FakeDriver(self.clock)
        self.runner = ClockRunner(lambda _: self.driver, self.clock)
        self.candidate = project()
        self.candidate["steps"][0].update(volumeUl=100, transitionUl=20, pulseVolumeUl=1)

    def finish(self):
        self.runner.start(self.candidate, ACK)
        self.runner.thread.join(3)
        self.assertFalse(self.runner.thread.is_alive())
        return self.runner.snapshot()

    def assert_interrupted(self, status, moves):
        self.assertEqual(status["state"], "fault")
        self.assertTrue(status["recoveryRequired"])
        self.assertFalse(status["physicalStopConfirmed"])
        self.assertEqual(len(self.driver.moves), moves)
        self.assertEqual(self.driver.stop_calls, 1)
        with self.assertRaises(executor.ExecutionError):
            self.runner.start(self.candidate, ACK)

    def test_valve_only_disconnect_during_pulses(self):
        def unplug(device, driver):
            if device == "valve" and len(driver.moves) >= 2:
                raise ModbusError("valve unplugged")
        self.driver.on_state = unplug
        status = self.finish()
        self.assert_interrupted(status, 2)
        self.assertTrue(status["stopAcknowledged"])
        self.assertEqual(status["faultDevice"], "valve")
        self.assertIn("valve unplugged", status["error"])
        self.assertIsNotNone(status["valveAgeSeconds"])

    def test_unexpected_port_during_last_continuous_stroke(self):
        self.candidate["steps"][0]["flowUlMin"] = 60
        def change_valve(target, rate, driver):
            if target == 0:
                driver.valve = (8, 8)
        self.driver.on_move = change_valve
        status = self.finish()
        self.assert_interrupted(status, 2)
        self.assertEqual(status["valvePort"], 8)
        self.assertEqual(status["faultDevice"], "valve")

    def test_both_devices_disconnect_without_stop_ack(self):
        def lose_hub(device, driver):
            if len(driver.moves) >= 2:
                raise ModbusError("Hub disconnected")
        self.driver.on_state = lose_hub
        self.driver.stop_error = ModbusError("pump unavailable")
        status = self.finish()
        self.assert_interrupted(status, 2)
        self.assertFalse(status["stopAcknowledged"])

    def test_valve_lost_during_interpulse_hold_prevents_next_target(self):
        def disconnect(seconds, runner):
            if runner.status["phase"] == "pulse_off":
                self.driver.valve = (1, 8)
        self.runner.on_wait = disconnect
        self.assert_interrupted(self.finish(), 2)

    def test_valve_lost_before_first_move_does_not_write_pump_target(self):
        def disconnect(device, driver):
            if device == "valve" and self.runner.status.get("phase") == "preparation":
                raise ModbusError("unplugged before aspiration")
        self.driver.on_state = disconnect
        result = self.finish()
        self.assertEqual(result["state"], "fault")
        self.assertEqual(self.driver.moves, [])
        self.assertFalse(result["physicalStopConfirmed"])

    def test_normal_pulses_and_wait_have_fresh_readings(self):
        self.candidate["steps"].append({"type": "wait", "durationSec": 20, "id": "rest"})
        result = self.finish()
        self.assertEqual(result["state"], "completed")
        self.assertFalse(result["recoveryRequired"])
        self.assertEqual(len(self.driver.moves), 121)
        self.assertGreater(self.driver.reads.count("valve"), 120)
        self.assertEqual(result["formalVolumeUl"], 100)
        for key in ("valveAgeSeconds", "pumpAgeSeconds"):
            self.assertLessEqual(result[key], 0.51)
        self.clock.advance(12)
        self.assertGreaterEqual(self.runner.snapshot()["pumpAgeSeconds"], 12)

    def test_wait_alone_monitors_pump(self):
        self.candidate["steps"] = [{"type": "wait", "durationSec": 1800, "id": "rest"}]
        self.runner.on_wait = lambda *_: setattr(self.driver, "pump", (0, 1)) if self.runner.status["phase"] == "wait" else None
        status = self.finish()
        self.assertEqual(status["state"], "fault")
        self.assertLess(status["elapsedSeconds"], 2)
        self.assertEqual(self.driver.commands, [])

    def test_sleep_detected_during_hold_disarms_worker(self):
        with patch("executor.PowerGuard") as power:
            power.return_value.start.return_value = True
            def suspend(seconds, runner):
                if runner.status["phase"] == "pulse_off":
                    power.return_value.check.side_effect = RuntimeError("Wake detected")
            self.runner.on_wait = suspend
            result = self.finish()
            self.assert_interrupted(result, 2)
            self.assertIn("Wake detected", result["error"])
            power.return_value.close.assert_called_once()
            self.assertFalse(result["sleepProtected"])

    def test_recovery_after_cancellation_does_not_move_or_resume(self):
        self.driver.on_move = lambda *_: self.runner.stop()
        status = self.finish()
        self.assertTrue(status["recoveryRequired"])
        previous = self.driver.commands.copy()
        config = self.candidate["hardware"]
        with self.assertRaisesRegex(ValueError, "physical stop"):
            self.runner.recover(config, "isolated", False)
        with self.assertRaisesRegex(executor.ExecutionError, "0 µL"):
            self.runner.recover(config, "isolated", True)
        self.driver.pump = (0, 0)
        self.driver.valve = (1, 8)
        with self.assertRaisesRegex(executor.ExecutionError, "valve"):
            self.runner.recover(config, "isolated", True)
        self.assertTrue(self.runner.snapshot()["recoveryRequired"])
        self.driver.valve = (8, 8)
        result = self.runner.recover(config, "isolated", True)
        self.assertEqual(result["state"], "idle")
        self.assertFalse(result["recoveryRequired"])
        self.assertFalse(result["physicalStopConfirmed"])
        self.assertEqual(self.driver.commands, previous)
        self.driver.on_move = None
        self.assertEqual(self.finish()["state"], "completed")

    def test_disk_marker_survives_restart_and_retains_fault_record(self):
        with tempfile.TemporaryDirectory() as root:
            self.runner.record = RunRecord(root)
            self.driver.on_move = lambda *_: self.runner.stop()
            status = self.finish()
            self.assertTrue(self.runner.record.marker.exists())
            logfile = Path(root, "runs", status["runId"] + ".jsonl")
            entries = [json.loads(s) for s in logfile.read_text(encoding="utf-8").splitlines()]
            self.assertTrue(entries[-1]["interrupted"])
            fresh = executor.Runner(lambda _: self.driver, storage=root)
            self.assertTrue(fresh.snapshot()["recoveryRequired"])
            with self.assertRaises(executor.ExecutionError):
                fresh.start(self.candidate, ACK)
            self.driver.pump = (0, 0)
            fresh.recover(self.candidate["hardware"], "isolated", True)
            self.assertFalse(self.runner.record.marker.exists())
            self.assertTrue(logfile.is_file())
            self.assertEqual(executor.Runner(storage=root).snapshot()["state"], "idle")

    def test_live_record_cannot_be_cleared_by_another_instance(self):
        with tempfile.TemporaryDirectory() as root:
            live = RunRecord(root)
            live.acquire()
            try:
                live.begin("unit-test-run")
                other = executor.Runner(lambda _: self.driver, storage=root)
                with self.assertRaises(executor.ExecutionError):
                    other.recover(self.candidate["hardware"], "isolated", True)
                self.assertTrue(live.marker.exists())
                self.assertEqual(self.driver.reads, [])
            finally:
                live.release()

    def test_successful_run_persists_more_than_one_thousand_events(self):
        with tempfile.TemporaryDirectory() as root:
            self.runner.record = RunRecord(root)
            self.candidate["steps"] = [dict(self.candidate["steps"][0], id=str(i)) for i in range(9)]
            result = self.finish()
            self.assertEqual(result["state"], "completed")
            self.assertFalse(self.runner.record.marker.exists())
            self.assertTrue(result["eventsTruncated"])
            log = Path(root, "runs", result["runId"] + ".jsonl")
            events = log.read_text(encoding="utf-8").splitlines()
            self.assertGreater(len(events), 1000)
            self.assertIn("started", json.loads(events[0])["message"])
            self.assertIn("completed", json.loads(events[-1])["message"])

    def test_marker_write_failure_keeps_commands_blocked(self):
        with tempfile.TemporaryDirectory() as root:
            self.runner.record = RunRecord(root)
            with patch.object(self.runner.record, "begin", side_effect=OSError("read-only")):
                status = self.finish()
            self.assertEqual(status["state"], "fault")
            self.assertIn("storage", status["error"])
            self.assertEqual(self.driver.commands, [])
