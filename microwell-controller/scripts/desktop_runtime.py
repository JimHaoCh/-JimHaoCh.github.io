"""Add the matching Tcl/Tk distribution to the hash-locked embedded CPython."""
import json
from pathlib import Path
import shutil
import tempfile
from build_windows import (ROOT, LOCK_FILE, download_pinned, extract_zip,
                           sha256, verify_runtime_architecture, configure_isolated_runtime)
from build_installer import fetch_pinned


def prepare(arch, package):
    lock = json.loads(LOCK_FILE.read_bytes())
    native = lock["architectures"][arch]
    tk = json.loads((ROOT / "packaging/desktop-runtime-lock.json").read_bytes())[arch]
    cache = ROOT / ".build-downloads"
    rt = package / "runtime"
    extract_zip(download_pinned(native, cache), rt)
    configure_isolated_runtime(rt)
    extract_zip(download_pinned(lock["pyserial"], cache), package / "vendor")
    if not tk["url"].startswith("https://github.com/actions/python-versions/releases/download/"):
        raise ValueError("Unexpected Python distribution")
    archive = cache / tk["url"].split("/")[-1]
    if not archive.exists():
        fetch_pinned((tk["url"], tk["sha256"]), cache)
    if sha256(archive) != tk["sha256"]:
        raise ValueError("Tk source distribution checksum mismatch")
    with tempfile.TemporaryDirectory() as d:
        extract_zip(archive, Path(d))
        libs = list(Path(d).rglob("_tkinter.pyd"))
        if len(libs) != 1:
            raise ValueError(f"{arch} requires the full CPython Tk build, got {libs}")
        dist = libs[0].parent.parent
        print("Tk distribution", arch, dist, [x.name for x in (dist / "tcl").iterdir()])
        for name in ("_tkinter.pyd", "tcl86t.dll", "tk86t.dll"):
            shutil.copy2(libs[0].parent / name, rt / name)
        shutil.copytree(dist / "Lib/tkinter", rt / "tkinter",
                        ignore=shutil.ignore_patterns("__pycache__", "test", "*.pyc"))
        shutil.copytree(dist / "tcl", rt / "tcl")
    for name in ("tcl8.6/init.tcl", "tk8.6/tk.tcl"):
        if not (rt / "tcl" / name).is_file():
            raise ValueError("Missing Tcl/Tk core " + name)
    (rt / "pythonw.exe").rename(rt / "MicrowellFlow.exe")
    verify_runtime_architecture(rt, native["pe_machine"], native.get("upstream_auxiliary_files"))
    return {"tk_source_sha256": tk["sha256"], "python_sha256": native["sha256"],
            "pyserial_sha256": lock["pyserial"]["sha256"]}


if __name__ == "__main__":
    import subprocess
    for arch in ("arm64", "x64", "x86"):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            print(prepare(arch, root))
            if arch == "arm64":
                continue
            subprocess.run([root / "runtime/python.exe", "-X", "utf8", "-B", "-c",
                            "import tkinter as tk; w=tk.Tk(); print(w.tk.call('info','patchlevel')); w.destroy()"],
                           check=True, timeout=25)
