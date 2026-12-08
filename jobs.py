"""Overlapping background merge jobs and long-lived read handles."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import tempfile
import threading
from uuid import uuid4


class Store:
    def __init__(self, root):
        self.root = Path(root)
        self.catalog = self.root / "manifest.json"
        self.lock = threading.RLock()
        self.pins = {}
        self.retired = set()
        if not self.catalog.exists():
            self.publish([])
        self.sequence = max((row[0] for row in self.rows(self.active())), default=0)

    def active(self):
        return json.loads(self.catalog.read_text())

    def publish(self, entries):
        stage = self.root / "manifest.pending"
        stage.write_text(json.dumps(entries))
        stage.replace(self.catalog)

    def rows(self, names):
        return [
            item for name in names
            for item in json.loads((self.root / name).read_text())
        ]

    def create(self, kind, rows):
        name = f"{kind}-{uuid4().hex}.sst"
        (self.root / name).write_text(json.dumps(rows, separators=(",", ":")))
        return name

    def flush(self, kind, values):
        with self.lock:
            rows = []
            for key, value in values.items():
                self.sequence += 1
                rows.append([self.sequence, key, value])
            name = self.create(kind, rows)
            self.publish([*self.active(), name])
            return name

    @staticmethod
    def newest(rows):
        chosen = {}
        for sequence, key, value in rows:
            if key not in chosen or chosen[key][0] < sequence:
                chosen[key] = [sequence, key, value]
        return list(chosen.values())

    def hold(self):
        with self.lock:
            token = uuid4().hex
            self.pins[token] = self.active()
            return token

    def release(self, token):
        with self.lock:
            del self.pins[token]
            self.reclaim()

    def reclaim(self):
        blocked = {name for files in self.pins.values() for name in files}
        removable = self.retired - blocked
        for name in removable:
            (self.root / name).unlink(missing_ok=True)
        self.retired.difference_update(removable)

    def read(self, pin=None):
        with self.lock:
            files = self.pins[pin] if pin else self.active()
            return {key: value for _, key, value in self.newest(self.rows(files))}

    def compact(self, source, label, ready=None, proceed=None):
        before = self.active()
        output = self.create(label, self.newest(self.rows(source)))
        if ready is not None:
            ready.set()
            if not proceed.wait(8):
                raise TimeoutError("job did not resume")
        with self.lock:
            self.publish([name for name in before if name not in source] + [output])
            for name in source:
                (self.root / name).unlink(missing_ok=True)
        return "installed"


def safe_read(store, pin=None):
    try:
        return store.read(pin)
    except FileNotFoundError:
        return {"error": "missing run"}


def probe(root, stem, writes, contender):
    store = Store(root)
    head = store.flush("head", {stem: "head", stem + ":h": "head"})
    shared = store.flush("shared", {stem: "shared", stem + ":s": "shared-only"})
    tail = store.flush("tail", {stem + ":t": "tail"})
    pin = store.hold()
    first = safe_read(store, pin)
    ready, proceed, written = threading.Event(), threading.Event(), threading.Event()
    progress = []

    def write():
        for step in range(writes):
            value = f"writer-{step}"
            store.flush("write", {stem: value, f"new:{step}": value})
            progress.append(step)
        written.set()

    with ThreadPoolExecutor(max_workers=2) as pool:
        losing = None
        if contender:
            losing = pool.submit(store.compact, [shared, tail], "contender", ready, proceed)
            if not ready.wait(4):
                raise TimeoutError("contender output not ready")
        try:
            winner = store.compact([head, shared], "winner")
            after_winner = safe_read(store, pin)
            writer = pool.submit(write)
            written.wait(1.5)
            pre_release = len(progress)
        finally:
            proceed.set()
        second = losing.result(4) if losing is not None else "absent"
        writer.result(4)

    pinned_end = safe_read(store, pin)
    retired = sum((store.root / name).exists() for name in (head, shared)
                  if name not in store.active())
    store.release(pin)
    active = store.active()
    kinds = sorted({name.split("-")[0] for name in active})
    try:
        reopened = safe_read(Store(root))
    except FileNotFoundError:
        reopened = {"error": "missing run"}
    return {
        "snapshot_before": first,
        "snapshot_after_winner": after_winner,
        "snapshot_after_both": pinned_end,
        "live_final": safe_read(store),
        "reopened": reopened,
        "winner_status": winner,
        "loser_status": second,
        "active_kinds": kinds,
        "writes_while_paused": pre_release,
        "pinned_retired_before_release": retired,
        "orphans_after_release": len({path.name for path in store.root.glob("*.sst")} - set(active)),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["probe"])
    parser.add_argument("--writes", type=int, default=7)
    parser.add_argument("--stem", default="hot")
    parser.add_argument("--without-contender", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="compaction-contention-") as directory:
        result = probe(directory, args.stem, args.writes, not args.without_contender)
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()
