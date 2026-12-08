"""Crashable installation of a partitioned immutable run."""
import argparse
import hashlib
import json
import os
from pathlib import Path
from uuid import uuid4


class Store:
    def __init__(self, root):
        self.root = root
        self.catalog = root / "CATALOG"
        self.intent = root / "INSTALL"
        self.root.mkdir(exist_ok=True)

    def active(self):
        return json.loads(self.catalog.read_text())

    def write_catalog(self, active):
        self.replace(self.catalog, active)

    def replace(self, path, contents):
        stage = path.with_suffix(".stage")
        write(stage, contents)
        os.replace(stage, path)
        descriptor = os.open(self.root, os.O_RDONLY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)

    def new_run(self, kind, data):
        path = self.root / f"{kind}-{uuid4().hex}.sst"
        write(path, data)
        return {"kind": kind, "file": path.name}

    def recover(self):
        active = self.active()
        names = {row["file"] for row in active}
        for path in self.root.glob("*.sst"):
            if path.name not in names:
                path.unlink()
        self.intent.unlink(missing_ok=True)
        return active

    def scan(self, runs):
        visible = {}
        for entry in runs:
            for sequence, key, value in json.loads((self.root / entry["file"]).read_text()):
                if key not in visible or visible[key][0] < sequence:
                    visible[key] = (sequence, key, value)
        return [visible[key] for key in sorted(visible)]

    def compact(self, stop):
        snapshot = self.recover()
        selected = [row for row in snapshot if row["kind"] != "guard"]
        guard = [row for row in snapshot if row["kind"] == "guard"]
        items = self.scan(selected)
        middle = (len(items) + 1) // 2
        install = {"previous": snapshot, "complete": None}
        self.replace(self.intent, install)
        left = self.new_run("merged-left", items[:middle])
        self.write_catalog([*guard, left])
        crash(stop, "first-output")
        right = self.new_run("merged-right", items[middle:])
        install["complete"] = [*guard, left, right]
        self.replace(self.intent, install)
        crash(stop, "all-outputs")
        self.write_catalog(install["complete"])
        crash(stop, "after-publish")
        self.recover()

    def interrupt_legacy_install(self):
        snapshot = self.active()
        selected = [entry for entry in snapshot if entry["kind"] != "guard"]
        guard = [entry for entry in snapshot if entry["kind"] == "guard"]
        items = self.scan(selected)
        self.replace(self.intent, {"previous": snapshot, "complete": None})
        first = self.new_run("merged-left", items[:(len(items) + 1) // 2])
        self.write_catalog([*guard, first])
        os._exit(71)

    def seed(self, size):
        def item(sequence, label, key):
            return [sequence, key, label.ljust(size, "+")]

        self.write_catalog([
            self.new_run("old-east", [item(1, "old-a", "a"), item(1, "old-m", "m"), item(1, "old-z", "z")]),
            self.new_run("old-west", [item(2, "new-a", "a"), item(2, "new-c", "c"), item(2, "new-x", "x")]),
            self.new_run("guard", [item(1, "guard", "guard")]),
        ])

    def inspect(self):
        active = self.recover()
        return {
            "kinds": sorted(row["kind"] for row in active),
            "items": [[key, value[:5], len(value), hashlib.sha256(value.encode()).hexdigest()]
                      for _, key, value in self.scan(active)],
            "disk_bytes": sum(path.stat().st_size for path in self.root.glob("*.sst")),
            "orphan_names": sorted({path.name for path in self.root.glob("*.sst")} -
                                   {row["file"] for row in active}),
        }


def write(path, value):
    with path.open("w", encoding="utf-8") as handle:
        json.dump(value, handle, separators=(",", ":"))
        handle.flush()
        os.fsync(handle.fileno())


def crash(requested, checkpoint):
    if requested == checkpoint:
        os._exit(71)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, required=True)
    commands = parser.add_subparsers(dest="command", required=True)
    seed = commands.add_parser("seed")
    seed.add_argument("--payload-bytes", type=int, default=4096)
    compact = commands.add_parser("compact")
    compact.add_argument("--crash-at", choices=["first-output", "all-outputs", "after-publish"])
    commands.add_parser("inspect")
    commands.add_parser("legacy-interrupt")
    args = parser.parse_args()
    store = Store(args.root)
    if args.command == "seed":
        store.seed(args.payload_bytes)
    elif args.command == "compact":
        store.compact(args.crash_at)
    elif args.command == "legacy-interrupt":
        store.interrupt_legacy_install()
    else:
        print(json.dumps(store.inspect(), sort_keys=True))


if __name__ == "__main__":
    main()
