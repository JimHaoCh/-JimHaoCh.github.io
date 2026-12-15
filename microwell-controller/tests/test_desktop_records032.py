"""Offline archive checks. Only synthetic records under a temporary directory."""
import csv
import io
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from run_record import RunRecord

try:
    import tkinter
except ImportError:
    tkinter = None
else:
    from desktop import history, migration


RID = "00000000-0000-4000-8000-000000000001"
START = "2026-12-15T00:00:00+00:00"
END = "2026-12-15T00:02:03+00:00"


def exported(record, events=False):
    stream = io.StringIO()
    history._csv(stream, [record], events=events)
    return next(csv.DictReader(io.StringIO(stream.getvalue())))


@unittest.skipIf(tkinter is None, "Desktop requires tkinter")
class TestDesktopRecords032(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dest = Path(tmp.name) / "summary.csv"
        self.store = RunRecord(Path(tmp.name) / "workspace")
        self.store.directory.mkdir()
        self.addCleanup(self.store.release)
        snapshot = dict(runId=RID, startedAt=START, mode="hardware-position-derived",
                        projectSnapshot=dict(name="Offline", steps=[]))
        terminal = dict(state="completed", elapsedSeconds=123, endedAt=END)
        event = dict(time=END, elapsedSeconds=123, message="done", summary=terminal)
        self.store.prepare(snapshot)
        self.store.append(event)
        self.store.complete()
        self.store.release()
        self.path = self.store.runs / (RID + ".snapshot.json")
        self.app = SimpleNamespace(data={}, runner=SimpleNamespace(record=self.store, archive=self.store.read))
        history.add(self.app, dict(snapshot, state="completed", elapsedSeconds=123,
                                   events=[event], archiveState="complete"))

    def check(self, row):
        response = history._inspect(self.app.runner, RID)
        history._apply_check(row, response)
        return response[-1]

    def test_verified_never_inherited_and_file_missing(self):
        row, = history._records(self.app)
        self.assertEqual(row["archiveState"], "unverified")
        self.assertIsNone(self.check(row))
        self.assertEqual(row["archiveState"], "complete")
        self.path.unlink()
        self.assertIsNotNone(self.check(row))
        self.assertEqual(row["archiveState"], "unavailable")
        self.assertEqual(exported(row)["status"], "unknown")
        reloaded, = history._records(self.app)
        self.assertEqual(exported(reloaded)["archive_state"], "unavailable")
        self.assertEqual(self.app.data["history"][0]["status"], "completed")

    def test_invalid_manifest_loses_verification(self):
        row, = history._records(self.app)
        self.check(row)
        (self.store.runs / (RID + ".manifest.json")).write_text("{}")
        self.check(row)
        self.assertEqual((row["archiveState"], row["status"]), ("incomplete", "unknown"))

    def test_stable_recorded_start_end_and_event_timestamps(self):
        row, = history._records(self.app)
        for verified in (False, True):
            if verified:
                self.check(row)
            for events in (False, True):
                saved = exported(row, events)
                self.assertEqual(saved["recorded_utc"], START)
                self.assertEqual(saved["started_utc"], START)
                self.assertEqual(saved["ended_utc"], END)
                if events:
                    self.assertEqual(saved["event_utc"], END)
        imported = migration._summary({"format": "microwell-desktop-history", "record": row})
        self.assertEqual(imported["archiveState"], "unverified")
        self.assertEqual((imported["startedAt"], imported["endedAt"]), (START, END))

    def test_old_record_never_fabricates_timestamps(self):
        row, = history._records(self.app)
        del row["startedAt"], row["endedAt"]
        legacy = migration._summary({"format": "microwell-desktop-history", "record": row})
        self.assertEqual(exported(legacy)["started_utc"], "")
        self.assertEqual(exported(legacy)["ended_utc"], "")
        self.assertIsNone(history._summary({})["at"])
        legacy["at"] = END
        self.check(legacy)
        self.assertEqual(exported(legacy)["recorded_utc"], END)

    def test_simulation_uses_end_as_display_time(self):
        row = history._summary(dict(mode="simulation", startedAt=START, endedAt=END))
        self.assertEqual(exported(row)["recorded_utc"], END)
        self.assertEqual(exported(row)["started_utc"], START)
        self.assertEqual(exported(row)["ended_utc"], END)

    def test_export_rechecks_file_and_preserves_selection_during_io(self):
        app = self.app
        app.data["history"].append(dict(id="demo", mode="simulation", name="Previous",
                                         status="completed", task="protocol", at="2026-12-14T00:00:00Z"))
        app.T = lambda zh, en: en
        app.busy = lambda: False
        app.root, app.notify, app.error = Mock(), Mock(), Mock()
        app.path = self.store.directory / "Desktop/workspace.json"
        handlers, pending, table_rows = {}, [], {}
        app.io = lambda work, done: pending.append((work, done))

        def finish():
            work, done = pending.pop()
            done(work())

        def button(parent, caption, command, *args, **kwargs):
            handlers[caption] = command
            return Mock()

        table = Mock()
        table.selection.return_value = ()
        def select(key):
            table.selection.return_value = (key,)
        table.selection_set.side_effect = select
        table.insert.side_effect = lambda *a, iid, values: table_rows.update({iid: values})
        table.delete.side_effect = lambda *a: table_rows.clear()
        table.get_children.side_effect = lambda: list(table_rows)
        def field(*args, **kwargs):
            w = Mock()
            w.current.return_value = 0
            w.get.return_value = ""
            return w
        with patch.multiple(history, button=button, card=Mock(), label=Mock(), row=Mock(),
                            combo=field, entry=field, tk=Mock(), ttk=Mock()), \
                patch.object(history.filedialog, "asksaveasfilename", return_value=str(self.dest)):
            history.row.return_value.winfo_children.return_value = []
            history.ttk.Treeview.return_value = table
            table.__getitem__ = Mock(return_value=[])
            history.build(app, Mock())
            handlers["Check archive"]()
            select("1")
            finish()
            self.assertEqual(table.selection(), ("1",))
            self.assertEqual(table_rows["0"][-1], "Completed")
            self.path.unlink()
            handlers["All summaries CSV"]()
            finish()
            self.assertEqual(table.selection(), ("1",))
            self.assertEqual(table_rows["0"][-1], "Unknown")
            with self.dest.open(encoding="utf-8-sig") as stream:
                saved = next(csv.DictReader(stream))
                self.assertEqual(saved["archive_state"], "unavailable")
                self.assertEqual(saved["status"], "unknown")
            app.error.assert_not_called()
            with patch.object(history.filedialog, "asksaveasfilename", return_value=str(app.path)):
                handlers["All summaries CSV"]()
                self.assertFalse(app.path.exists())
                app.error.assert_called_once_with("Choose a location outside the application data folder.")
