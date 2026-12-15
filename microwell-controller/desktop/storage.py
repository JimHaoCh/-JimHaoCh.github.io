"""Atomic, per-user desktop state. Never write into the shared device log."""
from pathlib import Path
import os
import json
from tempfile import NamedTemporaryFile
from desktop import model


def save_file(dest, text):
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    stream = NamedTemporaryFile(dir=dest.parent, delete=False)
    try:
        with stream:
            stream.write(text.encode("utf-8"))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(stream.name, dest)
    finally:
        Path(stream.name).unlink(missing_ok=True)


def save(dest, project, data):
    raw = model.serialize(project, allow_empty=True)
    value = dict(format="microwell-desktop", version=1, draft=json.loads(raw), settings=data)
    save_file(dest, json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")))


def load(path):
    if not path.exists():
        return model.default_project(), {}
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict) or value.get("format") != "microwell-desktop" or value.get("version") != 1:
        raise ValueError("Unrecognized settings")
    project = model.parse(json.dumps(value["draft"], ensure_ascii=False), allow_empty=True)
    data = value["settings"]
    if not isinstance(data, dict) or data.get("lang", "zh") not in ("zh","en"):
        raise ValueError("Invalid desktop settings")
    if data.get("wiring", "isolated") not in ("shared", "isolated"):
        raise ValueError("Invalid wiring")
    for key in ("history","legacyHistory","profiles","acceptance","templates"):
        rows = data.get(key, [])
        if not isinstance(rows, list) or not all(isinstance(r, dict) for r in rows):
            raise ValueError("Invalid local records")
    return project, data
