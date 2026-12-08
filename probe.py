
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
    if profile != "normal":
        for idx in range(12 if profile == "incident" else 24):
            batch(db, f"background-{idx}", f"extra/{idx:02}/", 24)
            db.flush()
    handles = []
    before_pin = db.disk.read_count
    for seq in range(1, 4):
        setv(db, f"seed-{seq}", "asset", seq)
        db.flush()
        handles.append(db.pin())
    if profile == "normal":
        db.release(handles.pop())
    else:
        db.release(handles.pop(1))
    setv(db, "latest", "asset", 4)
    db.flush()
    handles.append(db.pin())
    if profile == "control":
        setv(db, "latest-again", "asset", 5)
        db.flush()
    pin_opens = db.disk.read_count - before_pin
    db.compact()
    views = [db.get("asset", handle) for handle in handles]
    for handle in set(handles):
        db.release(handle)
    return {"views": views, "distinct": len(set(handles)), "latest": db.get("asset"),
            "pin_opens": pin_opens}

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
