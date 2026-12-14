"""Compile the per-user universal Windows installer from three verified ZIPs."""
from pathlib import Path
import json
import os
import shutil
import subprocess
import tempfile
import urllib.request

from build_windows import (ROOT, LOCK_FILE, application_version, build, extract_zip,
                           pe_machine, sha256, verify_runtime_architecture)
from smoke_windows import verify_checksums

INNO = ("https://github.com/jrsoftware/issrc/releases/download/is-6_7_3/innosetup-6.7.3.exe",
        "9c73c3bae7ed48d44112a0f48e66742c00090bdb5bef71d9d3c056c66e97b732")
ZH_TW = ("https://raw.githubusercontent.com/jrsoftware/issrc/4adf37ed7f3fd2bd11c6836ba056e3de170fbabf/"
         "Files/Languages/Unofficial/ChineseTraditional.isl",
         "ab22b0ebf82969d1c9a7208e0e9f60e5119c0c95b9dacc00eb8e5582c7d3c604")


def fetch_pinned(source, stage):
    url, expected = source
    target = stage / url.rsplit("/", 1)[1]
    with urllib.request.urlopen(url, timeout=90) as response, target.open("xb") as output:
        shutil.copyfileobj(response, output)
    if sha256(target) != expected:
        raise ValueError("Unexpected SHA-256 for " + target.name)
    return target


def complete_translation(path):
    # Preserve upstream credits. Replace obsolete 6.1 keys with the 6.7.3 names.
    obsolete = {"DownloadingLabel", "ErrorFileHash1", "ErrorFileHash2"}
    lines = [line for line in path.read_text(encoding="utf-8-sig").splitlines()
             if line.partition("=")[0] not in obsolete]
    extra = ROOT / "packaging/setup/zhTW-extra.isl"
    lines.insert(lines.index("[Messages]") + 1, extra.read_text(encoding="utf-8"))
    path.write_text("\n".join(lines) + "\n", encoding="utf-8-sig")


def stage_package(package, arch, stage):
    target = stage / arch
    extract_zip(package, stage / "portable")
    (stage / "portable" / package.stem).rename(target)
    count = verify_checksums(target)
    info = json.loads((target / "BUILD_INFO.json").read_bytes())
    if (info["architecture"], info["version"], info["source_commit"]) != (
            arch, application_version(), os.environ.get("GITHUB_SHA", "local")):
        raise ValueError("Unexpected package metadata for " + arch)
    lock = json.loads(LOCK_FILE.read_bytes())["architectures"][arch]
    verify_runtime_architecture(target / "runtime", lock["pe_machine"], lock.get("upstream_auxiliary_files"))
    return {"portable_sha256": sha256(package), "checksummed_files": count}


def main():
    if os.name != "nt":
        raise RuntimeError("Windows is required to run ISCC")
    version = application_version()
    output = ROOT / "dist" / "setup"
    output.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(prefix="mw-setup-build-") as temporary:
        stage = Path(temporary)
        compiler = stage / "compiler"
        installer = fetch_pinned(INNO, stage)
        complete_translation(fetch_pinned(ZH_TW, stage))
        subprocess.run([str(installer), "/SP-", "/PORTABLE=1", "/CURRENTUSER", "/VERYSILENT",
                        "/SUPPRESSMSGBOXES", "/NORESTART", "/DIR=" + str(compiler)], check=True, timeout=150)
        payloads = {}
        for arch in ("arm64", "x64", "x86"):
            archive = build(arch, stage / "packages", ROOT / ".build-downloads")
            payloads[arch] = stage_package(archive, arch, stage)
        subprocess.run([str(compiler / "ISCC.exe"), "/DStage=" + str(stage),
                        "/DDestination=" + str(output), "/DAppVersion=" + version,
                        "Microwell.iss"], cwd=ROOT / "packaging" / "setup", check=True, timeout=300)

    setup = output / f"Microwell_Flow_v{version}_Setup.exe"
    if pe_machine(setup) != 0x14C:
        raise ValueError("Expected the universal x86 setup bootstrapper")
    digest = sha256(setup)
    setup.with_suffix(".exe.sha256").write_text(f"{digest}  {setup.name}\n", encoding="ascii")
    report = {"setup": setup.name, "version": version, "sha256": digest,
              "source_commit": os.environ.get("GITHUB_SHA", "local"), "payloads": payloads,
              "inno_sha256": INNO[1], "translation_sha256": ZH_TW[1], "signed": False}
    setup.with_suffix(".build.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"Installer SHA-256 {digest}")


if __name__ == "__main__":
    main()
