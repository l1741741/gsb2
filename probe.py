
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
    setv(db, "v1", "focus", 1)
    db.flush()
    handle = db.pin()
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=1) as pool:
        pool.submit(setv, db, "v2", "focus", 2).result()
        before = db.get("focus", handle)
        if profile != "normal":
            pool.submit(db.flush).result()
        if profile == "control":
            pool.submit(setv, db, "v3", "focus", 3).result()
            pool.submit(db.flush).result()
        after = db.get("focus", handle)
    return {"before": before, "after": after, "latest": db.get("focus"),
            "runs": len(list(root.glob("run-*.sst")))}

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
