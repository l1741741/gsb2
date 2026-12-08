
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
    last = {"normal": 8, "incident": 12, "control": 20}[profile]
    for n in range(1, last + 1):
        key = f"seen/{n}"
        operation = ["set", "last", n] if n <= 9 else ["add", "last", 1]
        ops = [["set", key, n], operation]
        if profile != "normal":
            ops.append(["set", "receipt", "x" * 150_000 + str(n)])
        (root / f"log-{n}.wal").write_bytes(frame([n, key, ops]))
    monitor = tracemalloc.is_tracing()
    if monitor:
        tracemalloc.reset_peak()
    for _ in Journal(root).replay():
        pass
    _, scan_peak = tracemalloc.get_traced_memory() if monitor else (0, 0)
    db = Store(root)
    return {"last": db.get("last"), "seen": len(db.scan("seen/", "seen0")),
            "volumes": len(journal_files(root)), "replay_peak": scan_peak}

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
