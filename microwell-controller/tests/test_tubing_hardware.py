"""Hardware preflight for tubing geometry. Only virtual clocks and fake drivers."""
from copy import deepcopy
import unittest

import executor
from test_executor import ACK, ClockRunner, FakeClock, FakeDriver, project
from test_prime_executor import PRIME_ACK, priming


def tubing(**changes):
    return {"innerDiameterMm": 0.8, "commonCm": 5, "portsCm": {"1": 15, "2": 10}, **changes}


class TubingPreflightTests(unittest.TestCase):
    def setUp(self):
        clock = FakeClock()
        self.driver = FakeDriver(clock)
        self.opened = []

        def factory(config):
            self.opened.append(config)
            return self.driver

        self.runner = ClockRunner(factory, clock)
        self.addCleanup(self.runner.shutdown)

    def reject(self, settings, prime=False):
        job, ack = (priming(), PRIME_ACK) if prime else (project(), ACK)
        job["hardware"]["tubing"] = settings
        with self.assertRaisesRegex(ValueError, "Tubing"):
            self.runner.start(job, ack)
        self.assertEqual(self.runner.snapshot()["state"], "idle")
        self.assertFalse(self.opened or self.driver.reads or self.driver.commands)

    def simulate(self, job, ack):
        before = deepcopy(job)
        self.driver.commands.clear()
        self.runner.start(job, ack)
        self.runner.thread.join(3)
        status = self.runner.snapshot()
        self.assertEqual(status["state"], "completed")
        self.assertEqual(status["projectSnapshot"], before)
        self.assertEqual(job, before)
        return self.driver.commands.copy()

    def test_geometry_is_optional_and_never_changes_dosing_or_priming_commands(self):
        for job, ack in ((project(), ACK), (priming(), PRIME_ACK)):
            expected = self.simulate(job, ack)
            self.assertTrue(expected)
            for settings in (tubing(), tubing(commonDiameterMm=0.6, portsDiameterMm={"1": 0.5, "2": 0.4}),
                             tubing(commonCm=100, portsCm={"1": 0, "2": 400}, commonDiameterMm=2)):
                with self.subTest(step=job["steps"][0]["type"], settings=settings):
                    job["hardware"]["tubing"] = settings
                    self.assertEqual(self.simulate(job, ack), expected)

    def test_blank_lengths_and_diameters_are_preserved_without_filling_in_estimates(self):
        for settings in ({"innerDiameterMm": 0.8, "portsCm": {}},
                         tubing(commonCm=None, commonDiameterMm=None, portsCm={"1": None, "2": 0},
                                portsDiameterMm={"1": 0.4, "2": None, "6": 0.5}),
                         tubing(innerDiameterMm=2, portsCm={"1": 1e307}, portsDiameterMm={"1": 0.2})):
            job = project()
            job["hardware"]["tubing"] = settings
            self.assertEqual(executor.validate_project(job, ACK), job)

    def test_invalid_maps_and_nonphysical_port_keys_never_open_devices(self):
        for invalid in (None, [], False, {}, {"innerDiameterMm": 0.8}, {"portsCm": {}}):
            self.reject(invalid)
        for field in ("portsCm", "portsDiameterMm"):
            for invalid in (None, [], True, "0.8", {"0": 1}, {"9": 1}, {"02": 1}, {"P2": 1}, {2: 1}):
                with self.subTest(field=field, invalid=invalid):
                    self.reject(tubing(**{field: invalid}))

    def test_invalid_values_are_rejected_even_on_unused_lines_or_without_lengths(self):
        self.reject(tubing(innerDiameterMm=None))
        for value in (False, True, "1", [], {}, -1, float("nan"), float("inf"), 10**400):
            with self.subTest(value=value):
                self.reject(tubing(commonCm=value))
                self.reject(tubing(portsCm={"6": value}))
                self.reject(tubing(innerDiameterMm=value))
                self.reject(tubing(commonCm=None, commonDiameterMm=value))
                self.reject(tubing(portsDiameterMm={"6": value}))
        for value in (0, 1e-300, 1e300):
            self.reject(tubing(innerDiameterMm=value))
            self.reject(tubing(commonDiameterMm=value))
            self.reject(tubing(portsDiameterMm={"6": value}), prime=True)

    def test_segment_underflow_overflow_and_largest_route_overflow(self):
        self.reject(tubing(commonCm=1e-200, commonDiameterMm=1e-100))
        self.reject(tubing(portsCm={"6": 1e307}, portsDiameterMm={"6": 2}))
        self.reject(tubing(commonCm=1e307, commonDiameterMm=2), prime=True)
        # Each segment and both two-segment sums fit. The combined route does not.
        self.reject(tubing(commonCm=3e306, commonDiameterMm=2,
                           portsCm={"6": 2e306, "7": 2e306}, portsDiameterMm={"6": 2, "7": 2}))
