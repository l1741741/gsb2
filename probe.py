"""Run repeatable account-import workloads in fresh store directories."""
import argparse
import json
from pathlib import Path
import tempfile
import tracemalloc

from store import Store


def measure(path, count):
    db = Store(path, 2 * 1024 * 1024)
    for step in range(count):
        value = f"{step:08d}" + "x" * (32_768 - 8)
        db.import_rows(str(step), [("same", value)])
    del db
    tracemalloc.start()
    recovered = Store(path, 2 * 1024 * 1024)
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    found = recovered.state.get("same")
    return {"imports": count, "peak_bytes": peak,
            "readback_bytes": len(found.encode()) if found is not None else 0,
            "last_value_matches": found == value}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("counts", type=int, nargs="+")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as scratch:
        print(json.dumps([measure(Path(scratch) / str(i), count)
                          for i, count in enumerate(args.counts)]))
