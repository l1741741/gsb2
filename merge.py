"""Immutable sorted runs with sequence-number reads."""
import argparse
import heapq
import json
from pathlib import Path
import tempfile
import tracemalloc


def order(row):
    key, sequence, _ = row
    return key, -sequence


def rows(path):
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            yield json.loads(line)


def write(path, records):
    with path.open("w", encoding="utf-8") as stream:
        for record in records:
            stream.write(json.dumps(record, separators=(",", ":")) + "\n")


def get(paths, key, sequence):
    newest = None
    for path in paths:
        for row in rows(path):
            if row[0] > key:
                break
            if row[0] == key and row[1] <= sequence:
                if newest is None or row[1] > newest[1]:
                    newest = row
                break
    return None if newest is None else newest[2]


def selected_rows(inputs, snapshots, current):
    records = sorted([row for path in inputs for row in rows(path)], key=order)
    previous = None
    for row in records:
        if row[0] != previous:
            previous = row[0]
            yield row


def compact(inputs, output, snapshots, current):
    write(output, selected_rows(inputs, snapshots, current))
    for path in inputs:
        path.unlink()


def payload(sequence, value_bytes):
    return f"r{sequence:08d}".ljust(value_bytes, "v")


def probe(directory, count, run_count, pins, key, value_bytes, merge):
    lower, upper = "aaa", "zzz"
    if not lower < key < "zzi":
        raise ValueError("key must sort after aaa and before zzi")
    if any(horizon < 0 or horizon > count for horizon in pins):
        raise ValueError("pin must be within the historical sequence range")
    inputs = [directory / f"part-{part}.sst" for part in range(run_count)]
    for offset, path in enumerate(inputs):
        with path.open("w", encoding="utf-8") as stream:
            if not offset:
                stream.write(json.dumps([lower, 1, "low"]) + "\n")
            for sequence in range(count - offset, 0, -run_count):
                stream.write(json.dumps([key, sequence, payload(sequence, value_bytes)]) + "\n")
            if offset == min(1, run_count - 1):
                stream.write(json.dumps([upper, 1, "high"]) + "\n")
    cold = directory / "cold.sst"
    write(cold, [["zzi", 1, "unselected"]])
    horizons = [*pins, count]
    before = [get([*inputs, cold], key, horizon) for horizon in horizons]
    if not merge:
        return {"before": before}
    output = directory / "output.sst"
    tracemalloc.start()
    allocation_start = tracemalloc.get_traced_memory()[0]
    tracemalloc.reset_peak()
    try:
        compact(inputs, output, pins, count)
        peak = tracemalloc.get_traced_memory()[1] - allocation_start
    finally:
        tracemalloc.stop()
    after = [get([output, cold], key, horizon) for horizon in horizons]
    sentinels = {label: get([output, cold], label, count) for label in (lower, upper, "zzi")}
    final = directory / "final.sst"
    compact([output], final, [], count)
    return {
        "before": before,
        "after": after,
        "sentinels": sentinels,
        "peak_bytes": peak,
        "rows_after_release": sum(1 for _ in rows(final)),
        "reopen": get(sorted(directory.glob("*.sst")), key, count),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["probe"])
    parser.add_argument("--versions", type=int, default=2048)
    parser.add_argument("--runs", type=int, default=5)
    parser.add_argument("--key", default="item")
    parser.add_argument("--pins", default="2,781,1117")
    parser.add_argument("--value-bytes", type=int, default=128)
    parser.add_argument("--without-merge", action="store_true")
    args = parser.parse_args()
    pins = [int(pin) for pin in args.pins.split(",") if pin]
    if args.runs < 1 or args.versions < 1 or args.value_bytes < 9:
        parser.error("runs and versions must be positive; value bytes must be at least 9")
    with tempfile.TemporaryDirectory(prefix="hot-key-") as root:
        data = probe(Path(root), args.versions, args.runs, pins, args.key,
                     args.value_bytes, not args.without_merge)
        print(json.dumps(data, sort_keys=True))


if __name__ == "__main__":
    main()
