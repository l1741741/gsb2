from __future__ import annotations

import hashlib
import json
from pathlib import Path


def view(records, at):
    points, deletes = {}, []
    for row in records:
        if row["seq"] > at:
            continue
        if row["kind"] == "range_delete":
            deletes.append(row)
        else:
            key = row["key"]
            if key not in points or points[key]["seq"] < row["seq"]:
                points[key] = row
    return {
        key: row for key, row in points.items()
        if not any(item["lo"] <= key < item["hi"] and row["seq"] < item["seq"]
                   for item in deletes)
    }


class Store:
    def __init__(self, directory):
        self.root = Path(directory)
        self.next_run = 1 + max((int(path.stem) for path in self.paths()), default=0)
        self.pending = []
        self.snapshots = {}
        self.sequence = max((row["seq"] for row in self.records()), default=0)

    def paths(self):
        return sorted(self.root.glob("*.sst"))

    def write_run(self, records):
        path = self.root / f"{self.next_run:09d}.sst"
        self.next_run += 1
        path.write_text(json.dumps(records, separators=(",", ":")), encoding="utf-8")
        return path

    def records(self, paths=None):
        return [
            row for path in (self.paths() if paths is None else paths)
            for row in json.loads(path.read_text(encoding="utf-8"))
        ]

    def append(self, **fields):
        self.sequence += 1
        self.pending.append(dict(seq=self.sequence, **fields))

    def flush(self):
        path = self.write_run(self.pending)
        self.pending = []
        return path

    def read(self, snapshot=None):
        at = self.sequence if snapshot is None else self.snapshots[snapshot]
        return {key: row["value"] for key, row in
                view(self.records() + self.pending, at).items()}

    def compact(self, selected):
        records = self.records(selected)
        output = self.write_run(list(view(records, self.sequence).values()))
        for path in selected:
            path.unlink()
        return output


def fingerprint(path):
    if not path.is_file():
        return None
    status = path.stat()
    return status.st_ino, status.st_mtime_ns, hashlib.sha256(path.read_bytes()).hexdigest()
