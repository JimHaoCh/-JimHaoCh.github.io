"""Exercise Setup and its shortcuts in a fresh Windows CI profile. No COM access."""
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
import urllib.request
import zipfile

from build_windows import application_version, pe_machine, sha256
from smoke_windows import run_checked, verify_checksums


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def registration():
    import winreg
    key = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\MicrowellFlow_is1"
    for view in (winreg.KEY_WOW64_32KEY, winreg.KEY_WOW64_64KEY):
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key, 0, winreg.KEY_READ | view) as entry:
                return winreg.QueryValueEx(entry, "UninstallString")[0]
        except FileNotFoundError:
            pass
    return None


def shortcuts():
    # WScript.Shell reads some fields through the ANSI interface. Use the
    # Windows Unicode IShellLinkW methods which Explorer uses for non-ASCII paths.
    import ctypes as ct
    from uuid import UUID

    def guid(value):
        return ct.create_string_buffer(UUID(value).bytes_le)

    def invoke(obj, index, types=(), args=()):
        vtable = ct.cast(obj, ct.POINTER(ct.POINTER(ct.c_void_p))).contents
        method = ct.WINFUNCTYPE(ct.c_long, ct.c_void_p, *types)(vtable[index])
        hr = method(obj, *args)
        if hr < 0:
            raise OSError(f"Shell link method {index} failed ({hr & 0xffffffff:#x})")

    ole = ct.OleDLL("ole32")
    clsid = guid("00021401-0000-0000-C000-000000000046")
    iid_link = guid("000214F9-0000-0000-C000-000000000046")
    iid_file = guid("0000010B-0000-0000-C000-000000000046")
    links = []
    ole.CoInitialize(None)
    try:
        for csidl in (2, 16):  # CSIDL_PROGRAMS and CSIDL_DESKTOPDIRECTORY
            buf = ct.create_unicode_buffer(32768)
            require(ct.windll.shell32.SHGetFolderPathW(None, csidl, None, 0, buf) == 0,
                    "Could not find user shell folder")
            path = Path(buf.value) / "Microwell Flow.lnk"
            link = {"path": str(path)}
            links.append(link)
            if not path.exists():
                continue
            shell, file = ct.c_void_p(), ct.c_void_p()
            ole.CoCreateInstance(clsid, None, 1, iid_link, ct.byref(shell))
            try:
                invoke(shell, 0, (ct.c_void_p, ct.c_void_p), (iid_file, ct.byref(file)))  # QueryInterface
                try:
                    invoke(file, 5, (ct.c_wchar_p, ct.c_uint), (str(path), 0))  # IPersistFile.Load
                finally:
                    invoke(file, 2)  # Release
                for key, index in (("target", 3), ("cwd", 8), ("args", 10)):
                    buf.value = ""
                    types = (ct.c_wchar_p, ct.c_int)
                    args = (buf, len(buf))
                    if key == "target":  # IShellLinkW.GetPath also takes find data and flags.
                        types += (ct.c_void_p, ct.c_uint)
                        args += (None, 0)
                    invoke(shell, index, types, args)
                    link[key] = buf.value
            finally:
                invoke(shell, 2)
    finally:
        ct.windll.ole32.CoUninitialize()
    return links


def verify_install(folder, package, arch, commit):
    payload = folder / "payload"
    require((folder / "Microwell.ico").is_file(), "Missing installed icon")
    require(Path((registration() or "").strip('"')).samefile(folder / "unins000.exe"),
            "Wrong per-user uninstall registration")
    count = verify_checksums(payload)
    info = json.loads((payload / "BUILD_INFO.json").read_bytes())
    require((info["architecture"], info["version"], info["source_commit"]) ==
            (arch, application_version(), commit), "Wrong payload selected")
    machine = pe_machine(payload / "runtime/python.exe")
    require(machine == {"arm64": 0xAA64, "x64": 0x8664, "x86": 0x014C}[arch], "Wrong runtime CPU")
    with zipfile.ZipFile(package) as archive:
        prefix = package.stem + "/"
        require(len(archive.namelist()) == count + 1, "Unexpected installed file count")
        for name in archive.namelist():
            require(name.startswith(prefix), "Unexpected portable archive layout")
            relative = name[len(prefix):]
            if relative == "BUILD_INFO.json":
                require(json.loads(archive.read(name)) == info, "Build metadata mismatch")
            elif relative != "SHA256SUMS.txt":
                require((payload / relative).read_bytes() == archive.read(name), "Mismatch: " + relative)
    return {"checksummed_files": count, "pe_machine": f"0x{machine:04X}", "portable_match": True}


def launch(folder, links, checks, install):
    for link in links:
        print("Inspecting shortcut", ascii(link), flush=True)
        script = re.fullmatch(r'-X utf8 -B "([^"]+)"', link.get("args", ""))
        require(Path(link["path"]).is_file() and Path(link["cwd"]).samefile(folder)
                and Path(link["target"]).samefile(folder / "payload/runtime/python.exe")
                and script and Path(script[1]).samefile(folder / "launcher.py"),
                f"Incorrect installed shortcut: {link}")
    checks["shortcuts"] = ["Start menu", "Desktop"]
    # Use the actual shortcut command line, suppressing the browser for unattended CI.
    command = f'"{links[0]["target"]}" {links[0]["args"]} --no-browser --port 0'
    log = folder.parent / "launcher.log"
    with log.open("wb") as output:
        service = subprocess.Popen(command, cwd=links[0]["cwd"], stdout=output,
                                   stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
        try:
            deadline = time.monotonic() + 30
            while True:
                text = log.read_text(encoding="utf-8", errors="replace")
                match = re.search(r"http://127\.0\.0\.1:\d+", text)
                if match:
                    break
                require(service.poll() is None and time.monotonic() < deadline,
                        "Shortcut launch failed: " + text)
                time.sleep(0.1)

            def get(path):
                with urllib.request.urlopen(match.group() + path, timeout=10) as response:
                    require(response.status == 200, "HTTP check failed: " + path)
                    return response.read()

            require(get("/") == (folder / "payload/app/web/index.html").read_bytes(), "Unexpected UI")
            info = json.loads(get("/api/info"))
            require(info["version"] == application_version() and not info["hardware_validated"],
                    "Unexpected local service")
            checks["ui_and_info"] = "passed"
            duplicate = subprocess.run(command, cwd=folder, capture_output=True, timeout=15,
                                       stdin=subprocess.DEVNULL)
            require(duplicate.returncode == 2 and b"already running" in duplicate.stderr.lower(),
                    f"Duplicate launch not rejected: {duplicate.returncode} {duplicate.stderr!r}")
            blocked = subprocess.run(install, cwd=folder.parent, capture_output=True, timeout=30)
            require(blocked.returncode != 0, "Setup should not overwrite a running controller")
            checks["install_blocked_while_running"] = True
            status = json.loads(get("/api/run-status"))
            require(service.poll() is None and status["state"] == "idle" and not status["recoveryRequired"],
                    "Original service did not remain idle")
            checks["duplicate_rejected_original_idle"] = True
        finally:
            # Only the isolated idle CI process, with no serial equipment attached.
            if service.poll() is None:
                service.terminate()
            service.wait(timeout=15)


def smoke(setup, arch, package, report):
    host = platform.machine()
    expected = ("arm64", "aarch64") if arch == "arm64" else ("amd64", "x86_64")
    require(os.name == "nt" and host.lower() in expected, "Use the matching clean Windows CI runner")
    checks = {}
    result = {
        "schema": 1, "architecture": arch, "host_architecture": host, "os": platform.platform(),
        "checked_at_utc": datetime.now(timezone.utc).isoformat(), "version": application_version(),
        "setup": setup.name, "setup_sha256": sha256(setup), "package_sha256": sha256(package),
        "source_commit": os.environ.get("GITHUB_SHA", "local"),
        "hardware_opened": False, "status": "failed", "checks": checks,
    }
    report.parent.mkdir(parents=True, exist_ok=True)
    try:
        manifest = json.loads(setup.with_suffix(".build.json").read_bytes())
        require(manifest["source_commit"] == result["source_commit"]
                and manifest["sha256"] == result["setup_sha256"]
                and manifest["version"] == result["version"], "Unexpected setup build")
        data = Path(os.environ["LOCALAPPDATA"]) / "MicrowellFlow"
        require(not registration() and not any(Path(link["path"]).exists() for link in shortcuts())
                and not (data / "interrupted.run").exists(), "Refusing to touch an existing installation")
        runs = data / "runs"
        runs.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="mw-setup-") as tmp, \
                tempfile.NamedTemporaryFile(dir=runs, delete=False, suffix=".sentinel") as handle:
            marker = Path(handle.name)
            handle.write(b"preserve user data")
            handle.close()
            folder = Path(tmp) / "安裝測試 (含空白)"
            silent = ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"]
            install = [str(setup), *silent, "/SP-", "/TASKS=desktopicon", f"/DIR={folder}"]
            if arch == "x86":
                install.append("/MWARCH=x86")  # Exercise the 32-bit payload under WOW64.
            checks["automatic_selection"] = arch != "x86"
            uninstall = folder / "unins000.exe"
            try:
                run_checked([*install, "/LANG=zhTW"], cwd=tmp)
                checks["install_zhTW"] = verify_install(folder, package, arch, result["source_commit"])
                links = shortcuts()
                launch(folder, links, checks, install)
                # Prove the second installation really restores a missing shipped file.
                (folder / "payload/app/web/style.css").unlink()
                run_checked([*install, "/LANG=en"], cwd=tmp)
                checks["repair_en"] = verify_install(folder, package, arch, result["source_commit"])
                require(marker.read_bytes() == b"preserve user data", "Repair changed user data")
            finally:
                try:
                    if uninstall.is_file():
                        run_checked([str(uninstall), *silent], cwd=tmp)
                        # Inno's cleanup helper may briefly outlive the uninstaller.
                        deadline = time.monotonic() + 20
                        while uninstall.exists() and time.monotonic() < deadline:
                            time.sleep(0.2)
                        require(not uninstall.exists(), "Uninstaller was not removed")
                    require(marker.read_bytes() == b"preserve user data", "Uninstall changed user data")
                finally:
                    marker.unlink(missing_ok=True)
            require(not registration() and not (folder / "payload").exists()
                    and not (folder / "launcher.py").exists() and not (folder / "Microwell.ico").exists()
                    and not any(Path(link["path"]).exists() for link in links),
                    "Uninstall left application files, registration or shortcuts")
            checks.update(uninstall="passed", user_data_preserved=True)
        result["status"] = "passed"
    except Exception as exc:
        result["error"] = f"{type(exc).__name__}: {exc}"
        raise
    finally:
        report.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Windows {arch}: install, shortcut launch, duplicate guard, repair and uninstall passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--setup", type=Path, required=True)
    parser.add_argument("--arch", choices=("arm64", "x64", "x86"), required=True)
    parser.add_argument("--package", type=Path, required=True)
    parser.add_argument("--report", type=Path, required=True)
    args = parser.parse_args()
    smoke(args.setup.resolve(), args.arch, args.package.resolve(), args.report.resolve())
