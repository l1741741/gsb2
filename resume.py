"""Restartable compaction with recycled output slots and a durable retry queue."""
import argparse
import json
import os
from pathlib import Path
from uuid import uuid4


def persist(path, data):
    stage = path.with_suffix(path.suffix + ".temp")
    with stage.open("w", encoding="utf-8") as stream:
        json.dump(data, stream, separators=(",", ":"))
        stream.flush()
        os.fsync(stream.fileno())
    stage.replace(path)
    parent = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(parent)
    finally:
        os.close(parent)


class Store:
    def __init__(self, root):
        self.root = root
        root.mkdir(exist_ok=True)
        self.catalog = root / "catalog.json"

    def state(self):
        return json.loads(self.catalog.read_text())

    def output(self, slot, values):
        generation = uuid4().hex
        persist(self.root / slot, {"gen": generation, "values": values})
        return {"slot": slot, "gen": generation}

    def read(self, ref):
        try:
            data = json.loads((self.root / ref["slot"]).read_text())
        except FileNotFoundError:
            return None
        return data["values"] if data["gen"] == ref["gen"] else None

    def seed(self):
        state = {
            "table": self.output("merge-0.sst", {"table-a": "A", "table-z": "Z"}),
            "live": self.output("live.sst", {"live-key": "before"}),
            "retry": None,
            "cleanup": [],
        }
        persist(self.catalog, state)

    def arrange(self, step, checkpoint):
        state = self.state()
        base = state["table"]
        slot = "merge-1.sst" if base["slot"] == "merge-0.sst" else "merge-0.sst"
        discarded = self.output(slot, {"discarded-old-candidate": "o" * 16384})
        other = self.output(f"orphan-{step}.sst", {"other-cancelled-job": "u" * 16384})
        state["cleanup"].extend([discarded, other])
        state["retry"] = {"input": base, "slot": slot, "output": None}
        if checkpoint == "none":
            self.remove_retired(state)
        persist(self.catalog, state)
        out = self.output(slot, self.read(base))
        state["retry"]["output"] = out
        persist(self.catalog, state)
        if checkpoint == "staged":
            stop(out)
        self.promote(state)
        persist(self.catalog, state)
        if checkpoint == "published":
            stop(out)
        self.recover()
        return {"output": out}

    def write(self, token):
        state = self.state()
        state["live"] = self.output("live.sst", {"live-key": token})
        persist(self.catalog, state)

    def promote(self, state):
        ready = state["retry"]
        if ready is None or ready["output"] is None:
            return
        out = ready["output"]
        if ready["input"] == state["table"] and self.read(out) is not None:
            state["cleanup"].append(state["table"])
            state["table"] = out
        else:
            state["cleanup"].append(out)
        state["retry"] = None

    def remove_retired(self, state):
        for ref in state["cleanup"]:
            (self.root / ref["slot"]).unlink(missing_ok=True)
        state["cleanup"] = []

    def recover(self):
        state = self.state()
        self.remove_retired(state)
        self.promote(state)
        self.remove_retired(state)
        persist(self.catalog, state)
        return self.inspect()

    def inspect(self):
        state = self.state()
        values, missing = {}, []
        for ref in (state["table"], state["live"]):
            rows = self.read(ref)
            if rows is None:
                missing.append(ref["slot"])
            else:
                values.update(rows)
        all_files = list(self.root.glob("*.sst"))
        active = {state["table"]["slot"], state["live"]["slot"]}
        return {
            "table": state["table"],
            "values": values,
            "missing": missing,
            "sst_files": len(all_files),
            "sst_bytes": sum(path.stat().st_size for path in all_files),
            "orphan_files": sum(path.name not in active for path in all_files),
        }


def stop(output):
    print(json.dumps({"output": output}), flush=True)
    os._exit(71)


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("--root", type=Path, required=True)
    commands = cli.add_subparsers(dest="command", required=True)
    commands.add_parser("seed")
    arrange = commands.add_parser("arrange")
    arrange.add_argument("--step", type=int, required=True)
    arrange.add_argument("--interrupt", choices=["staged", "published", "none"], default="staged")
    commands.add_parser("write").add_argument("token")
    commands.add_parser("recover")
    args = cli.parse_args()
    store = Store(args.root)
    if args.command == "seed":
        store.seed()
    elif args.command == "arrange":
        print(json.dumps(store.arrange(args.step, args.interrupt), sort_keys=True))
    elif args.command == "write":
        store.write(args.token)
    else:
        print(json.dumps(store.recover(), sort_keys=True))


if __name__ == "__main__":
    main()
