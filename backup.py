"""Install a backup's pair of column families and replay the online journal."""
import argparse
import json
import os
from pathlib import Path
import tempfile

FAMILIES = ("customers", "balances")


def read(path, default=None):
    if not path.exists():
        return default
    return json.loads(path.read_text())


def save(path, payload):
    with path.open("w") as stream:
        json.dump(payload, stream, sort_keys=True)
        stream.flush()
        os.fsync(stream.fileno())


class Database:
    def __init__(self, directory):
        self.directory = directory
        directory.mkdir(parents=True, exist_ok=True)
        self.journal = directory / "online.wal"

    def entries(self):
        if self.journal.exists():
            with self.journal.open() as stream:
                for line in stream:
                    yield json.loads(line)

    def write(self, sequence, family, key, value):
        with self.journal.open("a") as stream:
            stream.write(json.dumps([sequence, family, key, value]) + "\n")
            stream.flush()
            os.fsync(stream.fileno())

    def snapshot(self):
        return {"sequence": read(self.directory / "sequence.json", 0),
                **{family: read(self.directory / f"{family}.json", {}) for family in FAMILIES}}

    def online(self):
        base = self.snapshot()
        for sequence, family, key, value in self.entries():
            if sequence > base["sequence"]:
                base[family][key] = value
        return base

    def install(self, origin, interrupt):
        snapshot = read(origin)
        for family in FAMILIES:
            with tempfile.NamedTemporaryFile(dir=self.directory, prefix="restore-",
                                             suffix=".tmp", delete=False) as staged:
                stage = Path(staged.name)
            save(stage, snapshot[family])
            if family == FAMILIES[0] and interrupt:
                save(self.directory / f"{family}.json", snapshot[family])
                os._exit(97)
            os.replace(stage, self.directory / f"{family}.json")
        save(self.directory / "sequence.json",
             max([snapshot["sequence"], *(row[0] for row in self.entries())]))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    sub = parser.add_subparsers(dest="command", required=True)
    install = sub.add_parser("restore")
    install.add_argument("backup", type=Path)
    install.add_argument("--interrupt-between-families", action="store_true")
    put = sub.add_parser("put")
    put.add_argument("sequence", type=int)
    put.add_argument("family", choices=FAMILIES)
    put.add_argument("key")
    put.add_argument("value", type=json.loads)
    sub.add_parser("read")
    sub.add_parser("base")
    args = parser.parse_args()
    db = Database(args.directory)
    if args.command == "restore":
        db.install(args.backup, args.interrupt_between_families)
        print("restored")
    elif args.command == "put":
        db.write(args.sequence, args.family, args.key, args.value)
        print("ack")
    else:
        print(json.dumps(db.online() if args.command == "read" else db.snapshot(), sort_keys=True))


if __name__ == "__main__":
    main()
