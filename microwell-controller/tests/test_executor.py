"""Executor regression tests use modeled positions and a virtual clock only."""
from copy import deepcopy
import threading
import unittest
from unittest.mock import patch

import executor
from modbus import ModbusError


ACK = {"routing": True, "primed": True, "pulsed": True}


def project():
    return {
        "format": "microwell-workflow", "version": 1, "name": "實機流程測試",
        "hardware": {
            "pumpModel": "HC-ZS-2-250-A-P2-1-4-R",
            "valveModel": "HC-JYF-X1-1.6-8-4-R",
            "capacityUl": 250, "usableCapacityUl": 250,
            "pump": {"port": "COM5", "address": 128, "baudrate": 9600},
            "valve": {"port": "COM6", "address": 128, "baudrate": 9600},
        },
        "ports": [
            {"id": 1, "name": "晶片", "role": "chip"},
            *[{"id": i, "name": f"試劑 {i-1}", "role": "reagent"} for i in range(2, 7)],
            {"id": 7, "name": "Wash buffer", "role": "wash"},
            {"id": 8, "name": "廢液", "role": "waste"},
        ],
        "steps": [{
            "id": "infuse-1", "type": "infuse", "sourcePort": 2, "chipPort": 1,
            "volumeUl": 4, "transitionUl": 1, "flowUlMin": 10,
            "pulseVolumeUl": 2, "aspirateFlowUlMin": 120,
            "conditioningUl": 0, "conditioningCycles": 0, "wastePort": 8,
        }],
    }


class FakeClock:
    def __init__(self):
        self.value = 100.0

    def __call__(self):
        return self.value

    def advance(self, seconds):
        self.value += max(0, seconds)


class FakeDriver:
    def __init__(self, clock):
        self.clock = clock
        self.runner = None
        self.pump = (0, 0)
        self.valve = (1, 1)
        self.commands = []
        self.moves = []
        self.reads = []
        self.stop_calls = 0
        self.identify_error = None
        self.on_state = None
        self.on_move = None
        self.on_select = None
        self.stop_error = None
        self.stop_ack = True
        self.extra_pulse_time = 0

    def identify(self):
        if self.identify_error:
            raise self.identify_error

    def state(self, device):
        self.reads.append(device)
        if self.on_state:
            self.on_state(device, self)
        return self.pump if device == "pump" else self.valve

    def select(self, port, check_cancel=None):
        if check_cancel:
            check_cancel()
        self.commands.append(("select", port))
        self.valve = (port, port)
        if self.on_select:
            self.on_select(port, self)

    def move(self, target, rate, check_cancel=None):
        if check_cancel:
            check_cancel()
        before = self.pump[0]
        start = self.clock()
        self.commands.append(("move", target, rate))
        self.moves.append({"from": before, "target": target, "rate": rate, "start": start})
        duration = abs(target - before) * 60 / rate
        if target < before and rate == 60:
            duration += self.extra_pulse_time
        self.clock.advance(duration)
        self.pump = (target, target)
        if self.on_move:
            self.on_move(target, rate, self)

    def stop(self):
        self.commands.append(("stop",))
        self.stop_calls += 1
        if self.stop_error:
            raise self.stop_error
        return {"command_acknowledged": self.stop_ack}


class ClockRunner(executor.Runner):
    """Advance a clock in place of every timed wait; do not sleep in tests."""
    def __init__(self, driver_factory, clock):
        super().__init__(driver_factory=driver_factory, clock=clock)
        self.on_wait = None

    def wait(self, seconds):
        self.check_cancel()
        self.clock.advance(seconds)
        if self.on_wait:
            self.on_wait(seconds, self)
        self.check_cancel()


class ExecutorTests(unittest.TestCase):
    def make_runner(self):
        clock = FakeClock()
        driver = FakeDriver(clock)
        runner = ClockRunner(lambda _: driver, clock)
        driver.runner = runner
        return runner, driver, clock

    def finish(self, runner, candidate=None):
        runner.start(candidate or project(), ACK)
        runner.thread.join(2)
        self.assertFalse(runner.thread.is_alive(), "virtual-clock run must terminate")
        return runner.snapshot()

    def test_exact_pulse_volume_final_hold_and_no_refill_within_one_dose(self):
        runner, driver, _ = self.make_runner()
        result = self.finish(runner)
        self.assertEqual(result["state"], "completed")
        self.assertEqual(result["formalVolumeUl"], 4)
        self.assertEqual(result["displacedVolumeUl"], 1)
        self.assertEqual(result["pumpPositionUl"], 0)
        self.assertFalse(result["physicalStopConfirmed"])
        self.assertEqual(driver.commands, [
            ("select", 2), ("move", 5, 120), ("select", 1),
            ("move", 3, 60), ("move", 1, 60), ("move", 0, 60),
        ])
        self.assertEqual(driver.stop_calls, 0)
        pulses = driver.moves[1:]
        self.assertEqual([move["from"] - move["target"] for move in pulses], [2, 2, 1])
        self.assertAlmostEqual(pulses[1]["start"] - pulses[0]["start"], 12)
        self.assertAlmostEqual(pulses[2]["start"] - pulses[1]["start"], 12)
        periods = [event for event in result["events"] if event["message"] == "Pulse cycle completed"]
        self.assertEqual([event["commandedVolumeUl"] for event in periods], [2, 2, 1])
        for event, expected in zip(periods, [12, 12, 6]):
            self.assertAlmostEqual(event["elapsedCycleSeconds"], expected)
        self.assertAlmostEqual(result["elapsedSeconds"] - (pulses[0]["start"] - runner.started), 30)

    def test_late_cycles_start_from_now_without_catch_up_or_extra_dose(self):
        runner, driver, _ = self.make_runner()
        driver.extra_pulse_time = 3
        candidate = project()
        candidate["steps"][0].update(volumeUl=2, transitionUl=0, pulseVolumeUl=1, flowUlMin=30)
        result = self.finish(runner, candidate)
        self.assertEqual(result["state"], "completed")
        self.assertEqual(result["formalVolumeUl"], 2)
        pulses = driver.moves[1:]
        self.assertEqual(len(pulses), 2)
        self.assertGreater(pulses[1]["start"] - pulses[0]["start"], 4)
        late = [event for event in result["events"] if "latenessSeconds" in event]
        self.assertEqual(len(late), 2)
        self.assertTrue(all(event["latenessSeconds"] > 2 for event in late))
        self.assertEqual([move["target"] for move in pulses], [1, 0])

    def test_continuous_60_and_120_do_not_expand_into_pulses(self):
        for rate in (60, 120):
            with self.subTest(rate=rate):
                runner, driver, _ = self.make_runner()
                candidate = project()
                candidate["steps"][0]["flowUlMin"] = rate
                result = self.finish(runner, candidate)
                self.assertEqual(result["state"], "completed")
                self.assertEqual([command for command in driver.commands if command[0] == "move"],
                                 [("move", 5, 120), ("move", 0, rate)])
                self.assertEqual(result["formalVolumeUl"], 4)
                self.assertEqual(result["pulseIndex"], 0)

    def test_wash_and_conditioning_only_refill_between_complete_strokes(self):
        runner, driver, _ = self.make_runner()
        candidate = project()
        candidate["steps"][0].update(conditioningUl=3, conditioningCycles=1)
        candidate["steps"].insert(0, {
            "id": "wash-1", "type": "wash", "washPort": 7, "wastePort": 8,
            "volumeUl": 2, "cycles": 2, "aspirateFlowUlMin": 120, "flowUlMin": 120,
        })
        result = self.finish(runner, candidate)
        self.assertEqual(result["state"], "completed")
        self.assertEqual([move["target"] for move in driver.moves[:6]], [2, 0, 2, 0, 3, 0])
        self.assertTrue(all(move["rate"] == 120 for move in driver.moves[:6]))
        self.assertTrue(all(move["from"] == 0 for move in driver.moves if move["target"] > move["from"]))
        self.assertEqual(result["formalVolumeUl"], 4)

    def test_driver_factory_exception_becomes_fault_instead_of_stuck_preflight(self):
        def broken_factory(_):
            raise OSError("adapter initialization failed")
        runner = ClockRunner(broken_factory, FakeClock())
        result = self.finish(runner)
        self.assertEqual(result["state"], "fault")
        self.assertIn("initialization failed", result["error"])
        self.assertIsNone(result["stopAcknowledged"])

    def test_thread_start_failure_is_reported_without_claiming_preflight_is_active(self):
        runner, driver, _ = self.make_runner()
        with patch("executor.threading.Thread.start", side_effect=RuntimeError("cannot spawn")):
            with self.assertRaises(executor.ExecutionError):
                runner.start(project(), ACK)
        self.assertEqual(runner.snapshot()["state"], "fault")
        self.assertIsNone(runner.thread)
        self.assertEqual(driver.commands, [])

    def test_new_run_cannot_replace_status_while_previous_worker_is_finishing(self):
        runner, driver, _ = self.make_runner()
        entered, release = threading.Event(), threading.Event()
        original_event = runner.event
        def hold_final_event(message, **values):
            if message.startswith("Hardware run completed"):
                entered.set()
                if not release.wait(1):
                    raise AssertionError("test did not release final event")
            original_event(message, **values)
        runner.event = hold_final_event
        runner.start(project(), ACK)
        self.assertTrue(entered.wait(1))
        old_id = runner.snapshot()["runId"]
        try:
            self.assertEqual(runner.snapshot()["state"], "completed")
            with self.assertRaises(executor.ExecutionError):
                runner.start(project(), ACK)
            self.assertEqual(runner.snapshot()["runId"], old_id)
        finally:
            release.set()
            runner.thread.join(1)
        self.assertFalse(runner.thread.is_alive())
        self.assertEqual(driver.stop_calls, 0)

    def test_wrong_identity_or_nonzero_initial_position_never_writes(self):
        cases = [(executor.ExecutionError("wrong identity"), (0, 0)), (None, (5, 5)), (None, (0, 1))]
        for identity_error, position in cases:
            with self.subTest(identity_error=identity_error, position=position):
                runner, driver, _ = self.make_runner()
                driver.identify_error, driver.pump = identity_error, position
                result = self.finish(runner)
                self.assertEqual(result["state"], "fault")
                self.assertEqual(driver.commands, [])
                self.assertEqual(driver.stop_calls, 0)

    def test_cancel_arriving_during_valve_read_prevents_select_write(self):
        runner, driver, _ = self.make_runner()
        def cancel_at_read(device, _):
            if device == "valve" and runner.snapshot().get("phase") == "select":
                runner.stop()
        driver.on_state = cancel_at_read
        result = self.finish(runner)
        self.assertEqual(result["state"], "stopped")
        self.assertEqual(driver.commands, [])

    def test_cancel_arriving_during_pump_precheck_prevents_target_write(self):
        runner, driver, _ = self.make_runner()
        def cancel_at_read(device, _):
            if device == "pump" and runner.snapshot().get("phase") == "preparation":
                runner.stop()
        driver.on_state = cancel_at_read
        result = self.finish(runner)
        self.assertEqual(result["state"], "stopped")
        self.assertEqual(driver.commands, [("select", 2)])
        self.assertEqual(driver.stop_calls, 0)

    def test_cancel_in_pulse_off_sends_stop_once_and_discards_later_steps(self):
        runner, driver, _ = self.make_runner()
        def cancel_on_hold(_, current):
            if current.snapshot().get("phase") == "pulse_off":
                current.stop()
                current.stop()
        runner.on_wait = cancel_on_hold
        candidate = project()
        next_step = deepcopy(candidate["steps"][0])
        next_step.update(id="infuse-2", sourcePort=3)
        candidate["steps"].append(next_step)
        result = self.finish(runner, candidate)
        self.assertEqual(result["state"], "stopped")
        self.assertEqual(driver.stop_calls, 1)
        self.assertEqual([move["target"] for move in driver.moves], [5, 3])
        self.assertEqual(driver.commands[-1], ("stop",))
        self.assertTrue(result["stopAcknowledged"])
        self.assertFalse(result["physicalStopConfirmed"])
        runner.stop()
        self.assertEqual(driver.stop_calls, 1)

    def test_cancel_in_final_wait_cannot_be_overwritten_by_completed(self):
        runner, driver, _ = self.make_runner()
        candidate = project()
        candidate["steps"] = [{"id": "wait-1", "type": "wait", "label": "等待", "durationSec": 1}]
        runner.on_wait = lambda _, current: current.stop() if current.snapshot().get("phase") == "wait" else None
        result = self.finish(runner, candidate)
        self.assertEqual(result["state"], "stopped")
        self.assertEqual(driver.commands, [])

    def test_lost_move_ack_never_retries_or_continues_after_one_stop(self):
        runner, driver, _ = self.make_runner()
        def lost_ack(*_):
            raise ModbusError("lost move ACK", command_may_have_executed=True)
        driver.on_move = lost_ack
        result = self.finish(runner)
        self.assertEqual(result["state"], "fault")
        self.assertIn("lost move ACK", result["error"])
        self.assertEqual(driver.commands, [("select", 2), ("move", 5, 120), ("stop",)])
        self.assertEqual(driver.stop_calls, 1)
        self.assertFalse(result["physicalStopConfirmed"])

    def test_lost_valve_ack_after_aspiration_does_not_repeat_select_or_dispense(self):
        runner, driver, _ = self.make_runner()
        def lost_chip_select(port, _):
            if port == 1:
                raise ModbusError("lost valve ACK", command_may_have_executed=True)
        driver.on_select = lost_chip_select
        result = self.finish(runner)
        self.assertEqual(result["state"], "fault")
        self.assertEqual(driver.commands, [("select", 2), ("move", 5, 120), ("select", 1), ("stop",)])
        self.assertEqual(driver.stop_calls, 1)

    def test_readback_failure_after_movement_stops_once_without_further_motion(self):
        runner, driver, _ = self.make_runner()
        def unplug_on_read(device, _):
            if device == "pump" and len(driver.moves) == 2:
                raise ModbusError("readback disconnected")
        driver.on_state = unplug_on_read
        result = self.finish(runner)
        self.assertEqual(result["state"], "fault")
        self.assertIn("disconnected", result["error"])
        self.assertEqual([move["target"] for move in driver.moves], [5, 3])
        self.assertEqual(driver.stop_calls, 1)
        self.assertEqual(driver.commands[-1], ("stop",))

    def test_failed_stop_ack_is_never_retried_or_reported_as_physical_stop(self):
        for failure in (ModbusError("lost STOP ACK", command_may_have_executed=True), None):
            with self.subTest(exception=failure):
                runner, driver, _ = self.make_runner()
                driver.stop_error, driver.stop_ack = failure, False
                driver.on_move = lambda *_: runner.stop()
                result = self.finish(runner)
                self.assertEqual(result["state"], "stopped")
                self.assertEqual(driver.stop_calls, 1)
                self.assertFalse(result["stopAcknowledged"])
                self.assertFalse(result["physicalStopConfirmed"])
                self.assertFalse(any("was acknowledged" in event["message"] for event in result["events"]))
                self.assertEqual(driver.commands[-1], ("stop",))

    def test_shutdown_sets_cancel_joins_worker_and_does_not_resume(self):
        runner, driver, _ = self.make_runner()
        entered, release = threading.Event(), threading.Event()
        def block_motion(*_):
            entered.set()
            if not release.wait(1):
                raise AssertionError("test did not release pending movement")
        driver.on_move = block_motion
        runner.start(project(), ACK)
        self.assertTrue(entered.wait(1))
        pending = runner.shutdown(timeout=0)
        self.assertEqual(pending["state"], "stopping")
        self.assertFalse(pending["physicalStopConfirmed"])
        release.set()
        result = runner.shutdown(timeout=1)
        self.assertFalse(runner.thread.is_alive())
        self.assertEqual(result["state"], "stopped")
        self.assertEqual(driver.stop_calls, 1)
        self.assertEqual(len(driver.moves), 1)


class ValidationTests(unittest.TestCase):
    def test_preflight_rejects_fractional_register_units_and_unsupported_rates(self):
        invalid = [
            ("volumeUl", 1.5), ("transitionUl", 0.5), ("pulseVolumeUl", 1.5),
            ("pulseVolumeUl", 0), ("flowUlMin", 0.99), ("flowUlMin", 90),
            ("flowUlMin", 121), ("aspirateFlowUlMin", 90),
            ("volumeUl", True), ("volumeUl", float("nan")), ("flowUlMin", float("inf")),
            ("volumeUl", 10**1000),
        ]
        for field, value in invalid:
            with self.subTest(field=field, value=value):
                candidate = project()
                candidate["steps"][0][field] = value
                with self.assertRaises(ValueError):
                    executor.validate_project(candidate, ACK)

        candidate = project()
        candidate["version"] = True
        with self.assertRaises(ValueError):
            executor.validate_project(candidate, ACK)

    def test_exact_capacity_and_low_average_range_pass_but_overfill_does_not_split(self):
        candidate = project()
        candidate["steps"][0].update(volumeUl=249, transitionUl=1)
        for rate in (1, 10, 59.999, 60, 120):
            candidate["steps"][0]["flowUlMin"] = rate
            result = executor.validate_project(candidate, ACK)
            self.assertEqual(result["steps"][0]["flowUlMin"], rate)
        candidate["steps"][0]["volumeUl"] = 250
        with self.assertRaisesRegex(ValueError, "Refilling within a step is not supported"):
            executor.validate_project(candidate, ACK)
        opened = []
        runner = executor.Runner(lambda _: opened.append(True))
        with self.assertRaises(ValueError):
            runner.start(candidate, ACK)
        self.assertEqual(opened, [])
        self.assertEqual(runner.snapshot()["state"], "idle")

    def test_routing_and_shared_bus_mismatch_fail_before_device_access(self):
        candidate = project()
        candidate["steps"][0]["chipPort"] = 8
        with self.assertRaises(ValueError):
            executor.validate_project(candidate, ACK)
        candidate = project()
        candidate["hardware"]["valve"]["port"] = "com5"
        with self.assertRaisesRegex(ValueError, "different addresses"):
            executor.validate_project(candidate, ACK)
        candidate["hardware"]["valve"]["address"] = 129
        self.assertEqual(executor.validate_project(candidate, ACK)["hardware"]["valve"]["address"], 129)

    def test_validated_snapshot_does_not_share_mutable_project_data(self):
        original = project()
        saved = executor.validate_project(original, ACK)
        original["ports"][1]["name"] = "later edit"
        self.assertEqual(saved["ports"][1]["name"], "試劑 1")


class RecordingBus:
    def __init__(self, writes, *, identity=None):
        self.writes = writes
        self.identity = identity if identity is not None else [128, 4, 0x0200, 1, 0]

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def write_register(self, register, value):
        self.writes.append((register, value))

    def read_registers(self, register, count):
        if register == 0x001B and count == 5:
            return self.identity
        raise AssertionError("unexpected read")


class SerialDriverTests(unittest.TestCase):
    def test_rate_encoding_and_absolute_target_are_integer_and_not_rounded(self):
        driver = executor.SerialDriver(project()["hardware"])
        writes = []
        def matching_bus(device):
            kind = 0x0200 if device == "pump" else 8
            return RecordingBus(writes, identity=[128, 4, kind, 1, 0])
        with patch.object(driver, "client", side_effect=matching_bus):
            driver.move(5, 60)
            driver.move(0, 120)
            driver.select(2)
            self.assertEqual(writes, [(0x0007, 1), (0x0004, 5), (0x0007, 2), (0x0004, 0), (0x0002, 2)])
            for target in (-1, 0.5, 251):
                with self.assertRaises(ValueError):
                    driver.move(target, 60)
            with self.assertRaises(ValueError):
                driver.select(2.5)
        self.assertEqual(len(writes), 5)

    def test_cancel_after_speed_ack_prevents_separate_target_write(self):
        driver = executor.SerialDriver(project()["hardware"])
        writes, checks = [], []
        def check():
            checks.append(True)
            if len(checks) == 2:
                raise executor.Cancelled("requested during speed ACK")
        with patch.object(driver, "client", return_value=RecordingBus(writes)):
            with self.assertRaises(executor.Cancelled):
                driver.move(5, 60, check_cancel=check)
        self.assertEqual(writes, [(0x0007, 1)])

    def test_cancel_after_open_prevents_valve_write(self):
        driver = executor.SerialDriver(project()["hardware"])
        writes = []
        def cancelled():
            raise executor.Cancelled("requested during serial open")
        with patch.object(driver, "client", return_value=RecordingBus(writes, identity=[128, 4, 8, 1, 0])):
            with self.assertRaises(executor.Cancelled):
                driver.select(2, check_cancel=cancelled)
        self.assertEqual(writes, [])

    def test_wrong_pump_identity_fails_using_read_only_transactions(self):
        driver = executor.SerialDriver(project()["hardware"])
        writes = []
        with patch.object(driver, "client", return_value=RecordingBus(writes, identity=[128, 4, 8, 0x0600, 0])):
            with self.assertRaisesRegex(executor.ExecutionError, "type"):
                driver.identify()
        self.assertEqual(writes, [])

    def test_swapped_adapter_between_read_and_write_never_moves(self):
        driver = executor.SerialDriver(project()["hardware"])
        writes = []
        with patch.object(driver, "client", return_value=RecordingBus(writes, identity=[128, 4, 8, 1, 0])):
            with self.assertRaisesRegex(executor.ExecutionError, "type"):
                driver.move(5, 60)
        with patch.object(driver, "client", return_value=RecordingBus(writes)):
            with self.assertRaisesRegex(executor.ExecutionError, "type"):
                driver.select(2)
        self.assertEqual(writes, [])


if __name__ == "__main__":
    unittest.main()
