"""Segmented transaction journal for the account import tool."""

from pathlib import Path
import json
import os
import struct

LENGTH = struct.Struct(">I")
MAX_FRAME = 16 * 1024 * 1024


def _pack(record):
    data = json.dumps(record, separators=(",", ":")).encode()
    return LENGTH.pack(len(data)) + data


def _frames(path):
    """Stream (record, end_offset) for each complete frame in a volume.

    Stops at the first incomplete frame.  Such a trailing fragment is the
    residue of a process killed mid-write; the caller truncates it away
    before the journal is appended to again.
    """
    with path.open("rb") as stream:
        while True:
            header = stream.read(LENGTH.size)
            if len(header) < LENGTH.size:
                return
            length = LENGTH.unpack(header)[0]
            if length > MAX_FRAME:
                return
            data = stream.read(length)
            if len(data) < length:
                return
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
        transaction = None
        pending = {}
        for path in self.volumes:
            for record, _ in _frames(path):
                kind, txid, *args = record
                if kind == "open":
                    transaction = txid
                    pending = {}
                elif kind == "entry":
                    key, value = args
                    if transaction == txid:
                        pending[key] = value
                elif kind == "close" and transaction == txid:
                    # A close commits the transaction whose entries may
                    # span any number of volumes.
                    state.update(pending)
                    pending = {}
                    transaction = None
            # A torn frame can only be the journal's last fragment; discard
            # it so the next append starts on a frame boundary.
            self._truncate_tail(path)
        return state

    @staticmethod
    def _truncate_tail(path):
        """Drop an incomplete final frame; return bytes removed."""
        size = path.stat().st_size
        with path.open("r+b") as handle:
            handle.seek(0)
            offset = 0
            while True:
                header = handle.read(LENGTH.size)
                if len(header) < LENGTH.size:
                    break
                length = LENGTH.unpack(header)[0]
                if length > MAX_FRAME:
                    break
                handle.seek(length, os.SEEK_CUR)
                end = handle.tell()
                if end > size:
                    break
                offset = end
            if offset != size:
                handle.truncate(offset)
                handle.flush()
                os.fsync(handle.fileno())
                return size - offset
        return 0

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
