"""Process persisted completion events."""
import argparse
import json
import os
from pathlib import Path


def load(path, default):
    return json.loads(path.read_text()) if path.exists() else default


def persist(path, payload):
    staged = path.with_suffix(".tmp")
    with staged.open("w") as stream:
        json.dump(payload, stream, separators=(",", ":"))
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(staged, path)


class Outbox:
    def __init__(self, directory):
        self.directory = directory
        self.directory.mkdir(parents=True, exist_ok=True)
        self.log = self.directory / "outbox.wal"
        self.cursor = self.directory / "cursor.json"
        self.results = self.directory / "results.json"

    def events(self):
        if self.log.exists():
            with self.log.open() as stream:
                for line in stream:
                    yield json.loads(line)

    def enqueue(self, number, account, credit, body):
        with self.log.open("a") as stream:
            stream.write(json.dumps([number, account, credit, body], separators=(",", ":")) + "\n")
            stream.flush()
            os.fsync(stream.fileno())

    def applied(self):
        return load(self.results, [])

    def compact(self, last):
        staged = self.log.with_suffix(".tmp")
        with staged.open("w") as stream:
            for event in self.events():
                if event[0] > last:
                    stream.write(json.dumps(event, separators=(",", ":")) + "\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(staged, self.log)

    def consume(self, limit, interrupt):
        last = load(self.cursor, 0)
        applied = self.applied()
        done = {entry[0] for entry in applied}
        count = 0
        for number, account, credit, body in self.events():
            if number <= last:
                continue
            if number not in done:
                applied.append([number, account, credit])
                persist(self.results, applied)
                done.add(number)
            if interrupt:
                os._exit(97)
            persist(self.cursor, number)
            last = number
            count += 1
            if count >= limit:
                break
        self.compact(last)
        return count


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    sub = parser.add_subparsers(dest="command", required=True)
    add = sub.add_parser("enqueue")
    add.add_argument("event", type=int)
    add.add_argument("account")
    add.add_argument("credit", type=int)
    add.add_argument("--body-bytes", type=int, default=0)
    consume = sub.add_parser("consume")
    consume.add_argument("--limit", type=int, default=1)
    consume.add_argument("--interrupt-in-completion", action="store_true")
    sub.add_parser("results")
    sub.add_parser("wal-bytes")
    args = parser.parse_args()
    box = Outbox(args.directory)
    if args.command == "enqueue":
        box.enqueue(args.event, args.account, args.credit, "a" * args.body_bytes)
        print("ack")
    elif args.command == "consume":
        print(box.consume(args.limit, args.interrupt_in_completion))
    elif args.command == "results":
        print(json.dumps(box.applied()))
    else:
        print(box.log.stat().st_size if box.log.exists() else 0)


if __name__ == "__main__":
    main()
