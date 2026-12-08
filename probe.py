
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
    for tx, group in enumerate((("a", "ab", "b"), ("ba", "bz", "c"), ("ca", "cc", "d"))):
        db.commit(f"part-{tx}", [("set", key, key) for key in group])
        db.flush()
    if profile != "normal":
        for idx in range(12 if profile == "incident" else 22):
            batch(db, f"unrelated-{idx}", f"z{idx:03}/", 32)
            db.flush()
    point = {"normal": "bb", "incident": "b", "control": "c"}[profile]
    read_before = db.disk.read_count
    left = db.scan("a", point)
    right = db.scan(point, "dz")
    first = db.scan("a", "dz", limit=2)
    return {"left": left, "right": right, "first_page": first,
            "opened": db.disk.read_count - read_before}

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
