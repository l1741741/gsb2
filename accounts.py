"""Maintain an account lookup index derived from the account journal."""
import argparse
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import time
import tempfile


def sync_json(path, value):
    with path.open("w") as stream:
        json.dump(value, stream, sort_keys=True)
        stream.flush()
        os.fsync(stream.fileno())


def load_json(path):
    return json.loads(path.read_text()) if path.exists() else {}


class Accounts:
    def __init__(self, directory):
        self.directory = directory
        directory.mkdir(parents=True, exist_ok=True)
        self.journal = directory / "accounts.log"
        self.index = directory / "index.json"
        self.lock = directory / "append.lock"

    def append(self, account, region):
        with self.writer_guard(), self.journal.open("a") as stream:
            stream.write(json.dumps([account, region]) + "\n")
            stream.flush()
            os.fsync(stream.fileno())

    @contextmanager
    def writer_guard(self):
        with self.lock.open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield

    def source(self):
        with self.writer_guard():
            limit = self.journal.stat().st_size
        latest = {}
        with self.journal.open("rb") as stream:
            for line in stream.read(limit).splitlines():
                account, region = json.loads(line)
                latest[account] = region
        return latest, limit

    def rebuild(self, fail_after, ready_file=None, resume_file=None):
        latest, offset = self.source()
        if ready_file is not None:
            ready_file.touch()
            deadline = time.monotonic() + 10
            while not resume_file.exists():
                if time.monotonic() >= deadline:
                    raise TimeoutError("consumer did not resume")
                time.sleep(0.01)
        with tempfile.NamedTemporaryFile(dir=self.directory, prefix="build-", suffix=".tmp",
                                         delete=False) as handle:
            stage = Path(handle.name)
        result = {}
        for processed, (account, region) in enumerate(latest.items(), 1):
            result[account] = region
            if processed == fail_after:
                sync_json(stage, result)
                sync_json(self.index, result)
                os._exit(97)
        sync_json(stage, result)
        os.replace(stage, self.index)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    commands = parser.add_subparsers(dest="command", required=True)
    put = commands.add_parser("record")
    put.add_argument("account")
    put.add_argument("region")
    rebuild = commands.add_parser("rebuild")
    rebuild.add_argument("--interrupt-after", type=int)
    rebuild.add_argument("--ready", type=Path)
    rebuild.add_argument("--resume", type=Path)
    commands.add_parser("lookup")
    args = parser.parse_args()
    accounts = Accounts(args.directory)
    if args.command == "record":
        accounts.append(args.account, args.region)
        print("ack")
    elif args.command == "rebuild":
        if (args.ready is None) != (args.resume is None):
            parser.error("--ready and --resume must be supplied together")
        accounts.rebuild(args.interrupt_after, args.ready, args.resume)
        print("published")
    else:
        print(json.dumps(load_json(accounts.index), sort_keys=True))


if __name__ == "__main__":
    main()
