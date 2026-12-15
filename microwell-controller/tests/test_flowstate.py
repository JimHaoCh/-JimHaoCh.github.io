"""Read-only flow diagrams, driven by simulation or synthetic readbacks only."""
import unittest

from desktop.flowstate import frame
from desktop.model import default_project
from desktop.simulator import Simulation


def hardware(**updates):
    status = dict(mode="hardware", state="running", phase="preparation", motion="aspirate",
                  motionPort=2, valvePort=2, pumpPositionUl=40, pumpAgeSeconds=0.1,
                  valveAgeSeconds=0.4, recoveryRequired=False)
    status.update(updates)
    return status


class SimulationFrames(unittest.TestCase):
    def test_direction_and_position_at_pulse_boundaries(self):
        sim = Simulation(default_project())
        draw = frame(sim.tick(15))
        self.assertEqual((draw.direction, draw.valve, draw.piston), (1, 2, 30))
        pulse = frame(sim.tick(45.5))
        self.assertEqual((pulse.direction, pulse.valve, pulse.piston), (-1, 1, 119.5))
        gap = frame(sim.tick(0.5))
        self.assertEqual((gap.direction, gap.piston), (0, 119))
        self.assertEqual(frame(sim.tick(4.9)).direction, 0)
        self.assertEqual(frame(sim.tick(0.2)).direction, -1)

    def test_pause_request_keeps_current_step_then_freezes(self):
        sim = Simulation(default_project())
        self.assertEqual(frame(sim.pause()).direction, 1)
        paused = sim.tick(1000)
        self.assertTrue(paused["paused"])
        self.assertEqual(frame(paused).direction, 0)
        self.assertEqual(frame(sim.tick(50)).direction, 0)
        resumed = frame(sim.pause())
        self.assertEqual((resumed.direction, resumed.valve), (1, 7))
        self.assertEqual(frame(sim.stop()).direction, 0)

    def test_checkpoint_and_wait_do_not_draw_a_moving_path(self):
        project = default_project()
        project["steps"][:0] = [dict(id="hold", type="wait", label="Hold", durationSec=2),
                                dict(id="gate", type="checkpoint", label="Review")]
        sim = Simulation(project)
        self.assertEqual(frame(sim.tick(1)).direction, 0)
        checked = sim.tick(5)
        self.assertEqual(checked["checkpoint"]["stepId"], "gate")
        self.assertEqual(frame(checked).direction, 0)
        self.assertEqual(frame(sim.confirm(checked["runId"], "gate")).direction, 1)
        self.assertEqual(frame(sim.tick(2000)).direction, 0)


class HardwareFrames(unittest.TestCase):
    def test_fresh_readbacks_allow_both_directions(self):
        for motion, direction in (("aspirate", 1), ("dispense", -1)):
            phase = "preparation" if direction == 1 else "delivery"
            status = hardware(motion=motion, phase=phase, pumpAgeSeconds=1.5, valveAgeSeconds=1.5)
            copy = status.copy()
            view = frame(status)
            self.assertEqual((view.direction, view.valve, view.target, view.piston),
                             (direction, 2, 2, 40))
            self.assertEqual(status, copy)

    def test_target_alone_or_conflicting_readbacks_never_animate(self):
        for fields in (dict(motion="select"), dict(phase="select"), dict(valvePort=7),
                       dict(motion=None), dict(phase="pulse_off"), dict(phase="wait"),
                       dict(phase="checkpoint"), dict(paused=True), dict(recoveryRequired=True),
                       dict(faultDevice="pump"), dict(error="No response"), dict(state="preflight")):
            with self.subTest(fields=fields):
                self.assertEqual(frame(hardware(**fields)).direction, 0)
        mismatch = frame(hardware(valvePort=7))
        self.assertEqual((mismatch.valve, mismatch.target), (7, 2))

    def test_missing_values_and_stale_readbacks_never_animate(self):
        for key in ("motionPort", "valvePort", "pumpPositionUl", "pumpAgeSeconds", "valveAgeSeconds"):
            with self.subTest(missing=key):
                status = hardware()
                del status[key]
                self.assertEqual(frame(status).direction, 0)
        for key, position in (("pumpAgeSeconds", "piston"), ("valveAgeSeconds", "valve")):
            with self.subTest(stale=key):
                stale = frame(hardware(**{key: 1.501}))
                self.assertEqual(stale.direction, 0)
                self.assertIsNone(getattr(stale, position))

    def test_invalid_numbers_are_not_clamped_to_a_plausible_state(self):
        for bad in (None, True, "2", 0, -1, 2.5, 9):
            with self.subTest(port=bad):
                self.assertEqual(frame(hardware(motionPort=bad, valvePort=bad)).direction, 0)
        for key in ("pumpPositionUl", "pumpAgeSeconds", "valveAgeSeconds"):
            for bad in (None, False, "1", -0.1, float("nan"), float("inf"), 251):
                with self.subTest(key=key, value=bad):
                    self.assertEqual(frame(hardware(**{key: bad})).direction, 0)
        self.assertEqual(frame(hardware(pumpPositionUl=41), capacity=40).direction, 0)

    def test_interruption_hides_last_known_hardware_position(self):
        for state in ("fault", "stopping", "stopped"):
            with self.subTest(state=state):
                view = frame(hardware(state=state))
                self.assertEqual((view.direction, view.valve, view.piston), (0, None, None))
