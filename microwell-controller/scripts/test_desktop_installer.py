"""Install and exercise the native desktop application on a clean Windows CI host.

No serial devices are accessed. The UI smoke mode runs with simulated devices.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import platform
import subprocess
import tempfile
import time

from build_windows import pe_machine, sha256
from smoke_windows import run_checked, verify_checksums


VERSION = "0.3.3"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def registration():
    import winreg
    key = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\MicrowellFlowDesktop_is1"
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
            path = Path(buf.value) / "Microwell Flow Desktop.lnk"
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


def verify_install(folder, arch, commit):
    payload = folder / "payload"
    require((folder / "Microwell.ico").is_file(), "Missing installed icon")
    require(Path((registration() or "").strip('"')).samefile(folder / "unins000.exe"),
            "Wrong per-user uninstall registration")
    count = verify_checksums(payload)
    info = json.loads((payload / "BUILD_INFO.json").read_bytes())
    require((info["architecture"], info["version"], info["source_commit"]) ==
            (arch, VERSION, commit), "Wrong payload selected")
    require((payload / "app/desktop/widgets.py").is_file() and
            (payload / "app/desktop/diagnostics.py").is_file() and
            (payload / "app/desktop/__main__.py").is_file(), "Missing desktop front end")
    require(not (payload / "app/web").exists() and not (folder / "launcher.py").exists(),
            "Legacy browser launcher or web UI was installed")
    machine = pe_machine(payload / "runtime/MicrowellFlow.exe")
    require(machine == {"arm64": 0xAA64, "x64": 0x8664, "x86": 0x014C}[arch], "Wrong runtime CPU")
    return {"checksummed_files": count, "pe_machine": f"0x{machine:04X}", "native_ui": True}


def wait_report(process, output, log):
    deadline = time.monotonic() + 75
    while True:
        if output.exists():
            try:
                return json.loads(output.read_bytes())
            except (OSError, ValueError):
                # Allow the application to finish writing if we observed creation.
                pass
        if process.poll() is not None or time.monotonic() >= deadline:
            details = log.read_text(encoding="utf-8", errors="replace")[-2000:]
            raise RuntimeError(f"Missing desktop UI report, exit={process.poll()}. {details}")
        time.sleep(0.2)


def launch(folder, links, checks, install, arch, report):
    for link in links:
        print("Inspecting shortcut", ascii(link), flush=True)
        require(Path(link["path"]).is_file() and Path(link["cwd"]).samefile(folder)
                and Path(link["target"]).samefile(folder / "payload/runtime/MicrowellFlow.exe")
                and link["args"] == "-X utf8 -B -m desktop",
                f"Incorrect installed shortcut: {link}")
    checks["shortcuts"] = ["Start menu", "Desktop"]
    hold = folder.parent / "keep desktop open"
    hold.touch(exist_ok=False)
    output = report.with_suffix(".ui.json")
    require(not output.exists(), "Use a fresh directory for this UI smoke report")
    log = report.with_suffix(".launcher.log")
    # Resolve the target, arguments and working directory from the real shortcuts.
    # Only add testing flags. Removing hold lets the original GUI shut down normally.
    def command(link, path):
        return [link["target"], *link["args"].split(), "--smoke", str(path), "--hold", str(hold)]

    with log.open("wb") as stream:
        process = subprocess.Popen(command(links[0], output), cwd=links[0]["cwd"],
                                   stdout=stream, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
        try:
            ui = wait_report(process, output, log)
            checks["ui"] = ui
            require(ui["status"] == "passed" and ui["arch"] == arch and ui["version"] == VERSION,
                    "Native UI smoke check failed: " + ascii(ui)[:3500])
            require({"diagnostic-read-export-zh", "diagnostic-read-export-en"} <= set(ui["checks"]),
                    "Missing bilingual read-only diagnostic checks")
            require(process.poll() is None, "Original window exited prematurely")
            second = subprocess.run(command(links[1], folder.parent / "duplicate.json"),
                                    cwd=links[1]["cwd"], capture_output=True,
                                    timeout=20, stdin=subprocess.DEVNULL)
            require(second.returncode == 2,
                    f"Duplicate launch not rejected: {second.returncode} {second.stderr!r}")
            checks["duplicate_rejected"] = True
            blocked = subprocess.run(install, cwd=folder.parent, capture_output=True, timeout=30)
            require(blocked.returncode != 0, "Setup should not overwrite a running controller")
            require(process.poll() is None, "Original desktop application was closed by setup")
            checks["install_blocked_while_running"] = True
        finally:
            hold.unlink(missing_ok=True)
            try:
                process.wait(timeout=20)
            except subprocess.TimeoutExpired:
                # Only this test process in a disposable Windows CI session.
                process.terminate()
                process.wait(timeout=10)
                raise
        require(process.returncode == 0, f"GUI shutdown failed with code {process.returncode}")
        checks["clean_close"] = True


def verify_normal_launch(folder, link, checks):
    """Run the unchanged shortcut command twice. Close only its own GUI window."""
    import ctypes as ct
    from ctypes import wintypes as wt
    user = ct.WinDLL("user32", use_last_error=True)
    callback = ct.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    user.EnumWindows.argtypes = [callback, wt.LPARAM]
    user.GetWindowThreadProcessId.argtypes = [wt.HWND, ct.POINTER(wt.DWORD)]
    user.GetWindowTextW.argtypes = [wt.HWND, wt.LPWSTR, ct.c_int]
    user.IsWindowVisible.argtypes = [wt.HWND]
    user.PostMessageW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
    with tempfile.TemporaryDirectory(dir=folder.parent, prefix="local-") as temp:
        workspace = Path(temp) / "MicrowellFlow/Desktop/workspace.json"
        for language in ("zh", "en"):
            env = dict(os.environ, LOCALAPPDATA=temp)
            process = subprocess.Popen([link["target"], *link["args"].split()],
                                       cwd=link["cwd"], env=env, stdin=subprocess.DEVNULL)
            windows = []
            @callback
            def find(hwnd, _):
                pid = wt.DWORD()
                user.GetWindowThreadProcessId(hwnd, ct.byref(pid))
                if pid.value == process.pid and user.IsWindowVisible(hwnd):
                    title = ct.create_unicode_buffer(256)
                    user.GetWindowTextW(hwnd, title, len(title))
                    if title.value.startswith("Microwell Flow Desktop") and VERSION in title.value:
                        windows.append(hwnd)
                return True

            try:
                deadline = time.monotonic() + 20
                while not windows and time.monotonic() < deadline and process.poll() is None:
                    user.EnumWindows(find, 0)
                    time.sleep(0.1)
                require(len(windows) == 1, "Expected a single dedicated application window")
                require(user.PostMessageW(windows[0], 0x0010, 0, 0), "WM_CLOSE failed")
                require(process.wait(timeout=15) == 0, "Normal desktop exit failed")
            finally:
                if process.poll() is None:
                    process.terminate()
                    process.wait(timeout=10)
            data = json.loads(workspace.read_bytes())
            require(data["format"] == "microwell-desktop" and
                    data["settings"].get("lang", "zh") == language, "Lost user preferences")
            if language == "zh":
                data["settings"]["lang"] = "en"
                data["draft"]["name"] = "桌面測試 01"
                workspace.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
            else:
                require(data["draft"]["name"] == "桌面測試 01", "Previous draft not restored")
        checks["ordinary_launch_close_reopen"] = True


def smoke(setup, arch, report):
    host = platform.machine()
    expected = ("arm64", "aarch64") if arch == "arm64" else ("amd64", "x86_64")
    require(os.name == "nt" and host.lower() in expected, "Use the matching clean Windows CI runner")
    checks = {}
    result = {
        "schema": 1, "architecture": arch, "host_architecture": host, "os": platform.platform(),
        "checked_at_utc": datetime.now(timezone.utc).isoformat(), "version": VERSION,
        "setup": setup.name, "setup_sha256": sha256(setup),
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
                checks["install_zhTW"] = verify_install(folder, arch, result["source_commit"])
                links = shortcuts()
                launch(folder, links, checks, install, arch, report)
                verify_normal_launch(folder, links[0], checks)
                # Prove the second installation really restores a missing shipped file.
                (folder / "payload/app/desktop/widgets.py").unlink()
                run_checked([*install, "/LANG=en"], cwd=tmp)
                checks["repair_en"] = verify_install(folder, arch, result["source_commit"])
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
                    and not (folder / "Microwell.ico").exists()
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
    parser.add_argument("--report", type=Path, required=True)
    args = parser.parse_args()
    smoke(args.setup.resolve(), args.arch, args.report.resolve())
