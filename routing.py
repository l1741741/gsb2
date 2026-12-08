"""Prefix overlays with a separately routed SST for each output interval."""
import argparse
import hashlib
import json
from pathlib import Path
import tempfile
from uuid import uuid4


class Store:
    def __init__(self, path):
        self.path = Path(path)
        self.catalog = self.path / "ranges.json"
        if not self.catalog.exists():
            self.publish([])

    def active(self):
        return json.loads(self.catalog.read_text())

    def publish(self, entries):
        temp = self.path / "staged-catalog"
        temp.write_text(json.dumps(entries))
        temp.replace(self.catalog)

    def create(self, label, floor, ceil, rows):
        file = f"{uuid4().hex}.sst"
        (self.path / file).write_text(json.dumps(rows, separators=(",", ":")))
        return {"label": label, "lo": floor, "hi": ceil, "file": file}

    def rows(self, entry):
        return json.loads((self.path / entry["file"]).read_text())

    def get(self, key):
        newest, deleted_at = (-1, None), -1
        for entry in self.active():
            if not entry["lo"] <= key < entry["hi"]:
                continue
            for lo, hi, sequence, value in self.rows(entry):
                if hi is None and lo == key and sequence > newest[0]:
                    newest = (sequence, value)
                elif hi is not None and lo <= key < hi:
                    deleted_at = max(deleted_at, sequence)
        return newest[1] if newest[0] >= deleted_at else None

    def merge(self, target, pivot):
        active = self.active()
        selected = next(entry for entry in active if entry["label"] == target)
        before, after = [], []
        for lo, hi, sequence, value in self.rows(selected):
            destination = before if lo < pivot else after
            destination.append([lo, hi, sequence, value])
        outputs = [
            self.create("merged-left", selected["lo"], pivot, before),
            self.create("merged-right", pivot, selected["hi"], after),
        ]
        unselected = [entry for entry in active if entry != selected]
        self.publish(unselected + outputs)
        (self.path / selected["file"]).unlink()
        return len(outputs)

    def fingerprint(self, label):
        entry = next(item for item in self.active() if item["label"] == label)
        path = self.path / entry["file"]
        info = path.stat()
        return path.name, info.st_ino, info.st_mtime_ns, hashlib.sha256(path.read_bytes()).hexdigest()


def probe(root, prefix, pivot, low, high, cold_ranges, compact):
    store = Store(root)

    def key(number):
        return f"{prefix}:{number:02}"

    def point(index, sequence, value):
        return [key(index), None, sequence, value]

    left = store.create("lower", key(0), key(pivot),
                        [point(n, 1, f"base-{n}") for n in range(pivot)])
    right = store.create("higher", key(pivot), key(16),
                         [point(n, 1, f"base-{n}") for n in range(pivot, 16)])
    selected = store.create("overlay", key(0), key(16), [
        [key(low), key(high), 2, None],
        point(low, 3, "replacement-left"),
        point(min(pivot + 1, high - 1), 4, "replacement-right"),
    ])
    guards = []
    for index in range(cold_ranges):
        name = f"side-{index}"
        guard = store.create(name, name, name + "!", [[name, None, 1, "g" * 32768]])
        guards.append(guard)
    guard_names = [row["label"] for row in guards]
    store.publish([left, right, selected, *guards])
    untouched = {name: store.fingerprint(name) for name in guard_names}

    def visible(view):
        keys = [key(number) for number in range(16)]
        return {name: value for name in keys if (value := view.get(name)) is not None}

    before = visible(store)
    outputs = store.merge("overlay", key(pivot)) if compact else 0
    opened = Store(root)
    return {
        "before": before,
        "after": visible(store),
        "reopened": visible(opened),
        "outputs": outputs,
        "guard_after": {name: hashlib.sha256(opened.get(name).encode()).hexdigest() for name in guard_names},
        "guard_rewritten": sum(opened.fingerprint(name) != untouched[name] for name in guard_names),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["probe"])
    parser.add_argument("--prefix", default="item")
    parser.add_argument("--pivot", type=int, default=6)
    parser.add_argument("--low", type=int, default=2)
    parser.add_argument("--high", type=int, default=11)
    parser.add_argument("--cold-ranges", type=int, default=6)
    parser.add_argument("--without-merge", action="store_true")
    args = parser.parse_args()
    if not (0 < args.pivot < 16 and 0 <= args.low < args.high <= 16 and args.cold_ranges >= 0):
        parser.error("invalid range")
    with tempfile.TemporaryDirectory(prefix="prefix-publish-") as directory:
        result = probe(directory, args.prefix, args.pivot, args.low, args.high,
                       args.cold_ranges, not args.without_merge)
        print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()
