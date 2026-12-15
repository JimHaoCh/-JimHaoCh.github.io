"""Exercise desktop start, cancellation and shutdown through the real Runner logic."""
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
import unittest
from unittest.mock import Mock, patch

from test_executor import ACK, ClockRunner, FakeClock, FakeDriver, project

try:
    import tkinter
except ImportError:
    tkinter = None
else:
    from desktop import application


@unittest.skipIf(tkinter is None, "Desktop requires tkinter")
class DesktopControlTests(unittest.TestCase):
    def setUp(self):
        # Replace only the window, modal dialogs and physical I/O. No display is needed.
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        serial = self.replace("modbus._serial_factory", side_effect=AssertionError("Serial I/O"))
        self.addCleanup(serial.assert_not_called)
        self.replace("executor.PowerGuard").return_value.start.return_value = True
        self.review = self.replace("desktop.monitor.review", return_value=ACK)
        self.replace("tkinter.messagebox.askyesno", return_value=False)
        clock = FakeClock()
        self.driver = FakeDriver(clock)
        self.factory = Mock(return_value=self.driver)
        self.runner = ClockRunner(self.factory, clock)
        self.addCleanup(self.runner.shutdown)
        self.root = Mock()
        self.root.winfo_screenwidth.return_value = 1280
        self.root.winfo_screenheight.return_value = 800
        with patch.object(application, "theme"), patch.object(application.Application, "shell"), \
                patch.object(application.Application, "refresh"):
            self.app = application.Application(self.root, Path(temp.name), self.runner)
        self.app.project = project()
        self.app.refresh = Mock()
        self.app.notify = Mock()
        self.app.indicate = Mock()
        self.app.error = Mock()

    def replace(self, target, **kwargs):
        replacement = patch(target, **kwargs)
        self.addCleanup(replacement.stop)
        return replacement.start()

    def finish(self):
        self.assertIsNotNone(self.runner.thread)
        self.runner.thread.join(3)
        self.assertFalse(self.runner.thread.is_alive())
        self.app.poll()
        self.assertFalse(self.app.hardware_live)
        self.app.error.assert_not_called()
        return self.app.live()

    def test_cancel_review_never_starts_worker(self):
        self.review.return_value = None
        self.app.start(self.app.project)
        self.review.assert_called_once()
        self.app.error.assert_not_called()
        self.assertFalse(self.app.busy())
        self.assertIsNone(self.runner.thread)
        self.factory.assert_not_called()

    def test_duplicate_usb_port_rejected_before_review(self):
        self.app.project["hardware"]["valve"]["port"] = "com5"
        self.app.start(self.app.project)
        self.app.error.assert_called_once()
        self.review.assert_not_called()
        self.assertFalse(self.app.busy())
        self.factory.assert_not_called()

    def test_incomplete_acknowledgements_cannot_start(self):
        self.review.return_value = dict(ACK, primed=False)
        self.app.start(self.app.project)
        self.app.error.assert_called_once()
        self.assertIsNone(self.runner.thread)
        self.factory.assert_not_called()

    def test_nonzero_pump_prevents_motion(self):
        self.driver.pump = (1, 1)
        self.app.start(self.app.project)
        state = self.finish()
        self.assertEqual(state["state"], "fault")
        self.assertIn("pump", self.driver.reads)
        self.assertEqual(self.driver.commands, [])
        self.assertFalse(state["stopAttempted"])

    def test_completed_run_records_reviewed_snapshot_once(self):
        self.app.start(self.app.project)
        self.assertTrue(self.app.hardware_live)
        self.assertEqual(self.app.active, "run")
        self.assertIsNot(self.review.call_args.args[1], self.app.project)
        self.app.project["name"] = "Next draft"
        state = self.finish()
        self.assertEqual(state["state"], "completed")
        self.assertEqual(state["formalVolumeUl"], 4)
        self.assertEqual(self.driver.stop_calls, 0)
        self.app.poll()
        _, data = application.storage.load(self.app.path)
        self.assertEqual(len(data["history"]), 1)
        self.assertEqual(data["history"][0]["name"], project()["name"])
        self.assertEqual(data["history"][0]["id"], state["runId"])

    def stop_during_move(self, request):
        moving, resume = Event(), Event()

        def hold_move(*args):
            moving.set()
            if not resume.wait(5):
                raise RuntimeError("Test did not release the fake driver")

        self.driver.on_move = hold_move
        self.app.start(self.app.project)
        try:
            self.assertTrue(moving.wait(3))
            request()
            self.assertEqual(self.app.live()["state"], "stopping")
            self.root.destroy.assert_not_called()
            self.app.start(self.app.project)
            self.review.assert_called_once()
        finally:
            resume.set()
        state = self.finish()
        self.assertEqual(state["state"], "stopped")
        self.assertEqual(len(self.driver.moves), 1)
        self.assertEqual(self.driver.stop_calls, 1)
        self.assertFalse(state["physicalStopConfirmed"])
        self.assertTrue(state["recoveryRequired"])
        self.app.start(self.app.project)
        self.assertEqual(self.app.active, "setup")
        self.review.assert_called_once()
        self.factory.assert_called_once()
        return state

    def test_stop_button_preserves_missing_stop_acknowledgement(self):
        self.driver.stop_ack = False
        state = self.stop_during_move(self.app.stop)
        self.assertFalse(state["stopAcknowledged"])

    def test_close_during_motion_requests_stop_and_keeps_window_open(self):
        state = self.stop_during_move(self.app.close)
        self.assertTrue(state["stopAcknowledged"])
        self.root.destroy.assert_not_called()
