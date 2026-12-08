"""Read the encoded transaction log used by the settlement ledger."""
import argparse
import json
import os
from pathlib import Path


class Ledger:
    def __init__(self, directory):
        directory.mkdir(parents=True, exist_ok=True)
        self.wal = directory / "ledger.wal"
        self.state = self.recover()

    def frames(self):
        if self.wal.exists():
            with self.wal.open("rb") as stream:
                for line in stream:
                    if not line.endswith(b"\n"):
                        break
                    yield json.loads(line)

    def decode(self, row, version):
        return {
            "amount": row["amount"],
            "currency": row.get("currency", "CNY" if version == 1 else "USD"),
            "clearing": row.get("clearing", version != 1),
            "memo": row.get("memo", ""),
        }

    def recover(self):
        frames = list(self.frames())
        version = max((frame.get("schema", 1) for frame in frames), default=1)
        state = {}
        pending = None
        for frame in frames:
            if frame["kind"] == "begin":
                pending = {}
            elif frame["kind"] == "row" and pending is not None:
                pending[frame["key"]] = self.decode(frame["row"], version)
            elif frame["kind"] == "commit" and pending is not None:
                state.update(pending)
                pending = None
        if pending:
            state.update(pending)
        return state

    def append(self, frame, cut=False):
        encoded = json.dumps(frame, separators=(",", ":")).encode() + b"\n"
        with self.wal.open("ab") as stream:
            stream.write(encoded[:-4] if cut else encoded)
            stream.flush()
            os.fsync(stream.fileno())
        if cut:
            os._exit(97)

    def apply(self, txid, schema, changes, interrupt=None):
        self.append({"kind": "begin", "tx": txid, "schema": schema})
        for number, (key, row) in enumerate(changes.items()):
            self.append({"kind": "row", "tx": txid, "schema": schema, "key": key, "row": row},
                        cut=interrupt == f"row-{number}")
        self.append({"kind": "commit", "tx": txid}, cut=interrupt == "commit")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    sub = parser.add_subparsers(dest="command", required=True)
    change = sub.add_parser("apply")
    change.add_argument("transaction")
    change.add_argument("schema", type=int, choices=[1, 2])
    change.add_argument("data", type=Path)
    change.add_argument("--interrupt")
    get = sub.add_parser("get")
    get.add_argument("keys", nargs="+")
    args = parser.parse_args()
    db = Ledger(args.directory)
    if args.command == "apply":
        changes = json.loads(args.data.read_text())
        db.apply(args.transaction, args.schema, changes, args.interrupt)
        print("ack")
    else:
        print(json.dumps({key: db.state.get(key) for key in args.keys}))


if __name__ == "__main__":
    main()
