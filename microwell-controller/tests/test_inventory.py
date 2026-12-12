"""Inventory is a preflight guard, never a dose correction or a device reading."""
from copy import deepcopy
import unittest

import executor
from test_executor import ACK, ClockRunner, FakeClock, FakeDriver, project
from test_prime_executor import PRIME_ACK, priming


def stock(job, pid, available, reserve=None):
    port = next(p for p in job["ports"] if p["id"] == pid)
    row = dict(name=port["name"], role=port["role"], availableUl=available, reserveUl=reserve)
    job.setdefault("inventory", {})[str(pid)] = row
    return row


def protocol():
    job = project()
    dose = job["steps"][0]
    dose.update(conditioningUl=3, conditioningCycles=2)
    job["steps"] += [
        {"id": "pause", "type": "wait", "durationSec": 1},
        {"id": "wash", "type": "wash", "washPort": 7, "wastePort": 8,
         "volumeUl": 8, "cycles": 2, "aspirateFlowUlMin": 120, "flowUlMin": 60},
        dict(dose, id="second", conditioningUl=0, conditioningCycles=0),
    ]
    # P2 draws two doses of 4+1 and two conditioning draws of 3.
    # P7 draws two washes of 8. Only conditioning and wash reach P8.
    stock(job, 2, 16.5, 0.5)
    stock(job, 7, 16)
    stock(job, 8, 22)
    return job


class InventoryTests(unittest.TestCase):
    def setUp(self):
        clock = FakeClock()
        self.driver = FakeDriver(clock)
        self.opened = []

        def factory(config):
            self.opened.append(config)
            return self.driver

        self.runner = ClockRunner(factory, clock)
        self.addCleanup(self.runner.shutdown)

    def reject(self, job, message, ack=ACK):
        with self.assertRaisesRegex(ValueError, message):
            self.runner.start(job, ack)
        self.assertEqual(self.runner.snapshot()["state"], "idle")
        self.assertFalse(self.opened or self.driver.reads or self.driver.commands)

    def test_equal_balance_is_allowed_without_rescaling_or_deducting(self):
        job = protocol()
        job["ports"].reverse()
        original = deepcopy(job)
        self.runner.start(job, ACK)
        self.runner.thread.join(3)
        status = self.runner.snapshot()
        self.assertEqual(status["state"], "completed")
        self.assertEqual((status["formalVolumeUl"], status["displacedVolumeUl"]), (8, 2))
        self.assertEqual([m["target"] for m in self.driver.moves if m["from"] == 0],
                         [3, 3, 5, 8, 8, 5])
        self.assertEqual(status["projectSnapshot"], original)
        self.assertEqual(job, original)

    def test_cumulative_draw_and_waste_ignore_client_totals(self):
        for pid in (2, 7, 8):
            with self.subTest(pid=pid):
                job = protocol()
                job.update(perPortConsumption={}, totalWasteUl=0)
                job["inventory"][str(pid)]["availableUl"] -= 0.001
                self.reject(job, f"Insufficient .* at P{pid}")
        job = protocol()
        job["inventory"]["2"]["reserveUl"] = 17
        self.reject(job, "Insufficient usable volume at P2")

    def test_waste_balances_are_per_destination(self):
        job = protocol()
        job["ports"][3]["role"] = "waste"
        job["steps"][0]["wastePort"] = 4
        stock(job, 4, 6)
        stock(job, 8, 16)
        executor.validate_project(job, ACK)
        stock(job, 4, 5)
        self.reject(job, "Insufficient waste capacity at P4")

    def test_unused_unknown_stale_and_zero_are_distinct(self):
        job = project()
        for inventory in ({}, None):
            if inventory is not None:
                job["inventory"] = inventory
            executor.validate_project(job, ACK)
        stock(job, 3, 0, 15)  # unused source
        stock(job, 8, 0)  # this infusion has no direct discharge to waste
        stock(job, 2, None, 2)
        executor.validate_project(job, ACK)
        stock(job, 2, 0)["name"] += " "
        executor.validate_project(job, ACK)
        stock(job, 2, 0)["role"] = "wash"
        executor.validate_project(job, ACK)
        stock(job, 2, 0)
        self.reject(job, "Insufficient usable volume at P2")

    def test_priming_counts_total_including_partial_last_stroke_only(self):
        for pid in (2, 7):
            job = priming(sourcePort=pid, volumeUl=513, strokeUl=250)
            stock(job, pid, 514, 1)
            stock(job, 8, 513)
            executor.validate_project(job, PRIME_ACK)
            stock(job, pid, 513, 1)
            self.reject(job, f"Insufficient usable volume at P{pid}", PRIME_ACK)
            stock(job, pid, 513)
            stock(job, 8, 512)
            self.reject(job, "Insufficient waste capacity at P8", PRIME_ACK)

    def test_invalid_data_rejected_even_on_unused_and_stale_rows(self):
        row = stock(project(), 3, None)
        for bad in (None, [], True, {"0": row}, {"9": row}, {"02": row}, {3: row},
                    {"3": []}, {"3": dict(row, extra=1)}, {"3": {"role": "wash"}},
                    {"3": dict(row, name=" ")}, {"3": dict(row, name="🧪" * 33)},
                    {"3": dict(row, role="chip")}, {"3": dict(row, role="waste", reserveUl=0)}):
            with self.subTest(bad=bad):
                self.reject(dict(project(), inventory=bad), "Invalid inventory settings")
        for key in ("availableUl", "reserveUl"):
            for value in (True, False, -0.1, "1", [], {}, 2**53, 10**400,
                          float("nan"), float("inf"), -float("inf")):
                with self.subTest(key=key, value=value):
                    self.reject(dict(project(), inventory={"3": dict(row, **{key: value})}),
                                "Invalid inventory settings")
        job = project()
        stock(job, 2, 2**53 - 1, 2**53 - 6)
        executor.validate_project(job, ACK)
