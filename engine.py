"""A small file-backed key-value engine. Single writer, multiple snapshot readers."""
import json
import os
import struct
import threading
import zlib
from collections import defaultdict
from pathlib import Path

HEADER = struct.Struct(">II")
MAX_FRAME = 1024 * 1024


class CorruptStore(ValueError):
    pass


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def frame(record):
    payload = encode(record)
    if len(payload) > MAX_FRAME:
        raise ValueError("record exceeds journal size limit")
    return HEADER.pack(len(payload), zlib.crc32(payload)) + payload


def sync_dir(root):
    fd = os.open(root, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_file(path, content):
    stage = path.with_name(path.name + ".pending")
    with stage.open("wb") as stream:
        stream.write(content)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(stage, path)
    sync_dir(path.parent)


def staged_path(path):
    return path.with_name(path.name + ".pending")


def discard_staged(paths):
    """Drop unwritten next-version staging files; they never publish anything."""
    removed = False
    for path in paths:
        pending = staged_path(path)
        if pending.exists():
            pending.unlink()
            removed = True
    if removed:
        sync_dir(paths[0].parent)


def records(path, *, active=False):
    mode = "r+b" if active else "rb"
    with path.open(mode) as stream:
        last_good = 0
        while header := stream.read(HEADER.size):
            if len(header) < HEADER.size:
                break
            length, checksum = HEADER.unpack(header)
            if not 0 < length <= MAX_FRAME:
                raise CorruptStore("journal frame size")
            payload = stream.read(length)
            if len(payload) != length:
                break
            if zlib.crc32(payload) != checksum:
                raise CorruptStore("journal checksum")
            yield json.loads(payload)
            last_good = stream.tell()
        if stream.tell() != last_good:
            if not active:
                raise CorruptStore("incomplete sealed journal")
            stream.truncate(last_good)


class Journal:
    def __init__(self, root):
        self.root = root
        self.active = root / "active.wal"

    def replay(self):
        sealed = sorted(self.root.glob("log-*.wal"), key=lambda p: int(p.stem.split("-")[1]))
        for path in sealed:
            yield from records(path)
        if self.active.exists():
            yield from records(self.active, active=True)

    def append(self, record):
        with self.active.open("ab") as stream:
            stream.write(frame(record))
            stream.flush()
            os.fsync(stream.fileno())

    def seal(self):
        if not self.active.exists():
            return
        generations = [int(p.stem.split("-")[1]) for p in self.root.glob("log-*.wal")]
        path = self.root / f"log-{max(generations, default=0) + 1}.wal"
        os.replace(self.active, path)
        sync_dir(self.root)

    def discard_sealed(self):
        for path in self.root.glob("log-*.wal"):
            path.unlink()
        sync_dir(self.root)


class Runs:
    """An immutable-run inventory. Only the manifest publishes live files."""

    def __init__(self, root):
        self.root = root
        self.path = root / "catalog.json"
        self.manifest = self.load_manifest()
        self.read_count = 0

    def load_manifest(self):
        # Only catalog.json is published state. A *.pending file is the next
        # version still being written; it must never be read or trusted, so
        # drop it and recover from whatever was last atomically replaced.
        staged = [self.path] + sorted(self.root.glob("run-*.sst.pending"))
        discard_staged(staged)
        if self.path.exists():
            return json.loads(self.path.read_bytes())
        return {"seq": 0, "next": 1, "runs": [], "txids": []}

    def save(self, manifest):
        atomic_file(self.path, encode(manifest))
        self.manifest = manifest

    def build(self, rows):
        rows = sorted(rows, key=lambda row: (row[0], row[1]))
        if not rows:
            return None
        number = self.manifest["next"]
        while (self.root / f"run-{number}.sst").exists():
            number += 1
        path = self.root / f"run-{number}.sst"
        atomic_file(path, b"".join(encode(row) + b"\n" for row in rows))
        return {"file": path.name, "lo": rows[0][0], "hi": rows[-1][0], "number": number}

    def read(self, run):
        self.read_count += 1
        with (self.root / run["file"]).open("rb") as stream:
            for line in stream:
                yield json.loads(line)

    def rows(self, runs, lo=None, hi=None):
        for run in runs:
            if lo is not None and run["hi"] < lo:
                continue
            if hi is not None and run["lo"] >= hi:
                continue
            yield from self.read(run)

    def publish(self, rows, seq, txids, *, keep=None, hook=lambda phase: None):
        saved = self.build(rows)
        hook("file-written")
        base = self.manifest
        live = base["runs"] if keep is None else keep
        next_id = saved["number"] + 1 if saved else base["next"]
        self.save({"seq": seq, "next": next_id, "runs": live + ([saved] if saved else []),
                   "txids": sorted(txids)})
        hook("catalog-written")
        live_names = {entry["file"] for entry in self.manifest["runs"]}
        for path in self.root.glob("run-*.sst"):
            if path.name not in live_names:
                path.unlink()
        sync_dir(self.root)


class Store:
    """Transactions are journal records. In-memory versions flush into immutable runs."""

    def __init__(self, root):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.journal = Journal(self.root)
        self.disk = Runs(self.root)
        self.seq = self.disk.manifest["seq"]
        self.durable_floor = self.seq
        self.txids = set(self.disk.manifest["txids"])
        self.mem = defaultdict(list)
        self.readers = {}
        self.next_reader = 1
        for entry in self.journal.replay():
            self.recover(entry)

    def recover(self, entry):
        sequence, txid, operations = entry
        if sequence <= self.durable_floor or txid in self.txids:
            return
        self.apply(sequence, txid, operations)

    def apply(self, sequence, txid, operations):
        for kind, key, value in operations:
            if kind == "delete":
                value = None
            elif kind == "add":
                value = (self.get(key) or 0) + value
            self.mem[key].append((sequence, value))
        self.seq = max(sequence, self.seq)
        self.txids.add(txid)

    def commit(self, txid, operations):
        if not operations:
            return self.seq
        if any(kind not in ("set", "delete", "add") or not isinstance(key, str)
               for kind, key, _ in operations):
            raise ValueError("invalid batch")
        with self.lock:
            if txid in self.txids:
                return self.seq
            sequence = self.seq + 1
            self.journal.append([sequence, txid, operations])
            self.apply(sequence, txid, operations)
            return sequence

    def pin(self):
        with self.lock:
            handle = self.next_reader
            self.next_reader += 1
            self.readers[handle] = self.seq
            return handle

    def release(self, handle):
        with self.lock:
            del self.readers[handle]

    def visible(self, key, lo, hi, at):
        latest = {}
        for item_key, sequence, value in self.disk.rows(self.disk.manifest["runs"], lo, hi):
            if (key is not None and item_key != key) or sequence > at:
                continue
            if item_key not in latest or sequence >= latest[item_key][0]:
                latest[item_key] = (sequence, value)
        source = {key: self.mem.get(key, ())} if key is not None else self.mem
        for item_key, versions in source.items():
            for sequence, value in versions:
                if sequence <= at and (item_key not in latest or sequence >= latest[item_key][0]):
                    latest[item_key] = (sequence, value)
        return latest

    def get(self, key, snapshot=None):
        with self.lock:
            at = self.seq if snapshot is None else self.readers[snapshot]
            latest = self.visible(key, key, key + "\x00", at)
            return latest.get(key, (None, None))[1]

    def scan(self, lo, hi, *, snapshot=None, after=None, limit=None, reverse=False):
        with self.lock:
            at = self.seq if snapshot is None else self.readers[snapshot]
            latest = self.visible(None, lo, hi, at)
            ordered = sorted(latest, reverse=reverse)
            rows = [(key, latest[key][1]) for key in ordered
                    if lo <= key < hi and latest[key][1] is not None
                    and (after is None or (key < after if reverse else key > after))]
            return rows if limit is None else rows[:limit]

    def flush(self, hook=lambda phase: None):
        with self.lock:
            self.journal.seal()
            hook("journal-sealed")
            rows = [(key, seq, val) for key, versions in self.mem.items() for seq, val in versions]
            self.disk.publish(rows, self.seq, self.txids, hook=hook)
            self.mem.clear()
            self.journal.discard_sealed()

    def compact(self, *, max_runs=None, hook=lambda phase: None):
        with self.lock:
            live = self.disk.manifest["runs"]
            chosen = live if max_runs is None else live[:max_runs]
            if len(chosen) < 2:
                return
            kept = live[len(chosen):]
            versions = defaultdict(dict)
            for key, seq, value in self.disk.rows(chosen):
                versions[key][seq] = value
            horizons = set(self.readers.values()) | {self.seq}
            compacted = []
            for key, items in versions.items():
                needed = {max((seq for seq in items if seq <= at), default=None) for at in horizons}
                for seq in sorted(needed - {None}):
                    value = items[seq]
                    if value is None and not kept and len(needed) == 1:
                        continue
                    compacted.append((key, seq, value))
            self.disk.publish(compacted, self.disk.manifest["seq"], self.disk.manifest["txids"],
                              keep=kept, hook=hook)
