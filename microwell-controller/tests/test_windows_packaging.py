"""Build integrity tests run without network access or physical devices."""
import importlib.util
from pathlib import Path
import struct
import tempfile
import unittest
import zipfile

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/build_windows.py"
SPEC = importlib.util.spec_from_file_location("microwell_windows_builder", SCRIPT)
builder = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(builder)


def fake_pe(machine):
    data = bytearray(72)
    data[:2] = b"MZ"
    struct.pack_into("<I", data, 0x3C, 64)
    data[64:68] = b"PE\0\0"
    struct.pack_into("<H", data, 68, machine)
    return data


class WindowsPackagingTests(unittest.TestCase):
    def test_architecture_mismatch_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            runtime = Path(temporary)
            (runtime / "python.exe").write_bytes(fake_pe(0xAA64))
            self.assertEqual(builder.verify_runtime_architecture(runtime, 0xAA64), {"python.exe": "0xAA64"})
            with self.assertRaisesRegex(ValueError, "Wrong CPU"):
                builder.verify_runtime_architecture(runtime, 0x8664)

    def test_upstream_auxiliary_requires_its_exact_pinned_contents(self):
        with tempfile.TemporaryDirectory() as temporary:
            runtime = Path(temporary)
            (runtime / "python.exe").write_bytes(fake_pe(0xAA64))
            auxiliary = runtime / "vcruntime140_1.dll"
            auxiliary.write_bytes(fake_pe(0x8664))
            lock = {auxiliary.name: {"pe_machine": 0x8664, "sha256": builder.sha256(auxiliary)}}
            self.assertEqual(builder.verify_runtime_architecture(runtime, 0xAA64, lock)[auxiliary.name], "0x8664")
            auxiliary.write_bytes(fake_pe(0x8664) + b"changed")
            with self.assertRaisesRegex(ValueError, "auxiliary DLL changed"):
                builder.verify_runtime_architecture(runtime, 0xAA64, lock)

    def test_corrupt_cached_runtime_fails_closed(self):
        with tempfile.TemporaryDirectory() as temporary:
            cache = Path(temporary)
            (cache / "fixture.zip").write_bytes(b"tampered")
            with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
                builder.download_pinned({"url": "https://www.python.org/fixture.zip", "sha256": "0" * 64}, cache)

    def test_archive_traversal_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            for name in ("../outside.txt", "C:/outside.txt", "/outside.txt", "..\\outside.txt"):
                with self.subTest(name=name):
                    source = directory / "invalid.zip"
                    with zipfile.ZipFile(source, "w") as archive:
                        archive.writestr(name, "bad")
                    with self.assertRaisesRegex(ValueError, "Unsafe archive"):
                        builder.extract_zip(source, directory / "extract")

    def test_isolated_paths_include_local_app_and_vendored_serial(self):
        with tempfile.TemporaryDirectory() as temporary:
            runtime = Path(temporary)
            (runtime / "python314._pth").write_text("python314.zip\n.\n")
            (runtime / "python314.zip").touch()
            builder.configure_isolated_runtime(runtime)
            content = (runtime / "python314._pth").read_text()
            self.assertEqual([line for line in content.splitlines() if not line.startswith("#")],
                             ["python314.zip", ".", "../app", "../vendor"])
            self.assertNotIn("\nimport site", content)


if __name__ == "__main__":
    unittest.main()
