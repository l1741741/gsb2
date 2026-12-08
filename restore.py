"""Restore a range of versions from a checkpoint and incremental chunks."""
import argparse
import json
import os
from pathlib import Path
import tempfile


def parse(path):
    return json.loads(path.read_text())


def save(path, data):
    with path.open("w") as stream:
        json.dump(data, stream, sort_keys=True, separators=(",", ":"))
        stream.flush()
        os.fsync(stream.fileno())


class Restore:
    def __init__(self, directory):
        directory.mkdir(parents=True, exist_ok=True)
        self.directory = directory
        self.current = directory / "installed.json"

    def view(self):
        if not self.current.exists():
            return {"through": 0, "items": {}}
        installed = parse(self.current)
        visible = {key: row for key, row in installed["items"].items() if row["value"] is not None}
        return {"through": installed["through"], "items": visible}

    def replace(self, manifest_path, through, interrupt):
        manifest = parse(manifest_path)
        origin = manifest_path.parent
        base = parse(origin / manifest["checkpoint"])
        if through < base["through"]:
            raise ValueError("restore boundary predates checkpoint")
        snapshot = {"through": through, "items": dict(base["items"])}
        processed = []
        with tempfile.NamedTemporaryFile(dir=self.directory, prefix="restore-",
                                         suffix=".tmp", delete=False) as handle:
            staged = Path(handle.name)
        for chunk in manifest["chunks"]:
            for edit in parse(origin / chunk["file"]):
                if base["through"] < edit["version"] <= through:
                    row = {"version": edit["version"], "value": edit["value"]}
                    snapshot["items"][edit["key"]] = row
            processed.append(chunk["id"])
            if len(processed) == interrupt:
                save(staged, snapshot)
                save(self.current, snapshot)
                os._exit(97)
        save(staged, snapshot)
        os.replace(staged, self.current)
        return processed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    commands = parser.add_subparsers(dest="command", required=True)
    install = commands.add_parser("restore")
    install.add_argument("manifest", type=Path)
    install.add_argument("--through", required=True, type=int)
    install.add_argument("--interrupt-after", type=int)
    commands.add_parser("read")
    args = parser.parse_args()
    restore = Restore(args.directory)
    if args.command == "restore":
        chunks = restore.replace(args.manifest, args.through, args.interrupt_after)
        print(json.dumps({"chunks": chunks}))
    else:
        print(json.dumps(restore.view(), sort_keys=True))


if __name__ == "__main__":
    main()
