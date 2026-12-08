"""A directory of flushed immutable runs, with sequence-and-time snapshot views."""
import argparse
import json
from pathlib import Path
import sys
import tempfile


def latest(rows, sequence):
    chosen = {}
    for row in rows:
        key = row["key"]
        if row["seq"] <= sequence and (key not in chosen or row["seq"] > chosen[key]["seq"]):
            chosen[key] = row
    return chosen


def live(row, tick):
    return row["value"] is not None and (row["expires"] is None or tick < row["expires"])


class Store:
    def __init__(self, root, tick=0):
        self.root = Path(root)
        self.next_run = max((int(path.stem) for path in self.paths()), default=0) + 1
        self.sequence = max((row["seq"] for row in self.records()), default=0)
        self.tick = tick
        self.pins, self.pending = {}, []

    def paths(self):
        return sorted(self.root.glob("*.sst"))

    def records(self, paths=None):
        if paths is None:
            paths = self.paths()
        return [record for path in paths for record in self.read_run(path)]

    @staticmethod
    def read_run(path):
        return json.loads(path.read_text())

    def persist(self, rows):
        path = self.root / f"{self.next_run:09}.sst"
        self.next_run += 1
        path.write_text(json.dumps(rows, separators=(",", ":")))
        return path

    def put(self, key, value, expires):
        self.sequence += 1
        self.pending.append(dict(seq=self.sequence, key=key, value=value, expires=expires))

    def flush(self):
        path = self.persist(self.pending)
        self.pending = []
        return path

    def read(self, pin):
        sequence, tick = self.pins[pin] if pin is not None else (self.sequence, self.tick)
        return {key: row["value"] for key, row in latest(self.records() + self.pending, sequence).items()
                if live(row, tick)}

    def compact(self, inputs):
        rows = self.records(inputs)
        output = self.persist([row for row in latest(rows, self.sequence).values()
                               if live(row, self.tick)])
        for path in inputs:
            path.unlink()
        return output


def replay(actions):
    with tempfile.TemporaryDirectory(prefix="expiry-runs-") as directory:
        store, runs, results = Store(directory), {}, {}
        for op, *args in actions:
            if op == "clock":
                tick, = args
                if tick < store.tick:
                    raise ValueError("clock must not go backward")
                store.tick = tick
            elif op == "put":
                store.put(*args)
            elif op == "flush":
                runs[args[0]] = store.flush()
            elif op == "hold":
                store.pins[args[0]] = (store.sequence, store.tick)
            elif op == "release":
                del store.pins[args[0]]
            elif op == "read":
                pin, label = args
                results[label] = store.read(pin)
            elif op == "compact":
                selected, destination, label = args
                file = store.compact([runs.pop(name) for name in selected])
                runs[destination] = file
                results[label] = {"bytes": file.stat().st_size}
            elif op == "reopen" and not (store.pins or store.pending):
                store = Store(directory, store.tick)
            else:
                raise ValueError(op)
        return results


def probe(compact, cycles):
    original = "v" * 12288
    actions = [
        ["clock", 5], ["put", "stock", "legacy", None], ["put", "constant", "on", None],
        ["flush", "base"], ["hold", "prior"], ["clock", 10],
        ["put", "stock", original, 20], ["flush", "expiring"], ["clock", 19], ["hold", "older"],
        ["clock", 20], ["hold", "due"], ["put", "restocked", "y", None], ["flush", "now"],
    ]
    if compact:
        actions.append(["compact", ["expiring", "now"], "now", "incremental"])
    actions.extend([["read", "prior", "prior"], ["read", "older", "older"], ["read", "due", "due"],
                    ["read", None, "current"]])
    if compact:
        actions.extend([["release", name] for name in ("prior", "older", "due")])
        actions.append(["compact", ["base", "now"], "now", "released"])
        for tick in range(30, 30 + cycles):
            actions.extend([
                ["clock", tick], ["put", "stock", original, tick + 1], ["flush", "change"],
                ["clock", tick + 1], ["compact", ["now", "change"], "now", f"cycle-{tick-29}"],
            ])
    observations = replay(actions)
    return {label: summary if "bytes" in summary else {key: len(value) for key, value in summary.items()}
            for label, summary in observations.items()}


def main():
    cli = argparse.ArgumentParser()
    sub = cli.add_subparsers(dest="command", required=True)
    workload = sub.add_parser("probe")
    workload.add_argument("--without-merge", action="store_true")
    workload.add_argument("--cycles", type=int, default=12)
    sub.add_parser("replay")
    args = cli.parse_args()
    result = replay(json.load(sys.stdin)) if args.command == "replay" else probe(
        not args.without_merge, args.cycles)
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()
