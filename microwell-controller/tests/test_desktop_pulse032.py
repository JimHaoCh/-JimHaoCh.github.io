"""Playback sampling and native flow view. No serial transport or display needed."""
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from desktop.flowstate import frame, pulse_summary
from desktop.model import default_project
from desktop.simulator import Simulation

try:
    from desktop import flowview
except ImportError as error:
    if error.name not in ("tkinter", "_tkinter"):
        raise
    flowview = None


class PulseDisplayTests(unittest.TestCase):
    def test_both_alias_offsets_show_progress_without_arrows(self):
        for offset, phase in ((60.25, "pulse_on"), (62, "pulse_off")):
            with self.subTest(phase=phase):
                sim = Simulation(default_project())
                sim.tick(offset - 6)
                for n in range(1, 120):
                    s = sim.tick(6)
                    self.assertEqual(s["phase"], phase)
                    self.assertEqual(pulse_summary(s, 30), (n, 120))
                    view = frame(s, speed=30)
                    self.assertEqual((view.activity, view.direction, view.valve, view.piston),
                                     ("pulse_summary", 0, 1, s["pumpPositionUl"]))
                done = sim.tick(2000)
                self.assertIsNone(pulse_summary(done, 30))
                self.assertEqual((done["formalVolumeUl"], done["displacedVolumeUl"]), (200, 40))

    def test_speed_changes_keep_snapshot_and_real_time_display(self):
        sim = Simulation(default_project())
        s = sim.tick(60.25)
        for speed in (5, 10, 30, 60, 120):
            self.assertEqual(pulse_summary(s, speed), (1, 120))
            self.assertEqual(frame(s, speed=speed).direction, 0)
        self.assertEqual(frame(s, speed=1).direction, -1)
        self.assertIsNone(pulse_summary(s, 1))
        self.assertEqual(sim.snapshot(), s)
        off = sim.tick(1)
        self.assertEqual(frame(off, speed=1).activity, "pulse_off")
        self.assertEqual(frame(off, speed=30).activity, "pulse_summary")
        self.assertEqual(frame(off, speed=1).activity, "pulse_off")

    def test_sampling_uses_shortest_phase_and_delayed_updates(self):
        p = default_project()
        p["steps"][0]["pulseVolumeUl"] = 10
        sim = Simulation(p)
        s = sim.tick(60.25)
        self.assertIsNone(pulse_summary(s, 30))
        self.assertEqual(pulse_summary(s, 60), (1, 12))
        self.assertEqual(pulse_summary(sim.tick(11), 30), (1, 12))
        self.assertIsNone(pulse_summary(sim.tick(6), 30))
        # A partial last pulse can be much shorter than earlier ones.
        p["steps"][0]["volumeUl"] = 101
        self.assertEqual(pulse_summary(Simulation(p).tick(60.75), 30), (1, 13))
        # The interval between pulses can be shorter than the pulse itself.
        p["steps"][0].update(volumeUl=100, flowUlMin=59)
        self.assertEqual(pulse_summary(Simulation(p).tick(60.25), 5), (1, 12))

    def test_never_affects_hardware_pause_stop_or_continuous_motion(self):
        sim = Simulation(default_project())
        self.assertEqual(frame(sim.tick(10), speed=120).direction, 1)
        s = sim.tick(50.25)
        hw = dict(s, mode="hardware-position-derived", valveAgeSeconds=.1, pumpAgeSeconds=.1)
        self.assertIsNone(pulse_summary(hw, 120))
        self.assertEqual(frame(hw, speed=120).direction, -1)
        self.assertEqual(frame(dict(hw, valvePort=8), speed=120).activity, "mismatch")
        self.assertIsNone(pulse_summary(sim.stop(), 30))
        self.assertEqual(frame(sim.snapshot(), speed=30).activity, "stopped")
        sim = Simulation(default_project())
        sim.pause()
        paused = sim.tick(1000)
        self.assertIsNone(pulse_summary(paused, 30))
        self.assertEqual(frame(paused, speed=30).activity, "paused")
        p = default_project()
        p["steps"][0]["flowUlMin"] = 120
        self.assertEqual(frame(Simulation(p).tick(62), speed=120).direction, -1)

    @unittest.skipIf(flowview is None, "Tkinter module unavailable")
    def test_summary_removes_motion_and_updates_ordinal_in_place(self):
        app = SimpleNamespace(T=lambda zh, en: zh, data={}, sim_speed=1)
        with patch.multiple(flowview, row=Mock(), button=Mock(), tk=Mock(),
                            label=Mock(side_effect=lambda *a, **kw: Mock())):
            view = flowview.FlowView(Mock(), app)
            view.c.winfo_width.return_value = 800
            sim = Simulation(default_project())
            s = sim.tick(60.25)
            view.update(s, s["projectSnapshot"])
            timer = view.timer
            self.assertTrue(view.marks)
            app.sim_speed = 30
            view.update(s, s["projectSnapshot"])
            view.c.after_cancel.assert_called_once_with(timer)
            self.assertIsNone(view.timer)
            self.assertEqual(view.marks, [])
            self.assertIn("#1 / 120", view.head.configure.call_args.kwargs["text"])
            view.c.delete.reset_mock()
            view.update(sim.tick(6), s["projectSnapshot"])
            view.c.delete.assert_not_called()
            self.assertIn("#2 / 120", view.head.configure.call_args.kwargs["text"])
            app.sim_speed = 1
            view.update(sim.snapshot(), s["projectSnapshot"])
            self.assertEqual(view.direction, -1)
            self.assertIsNotNone(view.timer)


if __name__ == "__main__":
    unittest.main()
