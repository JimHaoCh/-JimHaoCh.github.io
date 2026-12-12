"""Priming uses the production runner with a virtual clock and simulated driver."""
from http.client import HTTPConnection
import json
import threading
import unittest

import app
import executor
from modbus import ModbusError
from test_executor import ACK, ClockRunner, FakeClock, FakeDriver, project


PRIME_ACK = {"primeRouting": True, "primeZero": True, "primeWaste": True}


def priming(**changes):
    candidate = project()
    step = {"id": "prime-1", "type": "prime", "sourcePort": 2, "wastePort": 8,
            "volumeUl": 513, "strokeUl": 250, "flowUlMin": 120}
    step.update(changes)
    candidate["steps"] = [step]
    return candidate


class PrimeTests(unittest.TestCase):
    def setUp(self):
        clock = FakeClock()
        self.driver = FakeDriver(clock)
        self.opened = []

        def factory(config):
            self.opened.append(config)
            return self.driver

        self.runner = ClockRunner(factory, clock)

    def finish(self, candidate, acknowledgements=PRIME_ACK):
        self.runner.start(candidate, acknowledgements)
        self.runner.thread.join(3)
        self.assertFalse(self.runner.thread.is_alive())
        result = self.runner.snapshot()
        self.assertIsNone(result["motion"])
        self.assertIsNone(result["motionPort"])
        return result

    def reject(self, candidate, acknowledgements=PRIME_ACK):
        with self.assertRaises(ValueError):
            self.runner.start(candidate, acknowledgements)
        self.assertEqual(self.opened, [])
        self.assertEqual(self.runner.snapshot()["state"], "idle")

    def test_exact_sequence_remainder_and_no_automatic_delivery(self):
        states = []

        def observe(*_):
            s = self.runner.snapshot()
            states.append((s["phase"], s["motion"], s["motionPort"], s["primeIndex"],
                           s["primeCount"], s["primeStrokeUl"], s["primeDischargedUl"]))

        self.driver.on_move = self.driver.on_select = observe
        result = self.finish(priming())
        self.assertEqual(result["state"], "completed")
        self.assertEqual(result["primeDischargedUl"], 513)
        self.assertEqual(result["pumpPositionUl"], 0)
        self.assertEqual(result["formalVolumeUl"], 0)
        self.assertEqual(result["displacedVolumeUl"], 0)
        self.assertIn("P1", result["action"])
        commands, expected = [], []
        for index, (amount, before) in enumerate(((250, 0), (250, 250), (13, 500)), 1):
            commands.extend([("select", 2), ("move", amount, 120), ("select", 8), ("move", 0, 120)])
            for motion, port in (("select", 2), ("aspirate", 2), ("select", 8), ("dispense", 8)):
                expected.append(("prime", motion, port, index, 3, amount, before))
        self.assertEqual(self.driver.commands, commands)
        self.assertEqual(states, expected)
        events = [e for e in result["events"] if "primeDischargedUl" in e]
        self.assertEqual([(e["sourcePort"], e["portId"], e["primeStrokeUl"], e["primeDischargedUl"]) for e in events],
                         [(2, 8, 250, 250), (2, 8, 250, 500), (2, 8, 13, 513)])

    def test_reduced_capacity_exact_multiple_and_single_small_stroke(self):
        candidate = priming(sourcePort=7, volumeUl=240, strokeUl=120, flowUlMin=60)
        candidate["hardware"]["usableCapacityUl"] = 120.5
        result = self.finish(candidate)
        self.assertEqual(result["primeCount"], 2)
        self.assertEqual(self.driver.commands,
                         [("select", 7), ("move", 120, 60), ("select", 8), ("move", 0, 60)] * 2)
        result = self.finish(priming(sourcePort=6, volumeUl=1))
        self.assertEqual((result["primeCount"], result["primeDischargedUl"]), (1, 1))
        self.assertEqual(self.driver.commands[-4:], [("select", 6), ("move", 1, 120), ("select", 8), ("move", 0, 120)])

    def test_segment_limit_accepted_at_100_rejected_above(self):
        self.reject(priming(volumeUl=101, strokeUl=1))
        self.reject(priming(volumeUl=25001))
        result = self.finish(priming(volumeUl=25000))
        self.assertEqual((result["state"], result["primeCount"], result["primeDischargedUl"]),
                         ("completed", 100, 25000))
        self.assertEqual(len(self.driver.moves), 200)

    def test_reject_invalid_register_values_and_capacity_before_device_access(self):
        for key in ("strokeUl", "volumeUl", "sourcePort", "wastePort", "flowUlMin"):
            for value in (False, True, 0, -1, 2.5, "2", None, 10**400, [], float("inf"), float("nan")):
                with self.subTest(key=key, value=value):
                    self.reject(priming(**{key: value}))
        for rate in (1, 59.9, 61, 90, 121):
            self.reject(priming(flowUlMin=rate))
        for capacity in (0, True, 0.5, 120.99, 251):
            candidate = priming(volumeUl=1, strokeUl=121)
            candidate["hardware"]["usableCapacityUl"] = capacity
            self.reject(candidate)
        self.reject(priming(strokeUl=251))

    def test_no_relabeling_or_substitution_can_select_p1_or_another_outlet(self):
        for source in (1, 8, 9):
            candidate = priming(sourcePort=source)
            candidate["ports"][0]["role"] = "reagent"
            self.reject(candidate)
        candidate = priming(wastePort=1)
        candidate["ports"][0]["role"] = "waste"
        self.reject(candidate)
        for index, role in ((1, "chip"), (1, "waste"), (1, "unused"), (7, "reagent"), (7, "chip")):
            candidate = priming()
            candidate["ports"][index]["role"] = role
            self.reject(candidate)

    def test_priming_and_formal_runs_require_separate_confirmations(self):
        self.reject(priming(), ACK)
        self.reject(project(), PRIME_ACK)
        for key in PRIME_ACK:
            self.reject(priming(), {k: True for k in PRIME_ACK if k != key})
            for value in (False, 1, "yes", None):
                self.reject(priming(), {**PRIME_ACK, key: value})
        for candidate in (priming(), project()):
            self.reject(candidate, {**PRIME_ACK, **ACK})

    def test_priming_cannot_be_inlined_or_overridden_by_a_client_action_list(self):
        for index in (0, 1):
            candidate = priming()
            candidate["steps"].insert(index, project()["steps"][0])
            self.reject(candidate)
            self.reject(candidate, ACK)
        candidate = priming()
        candidate["steps"].append(priming(id="prime-2")["steps"][0])
        self.reject(candidate)
        self.reject(priming(chipPort=1))
        self.reject(priming(strokes=[999, 999]))
        self.reject(priming(id=" "))
        self.reject(priming(id="a" * 129))
        candidate = priming()
        del candidate["steps"][0]["strokeUl"]
        self.reject(candidate)

    def test_pump_must_be_at_zero_before_any_valve_command(self):
        self.driver.pump = (1, 0)
        result = self.finish(priming())
        self.assertEqual(result["state"], "fault")
        self.assertEqual(self.driver.commands, [])

    def test_stop_clears_live_route_and_counts_only_fully_confirmed_returns(self):
        statuses = []

        def cancel(target, rate, driver):
            if len(driver.moves) == 4:
                statuses.append(self.runner.stop())
                self.runner.stop()

        self.driver.on_move = cancel
        result = self.finish(priming())
        self.assertEqual(statuses[0]["state"], "stopping")
        self.assertIsNone(statuses[0]["motion"])
        self.assertIsNone(statuses[0]["motionPort"])
        self.assertEqual(result["state"], "stopped")
        self.assertEqual(result["primeDischargedUl"], 250)
        self.assertTrue(result["recoveryRequired"])
        self.assertFalse(result["physicalStopConfirmed"])
        self.assertEqual(len(self.driver.moves), 4)
        self.assertEqual(self.driver.stop_calls, 1)
        with self.assertRaises(executor.ExecutionError):
            self.runner.start(project(), ACK)

    def test_valve_disconnect_cancels_remaining_strokes_without_retry(self):
        def disconnect(device, driver):
            if device == "valve" and len(driver.moves) == 3:
                raise ModbusError("valve disconnected")

        self.driver.on_state = disconnect
        result = self.finish(priming())
        self.assertEqual(result["state"], "fault")
        self.assertEqual(result["faultDevice"], "valve")
        self.assertTrue(result["recoveryRequired"])
        self.assertEqual(result["primeDischargedUl"], 250)
        self.assertEqual([move["target"] for move in self.driver.moves], [250, 0, 250])
        self.assertEqual(self.driver.stop_calls, 1)

    def test_motion_identifies_wash_conditioning_and_delivery_but_not_waiting(self):
        candidate = project()
        candidate["steps"][0].update(conditioningUl=2, conditioningCycles=1)
        candidate["steps"].insert(0, {"id": "wash", "type": "wash", "washPort": 7, "wastePort": 8,
                                      "volumeUl": 10, "aspirateFlowUlMin": 60, "flowUlMin": 60, "cycles": 1})
        candidate["steps"].append({"id": "rest", "type": "wait", "durationSec": 1})
        moving, resting = [], []

        def observe(*_):
            s = self.runner.snapshot()
            moving.append((s["motion"], s["motionPort"]))

        def check_hold(seconds, runner):
            s = runner.snapshot()
            if s["phase"] in ("pulse_off", "wait"):
                resting.append((s["motion"], s["motionPort"]))

        self.driver.on_move = observe
        self.runner.on_wait = check_hold
        result = self.finish(candidate, ACK)
        self.assertEqual(result["state"], "completed")
        self.assertNotIn("primeIndex", result)
        self.assertEqual(moving, [("aspirate", 7), ("dispense", 8), ("aspirate", 2),
                                  ("dispense", 8), ("aspirate", 2)] + [("dispense", 1)] * 3)
        self.assertEqual(set(resting), {(None, None)})

    def test_local_run_endpoint_accepts_only_the_dedicated_priming_approval(self):
        with app.LocalServer(0, runner=self.runner) as server:
            worker = threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True)
            worker.start()
            try:
                for ack, status in ((ACK, 400), (PRIME_ACK, 200)):
                    conn = HTTPConnection("127.0.0.1", server.server_port, timeout=3)
                    try:
                        body = {"wiring": "isolated", "project": priming(), "acknowledgements": ack}
                        conn.request("POST", "/api/run", json.dumps(body), {"Origin": server.origin,
                                     "X-Microwell-Token": server.token, "Content-Type": "application/json"})
                        response = conn.getresponse()
                        data = json.loads(response.read())
                        self.assertEqual(response.status, status)
                        if status == 400:
                            self.assertEqual(self.opened, [])
                        else:
                            self.assertEqual(data["projectSnapshot"], body["project"])
                            self.assertEqual(data["primeCount"], 3)
                    finally:
                        conn.close()
                self.runner.thread.join(3)
                self.assertEqual(self.runner.snapshot()["primeDischargedUl"], 513)
            finally:
                server.shutdown()
                worker.join(3)
