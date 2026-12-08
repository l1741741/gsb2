"""Segmented transaction journal for the account import tool."""

from pathlib import Path
import json
import os
import struct

LENGTH = struct.Struct(">I")


def _pack(record):
    data = json.dumps(record, separators=(",", ":")).encode()
    return LENGTH.pack(len(data)) + data


def _read(path):
    with path.open("rb") as stream:
        while header := stream.read(LENGTH.size):
            if len(header) < LENGTH.size:
                break
            length = LENGTH.unpack(header)[0]
            if length > 16 * 1024 * 1024:
                raise ValueError("invalid frame length")
            data = stream.read(length)
            if len(data) < length:
                break
            yield json.loads(data), stream.tell()


class Store:
    def __init__(self, directory, volume_bytes=256 * 1024):
        self.root = Path(directory)
        self.root.mkdir(parents=True, exist_ok=True)
        self.volume_bytes = volume_bytes
        self.volumes = sorted(self.root.glob("*.wal"))
        self.state = self._recover()

    def _recover(self):
        state = {}
        volumes = [list(_read(path)) for path in self.volumes]
        for records in volumes:
            pending = {}
            transaction = None
            for record, _ in records:
                kind, txid, *args = record
                if kind == "open":
                    transaction = txid
                    pending = {}
                elif kind == "entry":
                    key, value = args
                    pending[key] = value
                elif kind == "close" and transaction == txid:
                    state.update(pending)
                    pending = {}
                    transaction = None
        return state

    def _append(self, record, split=False):
        frame = _pack(record)
        target = self.volumes[-1] if self.volumes else None
        if target is None or target.stat().st_size + len(frame) > self.volume_bytes:
            generation = len(self.volumes) + 1
            target = self.root / f"{generation:08d}.wal"
            target.touch(exist_ok=False)
            self.volumes.append(target)
        with target.open("ab") as handle:
            handle.write(frame[:-2] if split else frame)
            handle.flush()
            os.fsync(handle.fileno())

    def import_rows(self, txid, rows, *, interrupt=None):
        self._append(["open", txid])
        for position, (key, value) in enumerate(rows):
            at_crash = interrupt == f"row-{position}"
            self._append(["entry", txid, key, value], split=at_crash)
            if at_crash:
                os._exit(97)
        self._append(["close", txid], split=interrupt == "close")
        if interrupt == "close":
            os._exit(97)
        self.state.update(rows)
