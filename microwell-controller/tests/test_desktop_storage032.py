"""Isolated filesystem checks using generated drafts, without UI or hardware."""
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from desktop import model, storage


class DesktopStorageTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "MicrowellFlow"
        self.path = self.root / "Desktop/workspace.json"
        self.backup = self.path.with_suffix(".backup.json")
        self.project = model.default_project()
        self.settings = {"lang": "zh", "wiring": "isolated", "templates": []}

    def save(self, name="主流程"):
        storage.save(self.path, dict(self.project, name=name), self.settings)

    def test_first_use_and_legacy_reader(self):
        project, data, recovered = storage.load_workspace(self.path)
        self.assertEqual(project["format"], "microwell-workflow")
        self.assertEqual((data, recovered), ({}, False))
        self.assertFalse(self.path.exists())
        self.save()
        self.assertEqual(self.backup.read_bytes(), self.path.read_bytes())
        self.assertEqual(storage.load(self.path), (dict(self.project, name="主流程"), self.settings))

    def test_pre_upgrade_draft_and_unchanged_close(self):
        self.path.parent.mkdir(parents=True)
        self.project["steps"] = []
        self.project["hardware"]["tubing"] = dict(innerDiameterMm=0.8, commonCm=4,
                                                    portsCm={"2": 5}, portsDiameterMm={"2": 0.5})
        draft = json.loads(model.serialize(self.project, allow_empty=True))
        self.assertEqual(draft["version"], 2)
        raw = json.dumps(dict(format="microwell-desktop", version=1, draft=draft,
                              settings=self.settings)).encode("utf-8")
        self.path.write_bytes(raw)
        self.assertEqual(storage.load_workspace(self.path), (self.project, self.settings, False))
        self.save("新草稿")
        self.save("新草稿")
        self.assertEqual(self.backup.read_bytes(), raw)
        self.path.unlink()
        self.assertEqual(storage.load_workspace(self.path), (self.project, self.settings, True))
        self.assertEqual(self.path.read_bytes(), raw)

    def test_recovery_preserves_exact_damaged_bytes_and_good_backup(self):
        self.save()
        expected = self.path.read_bytes()
        self.save("第二版")
        for damaged in (b"\xff\x80", b'{"data":', b'{"format":"microwell-workflow"}', b"{}"):
            self.path.write_bytes(damaged)
            project, data, recovered = storage.load_workspace(self.path)
            self.assertTrue(recovered)
            self.assertEqual(project["name"], "主流程")
            self.assertEqual(data, self.settings)
            self.assertEqual(self.path.read_bytes(), expected)
            self.assertEqual(self.backup.read_bytes(), expected)
            self.assertFalse(storage.load_workspace(self.path)[2])
            self.assertTrue(any(f.read_bytes() == damaged for f in self.path.parent.glob("workspace.corrupt-*.json")))
        self.assertEqual(len(list(self.path.parent.glob("workspace.corrupt-*.json"))), 4)

    def test_recovery_without_valid_backup_never_creates_a_new_draft(self):
        self.path.parent.mkdir(parents=True)
        self.path.write_bytes(b"bad primary")
        with self.assertRaises(ValueError):
            storage.load_workspace(self.path)
        self.backup.write_bytes(b"bad backup")
        with self.assertRaises(ValueError):
            storage.load_workspace(self.path)
        self.assertEqual(self.path.read_bytes(), b"bad primary")
        self.path.unlink()
        with self.assertRaises(ValueError):
            storage.load_workspace(self.path)
        self.assertFalse(self.path.exists())
        self.assertEqual(self.backup.read_bytes(), b"bad backup")

    def test_newer_version_must_not_be_downgraded(self):
        self.save()
        newer = json.loads(self.path.read_bytes())
        newer["version"] += 1
        self.path.write_text(json.dumps(newer), encoding="utf-8")
        with self.assertRaises(ValueError):
            storage.load_workspace(self.path)
        self.assertEqual(json.loads(self.path.read_bytes()), newer)

    def test_corrupt_primary_not_rotated_on_save(self):
        self.save()
        valid = self.backup.read_bytes()
        self.path.write_bytes(b"broken")
        with self.assertRaises(ValueError):
            self.save("new")
        self.assertEqual(self.backup.read_bytes(), valid)
        self.assertEqual(self.path.read_bytes(), b"broken")
        self.path.unlink()
        with self.assertRaises(ValueError):
            self.save("new")
        self.assertEqual(self.backup.read_bytes(), valid)

    def test_failed_writes_keep_valid_workspace(self):
        self.save()
        valid = self.path.read_bytes()
        for method in ("fsync", "replace"):
            with patch.object(storage.os, method, side_effect=OSError("storage unavailable")):
                with self.assertRaises(OSError):
                    self.save("changed")
            self.assertEqual(self.backup.read_bytes(), valid)
            self.assertEqual(self.path.read_bytes(), valid)
            self.assertEqual(set(self.path.parent.iterdir()), {self.path, self.backup})

    def test_failed_primary_replace_preserves_distinct_backup(self):
        self.save("draft 1")
        self.save("draft 2")
        original = os.replace
        revisions = self.path.read_bytes(), self.backup.read_bytes()

        def denied(source, destination):
            if destination == self.path:
                raise PermissionError("Destination in use")
            return original(source, destination)

        with patch.object(storage.os, "replace", side_effect=denied):
            with self.assertRaises(PermissionError):
                self.save("draft 3")
        self.assertEqual((self.path.read_bytes(), self.backup.read_bytes()), revisions)

    def test_recovery_failure_does_not_overwrite_corrupt_primary(self):
        self.save()
        valid = self.backup.read_bytes()
        self.path.write_bytes(b"broken")
        with patch.object(storage.os, "replace", side_effect=PermissionError("read only")):
            with self.assertRaises(PermissionError):
                storage.load_workspace(self.path)
        self.assertEqual(self.path.read_bytes(), b"broken")
        self.assertEqual(self.backup.read_bytes(), valid)

    def test_invalid_settings_never_poison_backup(self):
        self.save()
        valid = self.backup.read_bytes()
        for data in ({"wiring": "no"}, {"lang": False}, {"acceptance": [None]},
                     {"unknown": float("inf")}):
            with self.assertRaises(ValueError):
                storage.save(self.path, self.project, data)
            self.assertEqual(self.path.read_bytes(), valid)
            self.assertEqual(self.backup.read_bytes(), valid)

    def test_data_root_descendants_aliases_and_sibling(self):
        self.save()
        for path in (self.path, self.backup, self.root, self.root / "runs/example.csv",
                     self.root.parent / "Desktop/../MicrowellFlow/interrupted.run"):
            with self.assertRaises(ValueError):
                storage.require_export_path(path, self.root)
        outside = self.root.parent / "MicrowellFlow-exports/測試.json"
        self.assertEqual(storage.require_export_path(outside, self.root), outside.resolve())

    def test_links_do_not_allow_overwriting_internal_records(self):
        self.save()
        link = self.root.parent / "backup-alias.json"
        os.link(self.backup, link)
        with self.assertRaises(ValueError):
            storage.require_export_path(link, self.root)
        alias = self.root.parent / "alias"
        try:
            alias.symlink_to(self.root, target_is_directory=True)
        except OSError:
            if os.name == "nt":
                return  # Windows accounts may lack SeCreateSymbolicLinkPrivilege.
            raise
        with self.assertRaises(ValueError):
            storage.require_export_path(alias / "Desktop/workspace.json", self.root)


if __name__ == "__main__":
    unittest.main()
