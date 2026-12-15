"""Offline checks for the manual observation views. No display or hardware required."""
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

try:
    import tkinter
except ImportError:
    tkinter = None
else:
    from desktop import dashboard, migration, model, storage, tools


@unittest.skipIf(tkinter is None, "Desktop requires tkinter")
class AcceptanceChronologyTests(unittest.TestCase):
    def setUp(self):
        self.project = model.default_project()
        self.project["hardware"]["pump"]["port"] = "COM5"
        self.project["hardware"]["valve"]["port"] = "COM6"
        self.context = tools.acceptance_context(self.project)
        self.old = dict(self.context, id="a", at="2026-12-14T12:00:00Z", kind="connection",
                        outcome="pass", operator="Demo", notes="", observed=True,
                        pumpLink="ok", valveLink="ok")
        self.new = dict(self.old, id="b", at="2026-12-14T07:30:00-05:00",
                        outcome="fail", notes="Test", valveLink="fail")

    def test_import_then_reload_uses_latest_absolute_time(self):
        with TemporaryDirectory() as temp:
            path = Path(temp) / "workspace.json"
            app = SimpleNamespace(project=self.project, data={"acceptance": [self.old]},
                                  T=lambda zh, en: en, busy=lambda: False, root=Mock(),
                                  go=Mock(), notify=Mock())
            app.persist = lambda: storage.save(path, app.project, app.data) or True
            data = dict(format="microwell-acceptance", version=1, records=[self.new])
            with patch.object(migration.messagebox, "askyesno", return_value=True):
                self.assertTrue(migration.import_extra(app, data))
            project, state = storage.load(path)
            saved = deepcopy(state)
            records, outcomes, excluded = tools.acceptance_view(project, state["acceptance"])
            self.assertEqual([r["id"] for r in records], ["b", "a"])
            self.assertEqual(outcomes, {"connection": "fail"})
            self.assertEqual(excluded, 0)
            self.assertEqual(dashboard.observations(project, state["acceptance"]),
                             ["fail", "pending", "pending"])
            self.assertEqual(tools._acceptance_csv(records)[1][0], "2026-12-14T12:30:00Z")
            self.assertEqual(state, saved)

    def test_matching_includes_experiment_chip_and_device(self):
        mismatch = deepcopy(self.new)
        mismatch["hardware"]["pump"]["port"] = "COM11"
        rows = [mismatch, dict(self.new, id="c", experimentId="Other"),
                dict(self.new, id="d", chipId="Other"), self.old]
        self.assertEqual(dashboard.observations(self.project, rows), ["pass", "pending", "pending"])

    def test_ties_and_independent_categories(self):
        passed = dict(self.old, at="2026-12-14T20:30:00+08:00")
        pending = dict(passed, id="c", observed=False, outcome="pending", notes="Review")
        stop = dict(self.old, id="d", kind="stop", physicalMs=15, softwareMs=None)
        for pair in ([passed, self.new], [self.new, passed]):
            rows = [stop, *pair, pending]
            self.assertEqual(dashboard.observations(self.project, rows), ["fail", "pending", "pass"])
            self.assertEqual([r["id"] for r in tools.acceptance_view(self.project, rows)[0]],
                             ["b", "c", "a", "d"])
        self.assertEqual(dashboard.observations(self.project, [passed, pending])[0], "pending")
        later = dict(passed, id="e", at="2026-12-14T12:30:00.001Z")
        self.assertEqual(dashboard.observations(self.project, [self.new, later])[0], "pass")

    def test_invalid_records_never_count_as_pass(self):
        invalid = [dict(self.old, at=bad) for bad in
                   ("invalid", None, "2030-01-01T00:00:00", "9999-12-31T02:00:00Z")]
        invalid.extend([{}, None, dict(self.old, observed=False),
                        dict(self.old, id=""), dict(self.old, pumpLink="fail")])
        self.assertEqual(tools.acceptance_view(self.project, invalid), ([], {}, len(invalid)))
        self.assertEqual(dashboard.observations(self.project, invalid), ["pending"]*3)
        rows, outcomes, skipped = tools.acceptance_view(self.project, invalid+[self.new])
        self.assertEqual((rows, outcomes, skipped), ([self.new], {"connection":"fail"}, len(invalid)))

    def test_sorted_delete_keeps_hidden_and_other_records(self):
        broken = dict(self.old, id="bad", at="bad")
        for language, delete, title in [(0, "刪除紀錄", "未通過"), (1, "Delete record", "Failed")]:
            app = SimpleNamespace(project=self.project, data={"acceptance": [self.old, broken, self.new]},
                                  root=Mock(), T=lambda *words: words[language], dirty=Mock(),
                                  busy=lambda: False, persist=Mock(return_value=True), refresh=Mock(),
                                  go=Mock())
            actions, lists = {}, []
            def pick(parent, caption, values, width=16):
                lists.append(list(values))
                w = Mock()
                w.current.return_value = 0
                return w
            def button(parent, caption, fn, *args):
                actions[caption] = fn
                return Mock()
            with patch.multiple(tools, _pick=pick, _field=Mock(), button=button, label=Mock(),
                                _box=Mock(), row=Mock(), tk=Mock()), \
                 patch.object(tools.messagebox, "askyesno", return_value=True):
                tools.acceptance(app, Mock())
                self.assertIn("2026-12-14 12:30:00 UTC", lists[-1][0])
                self.assertIn(title, lists[-1][0])
                actions[delete]()
                self.assertEqual(app.data["acceptance"], [self.old, broken])

    def test_tools_exports_respect_application_storage(self):
        with TemporaryDirectory() as temp:
            root = Path(temp) / "MicrowellFlow"
            workspace = root / "Desktop/workspace.json"
            workspace.parent.mkdir(parents=True)
            workspace.write_text("original", encoding="utf-8")
            app = SimpleNamespace(path=workspace, root=Mock(), T=lambda zh,en: en, error=Mock(), notify=Mock())
            with patch.object(tools.filedialog, "asksaveasfilename", return_value=str(workspace)):
                tools._export(app, "records.json", {"records":[]})
            self.assertEqual(workspace.read_text(encoding="utf-8"), "original")
            app.error.assert_called_once()
            other = Path(temp) / "records.csv"
            with patch.object(tools.filedialog, "asksaveasfilename", return_value=str(other)):
                tools._export(app, "records.csv", [["Example"]])
            self.assertIn("Example", other.read_text(encoding="utf-8-sig"))
            app.notify.assert_called_once()
