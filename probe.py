import json
from pathlib import Path
import sys
import tempfile
import tracemalloc

from engine import Store
from reader import BatchReader

def observe(root, profile):
    outside = {"normal": 0, "incident": 24, "control": 40}[profile]
    db = Store(root)
    for idx in range(outside):
        db.commit(f"shard-{idx}", [("set", f"z/{idx:02}/{i:02}", i) for i in range(32)])
        db.flush()
    db.commit("initial", [("set", "k/main", 10), ("set", "k/second", 20)])
    db.flush()
    view = db.pin()
    reader = BatchReader(db)
    reader.read(["k/main", "k/second", "k/missing"])

    if profile != "normal":
        db.commit("update", [("set", "k/main", 90), ("delete", "k/second", None)])
        db.flush()
    if profile == "control":
        db.commit("late", [("set", "k/missing", 33)])
        db.flush()

    keys = ["k/main", "k/second", "k/main", "k/missing"] * (48 if profile == "control" else 12)
    before = db.disk.read_count
    start = tracemalloc.get_traced_memory()[0]
    tracemalloc.reset_peak()
    old = reader.read(keys, snapshot=view)
    live = reader.read(keys)
    before_cold = db.disk.read_count
    cold = BatchReader(db).read(keys)
    after = db.disk.read_count
    _, peak = tracemalloc.get_traced_memory()
    return {"view": old[:4], "current": live[:4],
            "position_preserved": old == old[:4] * (len(keys)//4) and live == live[:4] * (len(keys)//4),
            "cold_current": cold[:4], "cold_files": after-before_cold,
            "read_count": after-before, "batch_peak": peak-start}

if __name__ == "__main__":
    profile = sys.argv[1] if len(sys.argv) == 2 else ""
    if profile not in ("normal", "incident", "control"):
        raise SystemExit("python3 probe.py normal|incident|control")
    with tempfile.TemporaryDirectory(prefix="segment-reader-") as directory:
        tracemalloc.start()
        result = observe(Path(directory), profile)
        _, peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()
        print(json.dumps({"profile": profile, "result": result, "peak_bytes": peak}, ensure_ascii=False))
