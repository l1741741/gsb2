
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
    from concurrent.futures import ThreadPoolExecutor
    import threading

    db = Store(root)
    total = {"normal": 1, "incident": 2, "control": 3}[profile]
    original_lock = db.lock
    rendezvous = threading.Barrier(total)

    class CoordinatedLock:
        def __enter__(self):
            rendezvous.wait(timeout=5)
            original_lock.acquire()

        def __exit__(self, *_):
            original_lock.release()

    db.lock = CoordinatedLock()
    try:
        with ThreadPoolExecutor(max_workers=total) as pool:
            jobs = [pool.submit(setv, db, f"tx/{n}", f"k/{n}", n + 10) for n in range(total)]
            acknowledgements = sorted(job.result(timeout=8) for job in jobs)
    finally:
        db.lock = original_lock
    resumed = Store(root)
    values = [resumed.get(f"k/{n}") for n in range(total)]
    next_seq = setv(resumed, "another", "another", 1)
    return {"acknowledgements": acknowledgements, "values": values, "next_seq": next_seq}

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
