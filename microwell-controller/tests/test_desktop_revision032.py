"""Desktop revision identity, controller-result isolation and review balance checks."""
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

try:
    import tkinter
except ImportError:
    tkinter = None
else:
    import executor
    from desktop import application, model, monitor, tubing, storage


@unittest.skipIf(tkinter is None, "Desktop requires tkinter")
class RevisionTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        serial = patch("modbus._serial_factory", side_effect=AssertionError("Serial I/O"))
        self.addCleanup(serial.stop)
        self.addCleanup(serial.start().assert_not_called)
        self.app = self.open()

    def open(self):
        runner = Mock()
        runner.snapshot.return_value = executor.Runner.idle_status()
        root = Mock()
        root.winfo_screenwidth.return_value = 1280
        root.winfo_screenheight.return_value = 800
        with patch.object(application, "theme"), patch.object(application.Application, "shell"), \
                patch.object(application.Application, "refresh"):
            app = application.Application(root, self.folder, runner)
        for key in ("notify", "refresh", "indicate", "error"):
            setattr(app, key, Mock())
        return app

    def simulate(self, project):
        app = self.app
        app.simulate(project)
        self.assertEqual(app.sim.tick(100000)["state"], "completed")
        app._finish_sim()
        app.error.assert_not_called()

    def test_matching_project_only_even_after_restart(self):
        app = self.app
        self.assertFalse(app.simulated(app.project))
        self.simulate(app.project)
        self.assertTrue(app.simulated(app.project))
        self.assertTrue(self.open().simulated(app.project))
        changed = deepcopy(app.project)
        changed["steps"][0]["volumeUl"] += 1
        self.assertTrue(app.commit(changed))
        self.assertEqual(app.live()["state"], "idle")
        self.assertFalse(app.simulated(changed))
        self.assertFalse(self.open().simulated(changed))
        app.undo()
        self.assertTrue(app.simulated(app.project))
        app.redo()
        self.assertFalse(app.simulated(app.project))
        self.assertEqual(len(app.data["history"]), 1)

    def test_other_jobs_and_incomplete_playback_do_not_certify_draft(self):
        app = self.app
        self.simulate(tubing._prime_job(app.project, 2, 40, 20, 60))
        self.assertFalse(app.simulated(app.project))
        app.simulate(app.project)
        app.stop()
        self.assertFalse(app.simulated(app.project))
        self.simulate(dict(app.project, name="Alternate"))
        self.assertFalse(app.simulated(app.project))

    def test_revision_never_hides_recovery_lock(self):
        app = self.app
        app.status = dict(state="completed", runId="r1", projectSnapshot=app.project)
        self.assertTrue(app.commit(dict(app.project, name="Edited")))
        self.assertEqual(app.live()["state"], "idle")
        app.status.update(recoveryRequired=True, state="interrupted")
        self.assertTrue(app.live()["recoveryRequired"])
        self.assertEqual(app.live()["state"], "interrupted")

    @patch("tkinter.messagebox.askyesno")
    def test_wiring_and_ports_are_one_undo_item(self, ask):
        app = self.app
        old = deepcopy(app.project)
        old["hardware"]["pump"].update(port="COM5")
        old["hardware"]["valve"].update(port="COM6")
        self.assertTrue(app.commit(old, reset=True))
        new = deepcopy(old)
        new["hardware"]["valve"].update(port="COM5", address=129)
        self.assertTrue(app.commit(new, wiring="shared"))
        ask.return_value = False
        app.undo()
        self.assertEqual((app.project, app.wiring), (new, "shared"))
        ask.return_value = True
        app.undo()
        restored = self.open()
        self.assertEqual((restored.project, restored.wiring), (old, "isolated"))
        app.redo()
        self.assertEqual((app.project, app.wiring), (new, "shared"))
        self.assertEqual(ask.call_count, 3)

    def test_failed_save_rolls_back_pair_and_stacks(self):
        app = self.app
        self.assertTrue(app.commit(dict(app.project, name="Test")))
        before = deepcopy((app.project, app.wiring, app.undo_stack, app.redo_stack))
        with patch.object(storage, "save", side_effect=OSError("unavailable")):
            app.undo()
            self.assertFalse(app.commit(dict(app.project, name="Failed"), wiring="shared"))
        self.assertEqual((app.project, app.wiring, app.undo_stack, app.redo_stack), before)
        self.assertEqual(app.data["wiring"], app.wiring)

    def test_review_direct_waste_and_unknown_balances(self):
        app = self.app
        p = app.project
        p["inventory"] = {"8": dict(name=p["ports"][7]["name"], role="waste", availableUl=10, reserveUl=None)}
        plan = model.plan(p)
        self.assertEqual(monitor._shortages(p, plan), ["P8"])
        line = next(s for s in monitor._review_text(app.T, app.wiring, p, plan).splitlines() if s.startswith("P8 "))
        for term in ("100 µL", "10 µL", "不足"):
            self.assertIn(term, line)
        p["inventory"]["8"]["availableUl"] = 100
        self.assertFalse(monitor._shortages(p, plan))
        p["inventory"]["8"].update(availableUl=0)
        self.assertEqual(monitor._shortages(p, plan), ["P8"])
        p["inventory"]["8"].update(name="another container")
        self.assertFalse(monitor._shortages(p, plan))
        self.assertIn("待確認", monitor._review_text(app.T, app.wiring, p, plan))

    def test_review_conditional_reserve_and_prime_only(self):
        p = self.app.project
        p["inventory"] = {"2": dict(name=p["ports"][1]["name"], role="reagent", availableUl=41, reserveUl=2),
                          "8": dict(name=p["ports"][7]["name"], role="waste", availableUl=39, reserveUl=None)}
        q = tubing._prime_job(p, 2, 40, 20, 60)
        self.assertEqual(monitor._shortages(q, model.plan(q)), ["P2", "P8"])

    def test_port_reminders_follow_assignments_in_both_languages(self):
        p = self.app.project
        p["ports"][0]["role"], p["ports"][5]["role"] = "unused", "chip"
        for step in p["steps"]:
            if step["type"] == "infuse":
                step["chipPort"] = 6
        for lang in ("zh", "en"):
            self.app.lang = lang
            for prime in (True, False):
                text = " ".join(v for _, v in monitor._checks(self.app.T, p, prime))
                self.assertNotIn("P1", text)
                self.assertIn("P6", text)
            wash = dict(p, steps=p["steps"][1:2])
            self.assertNotIn("P6", dict(monitor._checks(self.app.T, wash, False))["primed"])
        for text in (executor.PRIME_WARNING, executor.PRIME_COMPLETE):
            self.assertIn("P6", executor._prime_notice(p, text))
