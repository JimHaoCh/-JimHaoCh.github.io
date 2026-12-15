"""Add the matching Tcl/Tk distribution to the hash-locked embedded CPython."""
import json
from pathlib import Path
import shutil
import tempfile
from build_windows import (ROOT, LOCK_FILE, download_pinned, extract_zip,
                           sha256, verify_runtime_architecture, configure_isolated_runtime)



def prepare(arch, package):
    lock = json.loads(LOCK_FILE.read_bytes())
    native = lock["architectures"][arch]
    tk = json.loads((ROOT / "packaging/desktop-runtime-lock.json").read_bytes())[arch]
    cache = ROOT / ".build-downloads"
    rt = package / "runtime"
    extract_zip(download_pinned(native, cache), rt)
    configure_isolated_runtime(rt)
    extract_zip(download_pinned(lock["pyserial"], cache), package / "vendor")
    archive = download_pinned(tk, cache)
    with tempfile.TemporaryDirectory() as d:
        extract_zip(archive, Path(d))
        libs = list(Path(d).rglob("_tkinter.pyd"))
        if len(libs) != 1:
            raise ValueError(f"{arch} requires the full CPython Tk build, got {libs}")
        def one(pattern):
            found = list(Path(d).rglob(pattern))
            if len(found) != 1:
                raise ValueError(f"{arch} expected one {pattern} in distribution: {found}")
            return found[0]

        files = [one("_tkinter.pyd"), one("tcl90.dll"), one("tcl9tk90.dll")]
        print(arch, files, list(Path(d).rglob("init.tcl")))
        for f in files:
            shutil.copy2(f, rt / f.name)
        shutil.copytree(one("tkinter/__init__.py").parent, rt / "tkinter",
                        ignore=shutil.ignore_patterns("__pycache__", "test", "*.pyc"))
        scripts = one("tcl*/init.tcl").parent.parent
        print("Tk distribution", arch, scripts, [x.name for x in scripts.iterdir()])
        for src in scripts.iterdir():
            if src.is_dir() and src.name.lower().startswith(("tcl","tk","tix")):
                shutil.copytree(src, rt / "tcl" / src.name)
    for name in ("tcl*/init.tcl", "tk*/tk.tcl"):
        if not list((rt / "tcl").glob(name)):
            raise ValueError("Missing Tcl/Tk core " + name)
    (rt / "pythonw.exe").rename(rt / "MicrowellFlow.exe")
    verify_runtime_architecture(rt, native["pe_machine"], native.get("upstream_auxiliary_files"))
    return {"tk_source_sha256": tk["sha256"], "python_sha256": native["sha256"],
            "pyserial_sha256": lock["pyserial"]["sha256"]}


if __name__ == "__main__":
    import subprocess, os
    for arch in ("arm64", "x64", "x86"):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            print(prepare(arch, root))
            if arch == "arm64":
                continue
            os.environ["TCL_LIBRARY"] = str(next((root / "runtime/tcl").glob("tcl*/init.tcl")).parent)
            os.environ["TK_LIBRARY"] = str(next((root / "runtime/tcl").glob("tk*/tk.tcl")).parent)
            subprocess.run([root / "runtime/python.exe", "-X", "utf8", "-B", "-c",
                            "import tkinter as tk; w=tk.Tk(); print(w.tk.call('info','patchlevel')); w.destroy()"],
                           check=True, timeout=25)
