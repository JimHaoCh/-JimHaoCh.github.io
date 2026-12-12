"""Create Windows portable distributions with hash-pinned native CPython.

This builder is platform independent. Running it is not a Windows runtime test;
scripts/smoke_windows.py must run the resulting ZIP on the matching Windows CI.
No pip, PyInstaller, compiler, or serial hardware is used by this build.
"""
from __future__ import annotations

import argparse
import ast
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
LOCK_FILE = ROOT / "packaging" / "windows-runtime-lock.json"


def sha256(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def application_version(root=ROOT):
    tree = ast.parse((root / "app.py").read_text(encoding="utf-8"))
    for item in tree.body:
        if isinstance(item, ast.Assign) and any(
            isinstance(target, ast.Name) and target.id == "VERSION" for target in item.targets
        ):
            value = ast.literal_eval(item.value)
            if isinstance(value, str) and re.fullmatch(r"\d+\.\d+\.\d+", value):
                return value
    raise ValueError("app.py must define a semantic VERSION string")


def download_pinned(item, cache):
    if not re.fullmatch(r"[a-f0-9]{64}", item["sha256"]):
        raise ValueError("Invalid SHA-256 lock")
    url = item["url"]
    if not url.startswith(("https://www.python.org/", "https://files.pythonhosted.org/")):
        raise ValueError("Build downloads must use the pinned upstream HTTPS sources")
    cache.mkdir(parents=True, exist_ok=True)
    destination = cache / url.rsplit("/", 1)[-1]
    if not destination.exists():
        temporary = destination.with_name(destination.name + ".part")
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "Microwell-Build/0.1.6"})
            with urllib.request.urlopen(request, timeout=60) as response, temporary.open("wb") as output:
                shutil.copyfileobj(response, output)
            if sha256(temporary) != item["sha256"]:
                raise ValueError("Downloaded SHA-256 mismatch: " + destination.name)
            temporary.replace(destination)
        finally:
            temporary.unlink(missing_ok=True)
    if sha256(destination) != item["sha256"]:
        raise ValueError("Cached SHA-256 mismatch: " + destination.name)
    return destination


def extract_zip(source, destination):
    """Reject absolute/traversing members before extracting pinned ZIPs."""
    destination.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(source) as archive:
        for entry in archive.infolist():
            name = entry.filename.replace("\\", "/")
            path = PurePosixPath(name)
            if path.is_absolute() or ".." in path.parts or any(":" in part for part in path.parts):
                raise ValueError("Unsafe archive entry: " + entry.filename)
            if (entry.external_attr >> 16) & 0o170000 == 0o120000:
                raise ValueError("Symbolic links are not accepted in build archives")
        archive.extractall(destination)


def pe_machine(path):
    with Path(path).open("rb") as source:
        if source.read(2) != b"MZ":
            raise ValueError("Not a PE executable: " + str(path))
        source.seek(0x3C)
        offset = struct.unpack("<I", source.read(4))[0]
        source.seek(offset)
        if source.read(4) != b"PE\0\0":
            raise ValueError("Missing PE signature: " + str(path))
        return struct.unpack("<H", source.read(2))[0]


def verify_runtime_architecture(runtime, expected_machine, upstream_auxiliary_files=None):
    upstream_auxiliary_files = upstream_auxiliary_files or {}
    checked = {}
    for path in sorted(runtime.iterdir()):
        if path.suffix.lower() in (".exe", ".dll", ".pyd"):
            actual = pe_machine(path)
            auxiliary = upstream_auxiliary_files.get(path.name)
            if auxiliary:
                if actual != auxiliary["pe_machine"] or sha256(path) != auxiliary["sha256"]:
                    raise ValueError("Upstream auxiliary DLL changed: " + path.name)
            elif actual != expected_machine:
                raise ValueError(f"Wrong CPU architecture in {path.name}: {actual:#06x}")
            checked[path.name] = f"0x{actual:04X}"
    if "python.exe" not in checked:
        raise ValueError("Runtime is missing python.exe")
    return checked


def configure_isolated_runtime(runtime):
    files = list(runtime.glob("python*._pth"))
    if len(files) != 1:
        raise ValueError("Expected exactly one embeddable Python _pth file")
    stdlib = files[0].stem + ".zip"
    if not (runtime / stdlib).is_file():
        raise ValueError("Embeddable standard-library ZIP is missing")
    # Keep registry/PYTHONPATH/site-packages isolation. All paths are relative to
    # this _pth file, so spaces, non-ASCII paths and other Python installs work.
    files[0].write_text(
        f"{stdlib}\n.\n../app\n../vendor\n# Deliberately isolated; do not import site.\n",
        encoding="utf-8",
    )


def write_zip(source, output):
    """Use stable ZIP metadata; input contents and commit determine the output."""
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for path in sorted(source.rglob("*")):
            if not path.is_file():
                continue
            name = (Path(source.name) / path.relative_to(source)).as_posix()
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            archive.writestr(info, path.read_bytes())


def build(arch, output_dir, cache_dir):
    lock = json.loads(LOCK_FILE.read_text(encoding="utf-8"))
    runtime_lock = lock["architectures"][arch]
    version = application_version()
    name = f"Microwell_Controller_v{version}_Windows_{arch}"
    python_zip = download_pinned(runtime_lock, cache_dir)
    serial_wheel = download_pinned(lock["pyserial"], cache_dir)
    subprocess.run([sys.executable, str(ROOT / "build_portable.py")], check=True)
    offline_html = ROOT / f"Microwell_Controller_v{version}.html"
    if not offline_html.is_file():
        raise ValueError("Offline HTML version does not match app.VERSION")
    output_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="microwell-build-") as temporary:
        package = Path(temporary) / name
        package.mkdir()
        runtime = package / "runtime"
        extract_zip(python_zip, runtime)
        architecture_check = verify_runtime_architecture(runtime, runtime_lock["pe_machine"], runtime_lock.get("upstream_auxiliary_files"))
        configure_isolated_runtime(runtime)
        extract_zip(serial_wheel, package / "vendor")
        app_dir = package / "app"
        app_dir.mkdir()
        for filename in ("app.py", "hardware.py", "modbus.py", "executor.py", "power_guard.py", "run_record.py",
                         "README.md", "README_zh-TW.md", "requirements-hardware.txt"):
            shutil.copy2(ROOT / filename, app_dir / filename)
        for directory in ("web", "docs", "examples"):
            shutil.copytree(ROOT / directory, app_dir / directory,
                            ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
        shutil.copy2(offline_html, package / offline_html.name)
        for filename in ("Start_Microwell.cmd", "README_Windows.txt", "README_Windows_zh-TW.txt"):
            content = (ROOT / "packaging" / filename).read_text(encoding="utf-8")
            (package / filename).write_bytes(content.replace("\r\n", "\n").replace("\n", "\r\n").encode("utf-8"))
        commit = os.environ.get("GITHUB_SHA", "local")
        if commit != "local" and not re.fullmatch(r"[a-fA-F0-9]{40}", commit):
            raise ValueError("GITHUB_SHA is not a full commit identifier")
        info = {
            "application": "Microwell Controller", "version": version, "architecture": arch,
            "pointer_bits": runtime_lock["bits"], "source_commit": commit,
            "build_method": "official-cpython-embeddable-with-vendored-pyserial",
            "python_version": lock["python_version"],
            "python_archive": runtime_lock["url"],
            "python_archive_sha256": runtime_lock["sha256"],
            "pyserial_version": lock["pyserial"]["version"],
            "pyserial_wheel_sha256": lock["pyserial"]["sha256"],
            "pe_machine_verified": architecture_check,
            "upstream_auxiliary_files": runtime_lock.get("upstream_auxiliary_files", {}),
            "hardware_execution_ready": True,
            "hardware_validated": False,
            "runtime_test": "See the separately generated Windows smoke report; building alone does not test execution.",
        }
        (package / "BUILD_INFO.json").write_text(json.dumps(info, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        lines = [f"{sha256(path)}  {path.relative_to(package).as_posix()}" for path in sorted(package.rglob("*")) if path.is_file()]
        (package / "SHA256SUMS.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
        result = output_dir / (name + ".zip")
        write_zip(package, result)
    (output_dir / (name + ".zip.sha256")).write_text(f"{sha256(result)}  {result.name}\n", encoding="utf-8")
    (output_dir / (name + ".build.json")).write_text(json.dumps(info, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(result)
    print(f"SHA-256: {sha256(result)}")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--arch", choices=("arm64", "x64", "x86"), required=True)
    parser.add_argument("--output-dir", type=Path, default=ROOT / "dist")
    parser.add_argument("--cache-dir", type=Path, default=ROOT / ".build-downloads")
    args = parser.parse_args()
    build(args.arch, args.output_dir.resolve(), args.cache_dir.resolve())


if __name__ == "__main__":
    main()
