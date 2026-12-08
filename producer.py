"""Durable updates produced by one active epoch."""
import argparse
import json
import os
from pathlib import Path


class Producer:
    def __init__(self, directory):
        self.directory = directory
        directory.mkdir(parents=True, exist_ok=True)
        self.save = directory / "producer.json"
        self.epoch = 1
        self.sequence = 0
        self.requests = {}
        self.values = {}
        if self.save.exists():
            saved = json.loads(self.save.read_text())
            self.sequence = saved["sequence"]
            self.epoch = saved["epoch"]
            self.requests = saved["requests"]
            self.values = saved["values"]
        for volume in sorted(directory.glob("*.wal")):
            with volume.open() as stream:
                for line in stream:
                    frame = json.loads(line)
                    if frame["sequence"] > self.sequence:
                        self.apply(frame)

    def request_key(self, epoch, request):
        return f"{epoch}:{request}"

    def apply(self, frame):
        self.sequence = frame["sequence"]
        self.epoch = frame["epoch"]
        if "request" in frame:
            key = self.request_key(self.epoch, frame["request"])
            result = frame["result"]
            self.requests[key] = result
            self.values[result["key"]] = result["value"]

    def append(self, frame):
        next_sequence = self.sequence + 1
        frame["sequence"] = next_sequence
        volume = self.directory / f"{(next_sequence - 1) // 4:08d}.wal"
        with volume.open("a") as stream:
            stream.write(json.dumps(frame, separators=(",", ":")) + "\n")
            stream.flush()
            os.fsync(stream.fileno())
        self.apply(frame)

    def submit(self, epoch, request, key, value):
        previous = self.requests.get(self.request_key(epoch, request))
        if previous is not None:
            return previous
        if epoch != self.epoch:
            raise ValueError("producer epoch is not active")
        result = {"epoch": epoch, "request": request, "key": key, "value": value}
        self.append({"epoch": epoch, "request": request, "result": result})
        return result

    def checkpoint(self):
        data = {"sequence": self.sequence, "epoch": self.epoch,
                "requests": self.requests, "values": self.values}
        stage = self.directory / "producer.tmp"
        with stage.open("w") as stream:
            json.dump(data, stream, separators=(",", ":"))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(stage, self.save)
        for volume in self.directory.glob("*.wal"):
            volume.unlink()

    def handoff(self, epoch, interrupt):
        if epoch <= self.epoch:
            raise ValueError("target epoch must be newer")
        if interrupt == "before":
            os._exit(97)
        self.append({"epoch": epoch})
        if interrupt == "after":
            os._exit(97)
        self.checkpoint()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    commands = parser.add_subparsers(dest="command", required=True)
    send = commands.add_parser("submit")
    send.add_argument("epoch", type=int)
    send.add_argument("request", type=int)
    send.add_argument("key")
    send.add_argument("value", type=json.loads)
    handoff = commands.add_parser("handoff")
    handoff.add_argument("epoch", type=int)
    handoff.add_argument("--interrupt", choices=["before", "after"])
    commands.add_parser("status")
    commands.add_parser("checkpoint")
    args = parser.parse_args()
    producer = Producer(args.directory)
    try:
        if args.command == "submit":
            print(json.dumps(producer.submit(args.epoch, args.request, args.key, args.value)))
        elif args.command == "handoff":
            producer.handoff(args.epoch, args.interrupt)
            print("ack")
        elif args.command == "checkpoint":
            producer.checkpoint()
            print("saved")
        else:
            print(json.dumps({"epoch": producer.epoch, "values": producer.values}))
    except ValueError as exc:
        parser.exit(2, str(exc) + "\n")


if __name__ == "__main__":
    main()
