"""Build the independent desktop setup. No HTML, HTTP server or browser launcher."""
from pathlib import Path
import sys
import json
import tempfile
import os
import shutil
import subprocess

from build_windows import ROOT, sha256, pe_machine
from build_installer import fetch_pinned, complete_translation, INNO, ZH_TW
from desktop_runtime import prepare
from smoke_windows import verify_checksums
sys.path.insert(0, str(ROOT))
from desktop import VERSION


def payload(arch, stage):
    dest = stage / arch
    info = prepare(arch, dest)
    front = dest / "app" / "desktop"
    front.mkdir(parents=True)
    for script in (ROOT / "desktop").glob("*.py"):
        shutil.copy2(script, front / script.name)
    for script in ("executor.py", "hardware.py", "run_record.py", "power_guard.py", "modbus.py"):
        shutil.copy2(ROOT / script, dest / "app" / script)
    if (ROOT / "docs/DESKTOP.md").exists():
        shutil.copy2(ROOT / "docs/DESKTOP.md", dest / "DESKTOP.md")
    info.update(architecture=arch, version=VERSION, source_commit=os.environ.get("GITHUB_SHA", "local"),
                app="Microwell Flow Desktop", hardware_validated=False, ui="Tk")
    (dest / "BUILD_INFO.json").write_text(json.dumps(info, indent=2), encoding="utf-8")
    checksums = [f"{sha256(f)}  {f.relative_to(dest).as_posix()}" for f in sorted(dest.rglob("*")) if f.is_file()]
    (dest / "SHA256SUMS.txt").write_text("\n".join(checksums) + "\n", encoding="utf-8")
    return dict(files=verify_checksums(dest), digest=sha256(dest / "SHA256SUMS.txt"))


def main():
    if os.name != "nt":
        raise RuntimeError("Run Inno Setup on Windows")
    output = ROOT / "dist" / "desktop"
    output.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(prefix="mw-native-") as temporary:
        stage = Path(temporary)
        compiler = stage / "compiler"
        installer = fetch_pinned(INNO, stage)
        complete_translation(fetch_pinned(ZH_TW, stage))
        subprocess.run([str(installer), "/SP-", "/PORTABLE=1", "/CURRENTUSER", "/VERYSILENT",
                        "/SUPPRESSMSGBOXES", "/NORESTART", "/DIR=" + str(compiler)], check=True, timeout=150)
        payloads = {arch: payload(arch, stage) for arch in ("arm64", "x64", "x86")}
        subprocess.run([str(compiler / "ISCC.exe"), "/DStage=" + str(stage),
                        "/DDestination=" + str(output), "/DAppVersion=" + VERSION,
                        "Desktop.iss"], cwd=ROOT / "packaging/setup", check=True, timeout=300)

    setup = output / f"Microwell_Flow_Desktop_v{VERSION}_Setup.exe"
    if pe_machine(setup) != 0x14C:
        raise ValueError("Wrong installer PE architecture")
    digest = sha256(setup)
    setup.with_suffix(".exe.sha256").write_text(f"{digest}  {setup.name}\n", encoding="ascii")
    report = {"setup": setup.name, "version": VERSION, "sha256": digest,
              "source_commit": os.environ.get("GITHUB_SHA", "local"), "payloads": payloads,
              "inno_sha256": INNO[1], "translation_sha256": ZH_TW[1], "signed": False}
    setup.with_suffix(".build.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"Desktop setup SHA-256 {digest}")


if __name__ == "__main__":
    main()
