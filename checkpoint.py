"""Checkpoint the versioned key-value log."""
import argparse
from contextlib import contextmanager
import fcntl
import errno
import json
import os
from pathlib import Path
import time


EMPTY = {"revision": 0, "values": {}}

# Single, reused staging file. Failed attempts overwrite it instead of
# leaving a new candidate-*.tmp behind on every retry.
STAGE_NAME = "candidate.tmp"


def read_checkpoint(path):
    return json.loads(path.read_text()) if path.exists() else EMPTY.copy()


class Kv:
    def __init__(self, directory):
        self.directory = directory
        directory.mkdir(parents=True, exist_ok=True)
        self.base = directory / "snapshot.json"
        self.wal = directory / "revision.wal"
        self.guard_file = directory / "append.lock"
        self.stage = directory / STAGE_NAME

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

    def _wait_while_paused(self, ready, resume):
        if ready is None:
            return
        ready.touch()
        deadline = time.monotonic() + 10
        while not resume.exists():
            if time.monotonic() >= deadline:
                raise TimeoutError("checkpoint did not resume")
            time.sleep(0.01)

    def checkpoint(self, budget, ready=None, resume=None):
        # First guarded section: pin the revisions already covered by an
        # existing checkpoint plus the current WAL. The lock is released
        # afterwards so other processes can still complete writes while the
        # checkpoint is paused.
        with self.guard():
            snapshot = self.data()
        self._wait_while_paused(ready, resume)

        # Second guarded section: no put can interleave from here on. Merge
        # every write that was acknowledged while the lock was free (during
        # the pause or the staging work) into the snapshot, so confirmed
        # writes are never discarded by the publish.
        with self.guard():
            snapshot = self._merge_recent_wal(snapshot)
            payload = json.dumps(snapshot, sort_keys=True).encode()

            incomplete = budget is not None and len(payload) > budget
            # Always truncate the reused staging file first: a leftover from
            # a previous failed attempt must not survive below the new bytes.
            with self.stage.open("wb") as handle:
                handle.write(payload[:budget] if incomplete else payload)
                handle.flush()
                os.fsync(handle.fileno())

            if incomplete:
                # Keep the previous snapshot.json untouched: it remains the
                # last valid checkpoint and can still be read on reopen.
                raise OSError(errno.ENOSPC, os.strerror(errno.ENOSPC))

            os.replace(self.stage, self.base)
            self._truncate_wal(snapshot["revision"])

    def _merge_recent_wal(self, snapshot):
        """Fold WAL entries newer than the snapshot into the snapshot."""
        merged = {"revision": snapshot["revision"],
                  "values": dict(snapshot["values"])}
        if self.wal.exists():
            with self.wal.open() as stream:
                for line in stream:
                    if not line.strip():
                        continue
                    revision, key, value = json.loads(line)
                    if revision > merged["revision"]:
                        merged["revision"] = revision
                        merged["values"][key] = value
        return merged

    def _truncate_wal(self, checkpointed_revision):
        """Drop only WAL entries already covered by the snapshot.

        Entries with a higher revision (e.g. writes acknowledged while the
        checkpoint was paused) are kept, so confirmed writes survive the
        checkpoint publish.
        """
        if not self.wal.exists():
            return
        kept = []
        with self.wal.open() as stream:
            for line in stream:
                if not line.strip():
                    continue
                revision, key, value = json.loads(line)
                if revision > checkpointed_revision:
                    kept.append(line)
        if kept:
            with self.stage.open("w") as handle:
                handle.writelines(kept)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(self.stage, self.wal)
        else:
            self.wal.unlink()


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
