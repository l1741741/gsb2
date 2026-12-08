import argparse
import json
import sys
import tempfile

from store import Store, fingerprint


def replay(actions):
    with tempfile.TemporaryDirectory(prefix="run-merge-") as directory:
        store = Store(directory)
        runs = {}
        results = []
        for command in actions:
            op = command["op"]
            name = command.get("name")
            tag = command.get("tag")
            if op == "put":
                store.append(kind="put", key=command["key"], value=command["value"])
            elif op == "delete":
                store.append(kind="range_delete", lo=command["lo"], hi=command["hi"])
            elif op == "flush":
                runs[name] = store.flush()
            elif op == "snapshot":
                store.snapshots[name] = store.sequence
            elif op == "release":
                del store.snapshots[name]
            elif op == "compact":
                inputs = command["runs"]
                others = {label: fingerprint(path) for label, path in runs.items()
                          if label not in inputs and path.is_file()}
                output = store.compact([runs.pop(label) for label in inputs])
                runs[name] = output
                if tag is not None:
                    results.append({
                        "tag": tag, "written_bytes": output.stat().st_size,
                        "selected_bytes": output.stat().st_size,
                        "unchanged": sorted(label for label, status in others.items()
                                            if fingerprint(runs[label]) == status),
                    })
            elif op == "read":
                values = store.read(command.get("snapshot"))
                ignored = command.get("ignore", [])
                wanted = command.get("only", values)
                results.append({"tag": tag, "values": {key: value for key, value in values.items()
                                                       if key not in ignored and key in wanted}})
            elif op == "reopen":
                if store.snapshots or store.pending:
                    raise ValueError("reopen requires released snapshots and flushed writes")
                store = Store(directory)
            else:
                raise ValueError(op)
        return results


def probe(cycles, cold_kib, include_merge):
    commands = [
        {"op": "put", "key": key, "value": key * 1024}
        for key in ("b", "d", "f")
    ]
    commands.extend([
        {"op": "flush", "name": "older"},
        {"op": "put", "key": "z", "value": "z" * (1024 * cold_kib)},
        {"op": "flush", "name": "cold"},
        {"op": "snapshot", "name": "before"},
        {"op": "delete", "lo": "b", "hi": "f"},
        {"op": "flush", "name": "delete"},
        {"op": "snapshot", "name": "after"},
        {"op": "put", "key": "c", "value": "new"},
        {"op": "flush", "name": "latest"},
    ])
    if include_merge:
        commands.append({"op": "compact", "runs": ["delete", "latest"], "name": "joined", "tag": "partial"})
    for snap in ("before", "after", None):
        commands.append({"op": "read", "snapshot": snap, "ignore": ["z"], "tag": snap or "current"})
    if include_merge:
        commands.append({"op": "release", "name": "before"})
        commands.append({"op": "compact", "runs": ["older", "joined"], "name": "joined", "tag": "one_pin"})
        commands.append({"op": "read", "snapshot": "after", "ignore": ["z"], "tag": "last_pin"})
        commands.append({"op": "release", "name": "after"})
        for index in range(cycles):
            commands.extend([
                {"op": "put", "key": "c", "value": str(index).zfill(8) + "v" * 1016},
                {"op": "flush", "name": "update"},
                {"op": "compact", "runs": ["joined", "update"], "name": "joined", "tag": f"cycle-{index+1}"},
            ])
    results = replay(commands)
    for row in results:
        if "values" in row:
            row["keys"] = sorted(row.pop("values"))
    return results


def main():
    cli = argparse.ArgumentParser()
    sub = cli.add_subparsers(dest="command", required=True)
    workload = sub.add_parser("probe")
    workload.add_argument("--cycles", type=int, default=12)
    workload.add_argument("--cold-kib", type=int, default=512)
    workload.add_argument("--without-merge", action="store_true")
    sub.add_parser("replay")
    args = cli.parse_args()
    result = replay(json.load(sys.stdin)) if args.command == "replay" else probe(
        args.cycles, args.cold_kib, not args.without_merge)
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()
