"""Measure the reopening allocation peak after repeated writes to one account."""
import argparse
import json
from pathlib import Path
import tempfile
import tracemalloc

from ledger import Ledger


def measure(directory, count):
    ledger = Ledger(directory)
    for number in range(count):
        memo = f"{number:08d}" + "x" * (24_576 - 8)
        row = {"amount": 30, "currency": "HKD", "clearing": False, "memo": memo}
        ledger.apply(str(number), 2, {"same": row})
    del ledger
    tracemalloc.start()
    opened = Ledger(directory)
    _, peak_bytes = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    assert opened.state == {"same": row}
    return {"transactions": count, "peak_bytes": peak_bytes}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("counts", nargs="+", type=int)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as scratch:
        root = Path(scratch)
        print(json.dumps([measure(root / str(i), count) for i, count in enumerate(args.counts)]))
