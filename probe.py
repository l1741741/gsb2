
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
    setv(db, "seed", "a", 1)
    before = (root / "active.wal").stat().st_size
    ops = [("set", "a", 4), ("set", "b", 5)]
    if profile != "normal":
        ops.insert(1 if profile == "incident" else 2, ("unknown", "c", 7))
    try:
        db.commit("mixed", ops)
        rejected = False
    except ValueError:
        rejected = True
    after = (root / "active.wal").stat().st_size
    setv(db, "after", "next", 9)
    count = {"normal": 8, "incident": 800, "control": 1600}[profile]
    note = "x" * 128
    import_ops = [("set", f"import/{n:04}", note) for n in range(count)]
    mark = tracemalloc.get_traced_memory()[0]
    tracemalloc.reset_peak()
    db.commit("bulk-import", import_ops)
    _, batch_peak = tracemalloc.get_traced_memory()
    reopened = Store(root)
    return {"rejected": rejected, "append_bytes": after - before, "a": reopened.get("a"),
            "b": reopened.get("b"), "next": reopened.get("next"),
            "imported": len(reopened.scan("import/", "import0")), "commit_peak": batch_peak - mark}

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
