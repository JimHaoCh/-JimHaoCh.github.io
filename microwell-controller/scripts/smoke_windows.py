"""Run a built portable ZIP on Windows without opening or commanding hardware."""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

from build_windows import ROOT, extract_zip, sha256, verify_runtime_architecture


def run_checked(command, *, cwd, timeout=120):
    completed = subprocess.run(command, cwd=cwd, capture_output=True, text=True,
                               encoding="utf-8", errors="replace", timeout=timeout)
    if completed.returncode:
        raise RuntimeError(f"Command failed ({completed.returncode}): {command[0]}\n{completed.stdout}\n{completed.stderr}")
    return completed


def verify_checksums(package):
    listed = set()
    for line in (package / "SHA256SUMS.txt").read_text(encoding="utf-8").splitlines():
        expected, relative = line.split("  ", 1)
        path = package / relative
        if not path.resolve().is_relative_to(package.resolve()) or not path.is_file():
            raise ValueError("Invalid checksum path: " + relative)
        if sha256(path) != expected:
            raise ValueError("Package checksum mismatch: " + relative)
        listed.add(relative)
    actual = {path.relative_to(package).as_posix() for path in package.rglob("*") if path.is_file()}
    if actual - {"SHA256SUMS.txt"} != listed:
        raise ValueError("Checksums do not cover the complete package")
    return len(listed)


def smoke(package_zip, arch, report):
    if os.name != "nt":
        raise RuntimeError("Windows execution verification must run on Windows")
    host_arch = platform.machine().lower()
    if arch == "arm64" and host_arch not in ("arm64", "aarch64"):
        raise RuntimeError("ARM64 smoke test requires a native ARM64 Windows runner")
    if arch in ("x64", "x86") and host_arch not in ("amd64", "x86_64"):
        raise RuntimeError("x64/x86 CI smoke tests require an x64 Windows runner")
    lock = json.loads((ROOT / "packaging/windows-runtime-lock.json").read_text(encoding="utf-8"))
    result = {
        "schema": 1, "architecture": arch, "host_architecture": platform.machine(),
        "os": platform.platform(), "checked_at_utc": datetime.now(timezone.utc).isoformat(),
        "package": package_zip.name, "package_sha256": sha256(package_zip),
        "source_commit": os.environ.get("GITHUB_SHA", "local"),
        "hardware_opened": False, "status": "running", "checks": {},
    }
    report.parent.mkdir(parents=True, exist_ok=True)
    try:
        # A relocated, non-ASCII path with spaces exercises the actual launcher.
        with tempfile.TemporaryDirectory(prefix="microwell-smoke-") as temporary:
            extracted = Path(temporary) / "可攜測試 (含空白)"
            extract_zip(package_zip, extracted)
            children = list(extracted.iterdir())
            if len(children) != 1 or not children[0].is_dir():
                raise ValueError("Expected one top-level portable folder")
            package = children[0]
            result["checks"]["checksummed_files"] = verify_checksums(package)
            info = json.loads((package / "BUILD_INFO.json").read_text(encoding="utf-8"))
            if info["architecture"] != arch:
                raise ValueError("Package architecture label is wrong")
            result["version"] = info["version"]
            runtime_lock = lock["architectures"][arch]
            result["checks"]["pe_machines"] = verify_runtime_architecture(package / "runtime", runtime_lock["pe_machine"], runtime_lock.get("upstream_auxiliary_files"))
            runtime = package / "runtime/python.exe"
            probe = (
                "import sys,struct,json,platform,serial,serial.win32,serial.tools.list_ports;"
                "import app,hardware,modbus,executor,power_guard,run_record,http.server,webbrowser;"
                "print(json.dumps({'python':platform.python_version(),'bits':struct.calcsize('P')*8,"
                "'pyserial':serial.VERSION,'application':app.VERSION,'app_path':app.__file__,"
                "'isolated':sys.flags.isolated,'sys_path':sys.path}))"
            )
            runtime_info = json.loads(run_checked([str(runtime), "-X", "utf8", "-B", "-c", probe], cwd=extracted).stdout)
            if runtime_info["python"] != lock["python_version"] or runtime_info["bits"] != lock["architectures"][arch]["bits"]:
                raise ValueError("Wrong runtime version or pointer width")
            if runtime_info["pyserial"] != "3.5" or runtime_info["application"] != info["version"] or not runtime_info["isolated"]:
                raise ValueError("Bundled dependencies/version/isolation are wrong")
            if Path(runtime_info["app_path"]).resolve() != (package / "app/app.py").resolve():
                raise ValueError("Runtime imported app.py outside the portable package")
            result["checks"]["runtime_imports"] = runtime_info

            # Existing backend tests replace transport with fakes; no physical
            # COM port is opened. Run under the very same packaged interpreter.
            tests = run_checked([str(runtime), "-X", "utf8", "-B", "-m", "unittest", "discover",
                                 "-s", str(ROOT / "tests"), "-p", "test_*.py"], cwd=extracted)
            result["checks"]["python_tests"] = (tests.stdout + tests.stderr).strip()

            stdout_path = extracted / "launcher.stdout.txt"
            stderr_path = extracted / "launcher.stderr.txt"
            with stdout_path.open("wb") as out, stderr_path.open("wb") as err:
                # cmd performs the same .cmd path handling used by a double click.
                launcher = package / "Start_Microwell.cmd"
                comspec = os.environ.get("COMSPEC", r"C:\Windows\System32\cmd.exe")
                command = f'"{comspec}" /d /s /c ""{launcher}" --no-browser --port 0"'
                process = subprocess.Popen(command,
                                           cwd=extracted, stdout=out, stderr=err,
                                           creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
                try:
                    origin = None
                    deadline = time.monotonic() + 30
                    while time.monotonic() < deadline:
                        text = stdout_path.read_text(encoding="utf-8", errors="replace")
                        found = re.search(r"http://127\.0\.0\.1:\d+", text)
                        if found:
                            origin = found.group(0)
                            break
                        if process.poll() is not None:
                            raise RuntimeError("Launcher terminated before serving HTTP: " + text + stderr_path.read_text(encoding="utf-8", errors="replace"))
                        time.sleep(0.1)
                    if origin is None:
                        raise RuntimeError("Launcher failed to produce a localhost URL: " + stderr_path.read_text(encoding="utf-8", errors="replace"))
                    http_checks = {}
                    # /api/ports is deliberately not requested: only static
                    # files and info are necessary to prove the packaged UI.
                    scripts = ("i18n.js", "core.js", "archive.js", "flowmap.js", "templates.js", "prime.js", "calibration.js", "inventory.js", "liquids.js", "acceptance.js", "dashboard.js", "tubeprofiles.js", "tubing.js", "app.js")
                    for path in ("/", "/style.css", *("/" + name for name in scripts), "/api/info", "/api/run-status"):
                        with urllib.request.urlopen(origin + path, timeout=10) as response:
                            body = response.read()
                            if response.status != 200 or not body:
                                raise RuntimeError("Missing HTTP resource: " + path)
                            http_checks[path] = {"status": response.status, "bytes": len(body), "content_type": response.headers.get("Content-Type")}
                            if path == "/api/run-status":
                                status = json.loads(body)
                                if status["state"] != "idle" or status["recoveryRequired"] or status["sleepProtected"]:
                                    raise RuntimeError("The isolated test service did not start idle.")
                                http_checks[path]["idle"] = True
                            if path == "/":
                                markup = body.decode("utf-8")
                                if any(f'id="lang-{language}"' not in markup for language in ("en", "zh")) or any(
                                    f'id="{panel}-panel"' not in markup for panel in ("protocol", "tubing", "tools", "run", "setup", "history")
                                ):
                                    raise ValueError("Packaged UI is missing the language selector or a workspace")
                                if tuple(re.findall(r'<script\s+src="([^"]+)"', markup)) != scripts:
                                    raise ValueError("Packaged UI has missing or misordered scripts")
                                controls = ("tool-dead", "tool-liquid", "tool-rate", "tool-stock", "experiment-id", "add-checkpoint", "hw-confirm-checkpoint", "history-export-json")
                                if any(f'id="{control}"' not in markup for control in controls):
                                    raise ValueError("Missing experiment, checkpoint or history controls")
                                http_checks[path]["bilingual_workspaces"] = True
                            if path == "/api/info":
                                api_info = json.loads(body)
                                if api_info["version"] != info["version"] or api_info["hardware_execution_ready"] is not True or api_info["hardware_validated"] is not False:
                                    raise ValueError("Packaged server reports an unexpected version or execution mode")
                                required = {"segmented_priming", "manual_checkpoint", "run_archive", "inventory_guard", "start_interlock", "segment_diameters"}
                                if not required.issubset(api_info["capabilities"]):
                                    raise ValueError("Packaged server is missing required flow controls")
                                http_checks[path]["verified_capabilities"] = sorted(required)
                    result["checks"]["launcher_http"] = http_checks
                    result["checks"]["non_ascii_relocated_path"] = "passed"
                finally:
                    # Terminate this launcher and its Python child only. This
                    # is CI process cleanup, not a pump STOP acknowledgement.
                    subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], capture_output=True, timeout=15)
                    process.wait(timeout=15)
        result["status"] = "passed"
    except Exception as exc:
        result["status"] = "failed"
        result["error"] = f"{type(exc).__name__}: {exc}"
        raise
    finally:
        report.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Windows {arch}: native runtime + bundled backend tests + launcher HTTP smoke passed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package", type=Path, required=True)
    parser.add_argument("--arch", choices=("arm64", "x64", "x86"), required=True)
    parser.add_argument("--report", type=Path, required=True)
    args = parser.parse_args()
    smoke(args.package.resolve(), args.arch, args.report.resolve())


if __name__ == "__main__":
    main()
