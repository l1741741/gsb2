"""Local immutable SSTs and an atomically replaced live catalog."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
import tempfile
import threading
from uuid import uuid4


class Store:
    def __init__(self, root):
        self.root = Path(root)
        self.manifest = self.root / "CATALOG"
        self.lock = threading.Lock()
        if not self.manifest.exists():
            self.save_catalog({"generation": 0, "runs": []})
        self.sequence = max((row[0] for row in self.rows(self.catalog()["runs"])), default=0)

    def catalog(self):
        return json.loads(self.manifest.read_text(encoding="utf-8"))

    def save_catalog(self, value):
        staging = self.root / f"catalog-{uuid4().hex}.tmp"
        staging.write_text(json.dumps(value), encoding="utf-8")
        staging.replace(self.manifest)

    def new_run(self, records):
        path = self.root / f"run-{uuid4().hex}.sst"
        path.write_text(json.dumps(records, separators=(",", ":")), encoding="utf-8")
        return path.name

    def rows(self, names):
        return [
            row for name in names
            for row in json.loads((self.root / name).read_text(encoding="utf-8"))
        ]

    def flush(self, values):
        with self.lock:
            current = self.catalog()
            records = []
            for key, value in values.items():
                self.sequence += 1
                records.append([self.sequence, key, value])
            suffix = self.new_run(records)
            self.save_catalog({
                "generation": current["generation"] + 1,
                "runs": [*current["runs"], suffix],
            })
            return suffix

    @staticmethod
    def latest(rows):
        chosen = {}
        for sequence, key, value in rows:
            if key not in chosen or chosen[key][0] < sequence:
                chosen[key] = [sequence, key, value]
        return list(chosen.values())

    def read(self):
        with self.lock:
            return {key: value for _, key, value in self.latest(self.rows(self.catalog()["runs"]))}

    def compact(self, inputs, output_ready, finish_install):
        start = self.catalog()
        output = self.new_run(self.latest(self.rows(inputs)))
        written = (self.root / output).stat().st_size
        output_ready.set()
        if not finish_install.wait(5):
            raise TimeoutError("pause did not end")
        with self.lock:
            extra_written = self.install(start, inputs, output)
        return written + extra_written

    def install(self, start, inputs, output):
        self.save_catalog({
            "generation": start["generation"] + 1,
            "runs": [name for name in start["runs"] if name not in inputs] + [output],
        })
        for name in inputs:
            (self.root / name).unlink()
        return 0


def fingerprint(path):
    if not path.exists():
        return None
    status = path.stat()
    return status.st_ino, status.st_mtime_ns, hashlib.sha256(path.read_bytes()).hexdigest()


def probe(root, stem, cold_kib, write_count):
    store = Store(root)
    first = store.flush({stem: "hot-1"})
    second = store.flush({stem: "hot-2", stem + ":neighbour": "neighbour"})
    cold = store.flush({"zzz": "z" * (cold_kib * 1024)})
    cold_before = fingerprint(store.root / cold)
    ready, resume = threading.Event(), threading.Event()
    progress = []
    done = threading.Event()

    def persist_writes():
        for number in range(write_count):
            store.flush({f"n:{number}": f"late-{number}", stem: f"live-{number}"})
            progress.append(number)
        done.set()

    with ThreadPoolExecutor(max_workers=2) as pool:
        merge = pool.submit(store.compact, [first, second], ready, resume)
        if not ready.wait(4):
            raise RuntimeError("compaction never reached output")
        writer = pool.submit(persist_writes)
        try:
            done.wait(1.5)
            completed = len(progress)
        finally:
            resume.set()
        written = merge.result(4)
        writer.result(4)

    def omit_cold(values):
        return {key: value for key, value in values.items() if key != "zzz"}

    after = store.read()
    reopened = Store(root)
    recovered = reopened.read()
    unchanged = fingerprint(store.root / cold) == cold_before
    reopened.flush({"after-reopen": "confirmed"})
    later = Store(root).read()
    return {
        "after_install": omit_cold(after),
        "after_reopen": omit_cold(recovered),
        "reopen_after_more_writes": omit_cold(later),
        "cold_sha256": hashlib.sha256(recovered["zzz"].encode("utf-8")).hexdigest(),
        "unrelated_unchanged": unchanged,
        "compaction_bytes": written,
        "writes_completed_before_release": completed,
        "generation": reopened.catalog()["generation"],
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["probe"])
    parser.add_argument("--cold-kib", type=int, default=512)
    parser.add_argument("--writes", type=int, default=6)
    parser.add_argument("--stem", default="hot")
    parser.add_argument("--without-race", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="range-catalog-") as root:
        print(json.dumps(probe(root, args.stem, args.cold_kib,
                               0 if args.without_race else args.writes), sort_keys=True))


if __name__ == "__main__":
    main()
