"""Windowed launcher. The installed shortcut invokes the isolated GUI executable."""
import argparse
import ctypes
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import traceback

from desktop import VERSION


def report_problem(text):
    if sys.platform == "win32":
        ctypes.windll.user32.MessageBoxW(None, str(text), "Microwell Flow Desktop", 0x30)
    elif sys.stderr:
        print(text, file=sys.stderr)


def unique():
    if sys.platform != "win32":
        return True
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateMutexW.argtypes = (wintypes.LPVOID, wintypes.BOOL, wintypes.LPCWSTR)
    kernel.CreateMutexW.restype = wintypes.HANDLE
    ctypes.set_last_error(0)
    # Shared with the 0.2.1 installed controller. Retain handle until process exit.
    handle = kernel.CreateMutexW(None, False, "MicrowellFlow.Controller.021")
    err = ctypes.get_last_error()
    if not handle:
        raise ctypes.WinError(err)
    return err != 183


def smoke(app, output, hold, errors):
    from desktop import scalecheck, uitest
    from desktop.capture import capture
    root = app.root
    report = {"arch": os.environ.get("MW_ARCH", "linux"), "version": VERSION,
              "hardware_opened": False, "screenshots": [], "status": "failed",
              "tk": root.tk.call("info", "patchlevel")}
    build = Path(sys.executable).resolve().parent.parent / "BUILD_INFO.json"
    if sys.platform == "win32":
        report["arch"] = json.loads(build.read_bytes())["architecture"]
    root.geometry("1350x850+0+0")
    root.update()
    def screenshot(name):
        if capture(root, output.parent / (name + ".png")):
            report["screenshots"].append(name)
    app.record_demo = os.environ.get("MW_RECORD_DEMO") == "1" and report["arch"] == "x64"
    app.capture = screenshot
    app.layout_metrics = report["widths"] = {}
    report["checks"] = uitest.run(app, output.parent)
    report["scale_simulation"] = scalecheck.run(app, screenshot)
    if errors:
        raise RuntimeError(errors[0])
    if "webbrowser" in sys.modules or "http.server" in sys.modules:
        raise AssertionError("The desktop process imported browser/server infrastructure")
    report["status"] = "passed"
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    start = time.monotonic()
    def finish():
        if hold and hold.exists() and time.monotonic() - start < 90:
            root.after(100, finish)
        else:
            root.destroy()
    root.after(100, finish)


def run(args, path):
    if sys.platform == "win32":
        ctypes.windll.user32.SetProcessDPIAware()
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("Microwell.Flow.Desktop")
        # Do not inherit Tcl paths from a different Windows Python distribution.
        for key in ("TK_LIBRARY", "TCL_LIBRARY", "TCLLIBPATH"):
            os.environ.pop(key, None)
    import tkinter as tk
    import executor
    import hardware
    from desktop.application import Application
    root = tk.Tk()
    errors = []
    icon = Path(sys.executable).resolve().parent.parent.parent / "Microwell.ico"
    if sys.platform == "win32" and icon.exists():
        root.iconbitmap(default=str(icon))
    options = {}
    if args.smoke:
        import tkinter.messagebox as dialogs
        import modbus
        def denied(*a, **kw):
            raise AssertionError("Unexpected dialog or I/O in GUI checks " + str(a)[:700])
        dialogs._show = denied
        modbus._serial_factory = denied
        hardware.enumerate_ports = hardware.read_snapshot = hardware.pair_adapters = hardware.stop_pump = denied
        options["driver_factory"] = denied
    runner = executor.Runner(storage=path, app_version=VERSION, **options)
    def event_error(ex, value, tb):
        error = "".join(traceback.format_exception(ex, value, tb))
        if args.smoke:
            errors.append(error)
            return
        # A failing view must not take the stop path away from the operator.
        if runner.snapshot()["state"] in executor.ACTIVE:
            runner.stop()
        root.report_callback_exception = tk.Tk.report_callback_exception.__get__(root)
        try:
            path.mkdir(parents=True, exist_ok=True)
            (path / "desktop-error.txt").write_text(error, encoding="utf-8")
        finally:
            report_problem("介面發生錯誤，請確認設備狀態。Check equipment status.\n" + str(value))
            root.report_callback_exception = event_error
    root.report_callback_exception = event_error
    app = Application(root, path, runner)
    if args.smoke:
        smoke(app, args.smoke, args.hold, errors)
    root.mainloop()
    if errors:
        raise RuntimeError(errors[0])


def main():
    arg = argparse.ArgumentParser()
    arg.add_argument("--smoke", type=Path)
    arg.add_argument("--hold", type=Path)
    args = arg.parse_args()
    try:
        if not unique():
            if not args.smoke:
                report_problem("Microwell Flow 已開啟。請切換至原視窗。\nMicrowell Flow is already running.")
            return 2
        if args.smoke:
            with tempfile.TemporaryDirectory(prefix="microwell-ui-") as base:
                if sys.platform == "win32":
                    os.environ["LOCALAPPDATA"] = base
                else:
                    os.environ["XDG_STATE_HOME"] = base
                run(args, Path(base) / "MicrowellFlow")
        else:
            from run_record import state_directory
            run(args, state_directory())
        return 0
    except Exception as exc:
        if args.smoke:
            args.smoke.write_text(json.dumps(dict(status="failed", error=traceback.format_exc())),
                                  encoding="utf-8")
        else:
            report_problem("無法開啟桌面版，原始資料已保留。\nUnable to open Microwell Flow.\n" + str(exc))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
