"""Small blob-separated store with read leases independent of the compactor."""
import argparse
import hashlib
import json
import os
from pathlib import Path
from uuid import uuid4


def sync_write(path, payload):
    with path.open("wb") as stream:
        stream.write(payload)
        stream.flush()
        os.fsync(stream.fileno())


def atomic_json(path, data):
    stage = path.with_suffix(".pending")
    sync_write(stage, json.dumps(data).encode())
    stage.replace(path)
    handle = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(handle)
    finally:
        os.close(handle)


def read_json(path):
    return json.loads(path.read_text())


class Store:
    def __init__(self, root):
        self.root = root
        self.root.mkdir(exist_ok=True)
        self.manifest = root / "current.json"
        self.leases = root / "leases.json"

    def write_blob(self, payload):
        name = f"{uuid4().hex}.blob"
        sync_write(self.root / name, payload)
        return name

    def seed(self, hot_kib, cold_kib):
        values = {"hot:item": ("hot-data", hot_kib), "hot:changed": ("old-data", hot_kib),
                  "untouched": ("cold-data", cold_kib)}
        atomic_json(self.manifest, {
            key: self.write_blob(token.encode().ljust(kib * 1024, b"+"))
            for key, (token, kib) in values.items()
        })
        atomic_json(self.leases, {})

    def put(self, key, token, kib):
        refs = read_json(self.manifest)
        refs[key] = self.write_blob(token.encode().ljust(kib * 1024, b"+"))
        atomic_json(self.manifest, refs)

    def pin(self, name):
        recent = read_json(self.leases)
        recent[name] = read_json(self.manifest)
        atomic_json(self.leases, recent)

    def release(self, name):
        recent = read_json(self.leases)
        del recent[name]
        atomic_json(self.leases, recent)
        # The released view no longer holds anything: collect value files that
        # no remaining view references, keeping the current ones intact.
        self.collect(read_json(self.leases), read_json(self.manifest))

    def retained(self, leases, current):
        names = set(current.values())
        for refs in leases.values():
            names.update(refs.values())
        return names

    def collect(self, leases, current):
        retained = self.retained(leases, current)
        for file in self.root.glob("*.blob"):
            if file.name not in retained:
                file.unlink()

    def recover(self):
        # Value files stay alive for as long as any read lease's view names
        # them, so an interrupted merge cannot invalidate an open read handle.
        current = read_json(self.manifest)
        self.collect(read_json(self.leases), current)
        return current

    def merge(self, prefix, checkpoint):
        refs = read_json(self.manifest)
        candidates = [key for key in sorted(refs) if key.startswith(prefix)]
        copied = 0
        for index, key in enumerate(candidates):
            previous = self.root / refs[key]
            refs[key] = self.write_blob(previous.read_bytes())
            copied += (self.root / refs[key]).stat().st_size
            if index == 0:
                checkpoint.show("first-copy", copied)
        atomic_json(self.manifest, refs)
        checkpoint.show("published", copied)
        return copied

    def inspect(self, cleanup=True):
        current = self.recover() if cleanup else read_json(self.manifest)
        pins = read_json(self.leases)
        file = self.root / current["untouched"]
        status = file.stat()
        return {
            "refs": current,
            "current": self.digests(current),
            "pins": {name: self.digests(refs) for name, refs in pins.items()},
            "blob_bytes": sum(path.stat().st_size for path in self.root.glob("*.blob")),
            "cold_fingerprint": [status.st_ino, status.st_mtime_ns],
        }

    def digests(self, refs):
        values = {}
        for key, name in refs.items():
            try:
                values[key] = hashlib.sha256((self.root / name).read_bytes()).hexdigest()
            except FileNotFoundError:
                values[key] = "missing"
        return values


class Interruption:
    def __init__(self, stage):
        self.stage = stage

    def show(self, stage, size):
        if self.stage == stage:
            print(json.dumps({"stage": stage, "bytes": size}), flush=True)
            os._exit(71)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, required=True)
    commands = parser.add_subparsers(dest="command", required=True)
    seed = commands.add_parser("seed")
    seed.add_argument("--hot-kib", type=int, default=64)
    seed.add_argument("--cold-kib", type=int, default=512)
    put = commands.add_parser("put")
    put.add_argument("key")
    put.add_argument("token")
    put.add_argument("--kib", type=int, default=64)
    commands.add_parser("pin").add_argument("name")
    commands.add_parser("release").add_argument("name")
    merge = commands.add_parser("merge")
    merge.add_argument("--prefix", default="hot:")
    merge.add_argument("--crash-at", choices=["first-copy", "published"])
    inspect = commands.add_parser("inspect")
    inspect.add_argument("--without-cleanup", action="store_true")
    args = parser.parse_args()
    store = Store(args.root)
    if args.command == "seed":
        store.seed(args.hot_kib, args.cold_kib)
    elif args.command == "put":
        store.put(args.key, args.token, args.kib)
    elif args.command == "pin":
        store.pin(args.name)
    elif args.command == "release":
        store.release(args.name)
    elif args.command == "merge":
        print(json.dumps({"stage": "completed", "bytes": store.merge(args.prefix, Interruption(args.crash_at))}))
    elif args.command == "inspect":
        print(json.dumps(store.inspect(not args.without_cleanup), sort_keys=True))


if __name__ == "__main__":
    main()
