"""Deterministic time, checkpoint and volume tests without USB or a UI."""
import unittest

from desktop.model import default_project
from desktop.simulator import Simulation


def wait(sid, seconds):
    return dict(id=sid, type="wait", durationSec=seconds, label=sid)


def checkpoint(sid):
    return dict(id=sid, type="checkpoint", label=sid)


class SimulationTests(unittest.TestCase):
    def test_live_pulses_and_total_volumes(self):
        project = default_project("en")
        sim = Simulation(project, lang="en")
        project["steps"].clear()
        first = sim.snapshot()
        self.assertEqual((first["mode"], first["motion"], first["valvePort"]),
                         ("simulation", "aspirate", 2))
        first["projectSnapshot"]["steps"].clear()
        first["events"].clear()
        s = sim.tick(60.5)
        self.assertEqual((s["phase"], s["motionPort"], s["pulseIndex"]), ("pulse_on", 1, 1))
        self.assertEqual((s["pumpPositionUl"], s["displacedVolumeUl"], s["formalVolumeUl"]),
                         (119.5, 0.5, 0))
        s = sim.tick(.5)
        self.assertEqual((s["phase"], s["motion"], s["instantFlowUlMin"]), ("pulse_off", None, 0))
        self.assertEqual(sim.tick(5)["pulseIndex"], 2)
        s = sim.tick(714)
        self.assertEqual((s["phase"], s["valvePort"], s["formalVolumeUl"]), ("wash", 7, 100))
        s = sim.tick(2000)
        self.assertEqual((s["state"], s["elapsedSeconds"], s["formalVolumeUl"],
                          s["displacedVolumeUl"], s["pumpPositionUl"]), ("completed", 1660, 200, 40, 0))
        self.assertEqual(len(s["projectSnapshot"]["steps"]), 3)
        self.assertEqual(s["events"][0]["kind"], "started")
        self.assertEqual(s["events"][-1]["kind"], "completed")
        self.assertEqual(sim.stop(), s)

    def test_step_pause_does_not_interrupt_motion_or_replay_time(self):
        sim = Simulation(default_project())
        self.assertTrue(sim.pause()["pauseRequested"])
        self.assertFalse(sim.tick(60)["paused"])
        s = sim.tick(1000)
        self.assertTrue(s["paused"])
        self.assertEqual(s["elapsedSeconds"], 780)
        self.assertEqual(sim.tick(10000), s)
        self.assertEqual(sim.pause()["phase"], "wash")
        self.assertEqual(sim.tick(1)["pumpPositionUl"], 2)
        self.assertTrue(sim.pause()["pauseRequested"])
        self.assertFalse(sim.pause()["pauseRequested"])
        self.assertEqual(sim.tick(1000)["state"], "completed")

    def test_zero_wait_and_consecutive_checkpoints_require_distinct_confirmations(self):
        p = default_project()
        p["steps"] = [wait("a", 0), wait("b", 2), checkpoint("c"), checkpoint("d"), wait("e", 3)]
        sim = Simulation(p)
        s = sim.tick(20)
        self.assertEqual(s["checkpoint"], dict(stepId="c", label="c"))
        self.assertEqual(s["elapsedSeconds"], 2)
        self.assertTrue(s["paused"])
        self.assertEqual(sim.pause(), s)
        self.assertEqual(sim.tick(2000), s)
        for run, step in (("old", "c"), (s["runId"], "d")):
            with self.assertRaises(ValueError):
                sim.confirm(run, step)
        s = sim.confirm(s["runId"], "c")
        self.assertEqual(s["checkpoint"]["stepId"], "d")
        with self.assertRaises(ValueError):
            sim.confirm(s["runId"], "c")
        s = sim.confirm(s["runId"], "d")
        self.assertEqual(s["elapsedSeconds"], 2)
        self.assertEqual(sim.tick(2.5)["state"], "running")
        self.assertEqual(sim.tick(.5)["state"], "completed")
        p["steps"] = [wait("z", 0)]
        self.assertEqual(Simulation(p).snapshot()["state"], "completed")

    def test_stopping_is_terminal_and_preserves_position(self):
        sim = Simulation(default_project())
        sim.tick(15)
        s = sim.stop()
        self.assertEqual((s["state"], s["motion"], s["pumpPositionUl"]), ("stopped", None, 30))
        self.assertFalse(s["physicalStopConfirmed"])
        self.assertEqual(sim.tick(10), s)
        self.assertEqual(sim.pause(), s)
        p = default_project()
        p["steps"] = [checkpoint("a")]
        sim = Simulation(p)
        s = sim.stop()
        self.assertIsNone(s["checkpoint"])
        with self.assertRaises(ValueError):
            sim.confirm(s["runId"], "a")

    def test_priming_only_counts_complete_discharges(self):
        p = default_project()
        p["steps"] = [dict(id="prime-1", type="prime", sourcePort=2, wastePort=8,
                           volumeUl=603, strokeUl=250, flowUlMin=120)]
        sim = Simulation(p)
        s = sim.tick(249.5)
        self.assertEqual((s["primeIndex"], s["primeCount"], s["primeDischargedUl"],
                          s["pumpPositionUl"]), (1, 3, 0, 1))
        self.assertEqual(sim.tick(.5)["primeDischargedUl"], 250)
        s = sim.tick(353)
        self.assertEqual((s["state"], s["primeIndex"], s["primeStrokeUl"], s["primeDischargedUl"]),
                         ("completed", 3, 103, 603))
        self.assertEqual((s["formalVolumeUl"], s["displacedVolumeUl"]), (0, 0))

    def test_long_run_bounds_the_event_log_without_losing_totals(self):
        p = default_project()
        p["steps"] = [dict(p["steps"][1], id=sid, cycles=100) for sid in ("a", "b")]
        s = Simulation(p).tick(20000)
        self.assertTrue(s["eventsTruncated"])
        self.assertEqual(len(s["events"]), 1000)
        self.assertEqual(s["events"][-1]["kind"], "completed")
        self.assertEqual(s["elapsedSeconds"], 20000)

    def test_invalid_tick_does_not_mutate(self):
        sim = Simulation(default_project())
        start = sim.snapshot()
        for bad in (True, None, -1, 10**500, float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                sim.tick(bad)
            self.assertEqual(sim.snapshot(), start)


if __name__ == "__main__":
    unittest.main()
