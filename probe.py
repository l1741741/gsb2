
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
    setv(db, "base", "known", 1)
    db.flush()
    setv(db, "queued", "more", 2)
    count = {"normal": 1, "incident": 2, "control": 4}[profile]
    old = {}
    for number in range(2, 2 + count):
        path = root / f"run-{number}.sst"
        value = str(number) if profile == "normal" else str(number) * 400_000
        payload = json.dumps([f"prior-{number}", 1, value]).encode() + bytes([10])
        path.write_bytes(payload)
        old[path] = payload
    command = (
        "import os,sys,tracemalloc; from engine import Store; "
        "db=Store(sys.argv[1]); tracemalloc.start(); "
        "db.flush(lambda p: (print(tracemalloc.get_traced_memory()[1],flush=True),os._exit(97)) "
        "if p == 'file-written' else None)"
    )
    interrupted = subprocess.run([sys.executable, "-B", "-c", command, str(root)],
                                 timeout=10, text=True, capture_output=True)
    exit_code = interrupted.returncode
    checkpoint_peak = int(interrupted.stdout)
    preserved = sum(path.read_bytes() == payload for path, payload in old.items())
    recovered = Store(root)
    value = recovered.get("more")
    recovered.flush()
    return {"exit": exit_code, "preserved": preserved, "reopened": value,
            "left_files": sum(path.exists() for path in old), "checkpoint_peak": checkpoint_peak}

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
