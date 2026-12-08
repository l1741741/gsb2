"""Checkpoint the versioned key-value log."""
import argparse
from contextlib import contextmanager
import fcntl
import errno
import json
import os
from pathlib import Path
import time
import tempfile


EMPTY = {"revision": 0, "values": {}}


def read_checkpoint(path):
    return json.loads(path.read_text()) if path.exists() else EMPTY.copy()


class Kv:
    def __init__(self, directory):
        self.directory = directory
        directory.mkdir(parents=True, exist_ok=True)
        self.base = directory / "snapshot.json"
        self.wal = directory / "revision.wal"
        self.guard_file = directory / "append.lock"

    def data(self):
        snapshot = read_checkpoint(self.base)
        current = {"revision": snapshot["revision"], "values": dict(snapshot["values"])}
        if self.wal.exists():
            with self.wal.open() as stream:
                for line in stream:
                    revision, key, value = json.loads(line)
                    if revision > current["revision"]:
                        current["revision"] = revision
                        current["values"][key] = value
        return current

    @contextmanager
    def guard(self):
        with self.guard_file.open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield

    def put(self, key, value):
        with self.guard():
            revision = self.data()["revision"] + 1
            with self.wal.open("a") as stream:
                stream.write(json.dumps([revision, key, value]) + "\n")
                stream.flush()
                os.fsync(stream.fileno())

    def checkpoint(self, budget, ready=None, resume=None):
        with self.guard():
            snapshot = self.data()
        payload = json.dumps(snapshot, sort_keys=True).encode()
        if ready is not None:
            ready.touch()
            deadline = time.monotonic() + 10
            while not resume.exists():
                if time.monotonic() >= deadline:
                    raise TimeoutError("checkpoint did not resume")
                time.sleep(0.01)
        with tempfile.NamedTemporaryFile(dir=self.directory, prefix="candidate-", suffix=".tmp",
                                         delete=False) as handle:
            stage = Path(handle.name)
            incomplete = budget is not None and len(payload) > budget
            handle.write(payload[:budget] if incomplete else payload)
            handle.flush()
            os.fsync(handle.fileno())
        if incomplete:
            self.base.write_bytes(stage.read_bytes())
            raise OSError(errno.ENOSPC, os.strerror(errno.ENOSPC))
        with self.guard():
            os.replace(stage, self.base)
            self.wal.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    sub = parser.add_subparsers(dest="command", required=True)
    put = sub.add_parser("put")
    put.add_argument("key")
    put.add_argument("value", type=json.loads)
    checkpoint = sub.add_parser("checkpoint")
    checkpoint.add_argument("--available-bytes", type=int)
    checkpoint.add_argument("--ready", type=Path)
    checkpoint.add_argument("--resume", type=Path)
    sub.add_parser("base")
    sub.add_parser("read")
    args = parser.parse_args()
    db = Kv(args.directory)
    try:
        if args.command == "put":
            db.put(args.key, args.value)
            print("ack")
        elif args.command == "checkpoint":
            if (args.ready is None) != (args.resume is None):
                parser.error("--ready and --resume must be supplied together")
            db.checkpoint(args.available_bytes, args.ready, args.resume)
            print("saved")
        else:
            print(json.dumps(db.data() if args.command == "read" else read_checkpoint(db.base)))
    except OSError as exc:
        if exc.errno != errno.ENOSPC:
            raise
        parser.exit(28, "ENOSPC\n")


if __name__ == "__main__":
    main()
