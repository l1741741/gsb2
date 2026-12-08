
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import tracemalloc
from engine import CorruptStore, HEADER, Journal, Store, atomic_file, frame, records

def setv(db, tx, key, value):
    return db.commit(tx, [("set", key, value)])

def addv(db, tx, key, n):
    return db.commit(tx, [("add", key, n)])

def delete(db, tx, key):
    return db.commit(tx, [("delete", key, None)])

def batch(db, tx, prefix, count):
    return db.commit(tx, [("set", f"{prefix}{i:04}", i) for i in range(count)])

def journal_files(root):
    return sorted(path.name for path in root.glob("*.wal"))

def crash_flush(root, phase):
    command = (
        "import os,sys; from engine import Store; "
        "Store(sys.argv[1]).flush(lambda p: os._exit(97) if p == sys.argv[2] else None)"
    )
    return subprocess.run([sys.executable, "-B", "-c", command, str(root), phase],
                          timeout=10, capture_output=True).returncode

def observe(root, profile):
    db = Store(root)
    batch(db, "initial", "job/", 128)
    active = root / "active.wal"
    prefix = frame([2, "unfinished", [["set", "unfinished", 1]]])
    with active.open("ab") as handle:
        handle.write(prefix[:{"normal": 0, "incident": 13, "control": 3}[profile]])
    opened = Store(root)
    setv(opened, "later", "later", 42)
    try:
        first = Store(root)
        size = active.stat().st_size
        second = Store(root)
    except CorruptStore as error:
        return {"reopen_error": str(error), "after_first_reopen": opened.get("job/0127")}
    return {"old": first.get("job/0127"), "later": second.get("later"),
            "unfinished": second.get("unfinished"), "stable_bytes": size == active.stat().st_size}

if __name__ == "__main__":
    profile = sys.argv[1] if len(sys.argv) == 2 else ""
    if profile not in ("normal", "incident", "control"):
        raise SystemExit("python3 probe.py normal|incident|control")
    with tempfile.TemporaryDirectory(prefix="pebble-log-") as directory:
        tracemalloc.start()
        result = observe(Path(directory), profile)
        _, peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()
        print(json.dumps({"profile": profile, "result": result, "peak_bytes": peak}, ensure_ascii=False))
