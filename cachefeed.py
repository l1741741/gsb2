"""Replay storage changes into the cache served to lookup clients.

A published checkpoint always corresponds to one fully applied upstream
version: changes are replayed into a private working copy and the
immutable snapshot is swapped in atomically, so a query never observes a
half-applied refresh. Views pin the snapshot they were opened on; a
refresh never mutates data an existing reader can still see. At most one
retired snapshot is retained by the cache, and it is reclaimed as soon as
its last reader closes.
"""
from contextlib import closing
import sqlite3
from threading import Lock


class Feed:
    def __init__(self, path):
        self.path = path
        with closing(self.connect()) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("CREATE TABLE IF NOT EXISTS feed(seq INTEGER PRIMARY KEY, key TEXT, value TEXT)")

    def connect(self):
        return sqlite3.connect(self.path, timeout=5)

    def commit(self, changes):
        with closing(self.connect()) as db, db:
            db.executemany("INSERT INTO feed(key,value) VALUES (?,?)", changes)
            return db.execute("SELECT coalesce(max(seq),0) FROM feed").fetchone()[0]

    def latest(self):
        with closing(self.connect()) as db:
            return db.execute("SELECT coalesce(max(seq),0) FROM feed").fetchone()[0]

    def scan(self, checkpoint, cut):
        with closing(self.connect()) as db:
            while checkpoint < cut:
                rows = db.execute(
                    "SELECT seq,key,value FROM feed WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT 32",
                    (checkpoint, cut),
                ).fetchall()
                if not rows:
                    return
                for checkpoint, key, value in rows:
                    yield checkpoint, key, value


class _Snapshot:
    """An immutable version of the cache at one committed checkpoint."""

    def __init__(self, checkpoint, data):
        self.checkpoint = checkpoint
        self.data = data
        self.readers = 0


class View:
    def __init__(self, snapshot, on_close):
        self._snapshot = snapshot
        self._on_close = on_close

    @property
    def checkpoint(self):
        return self._snapshot.checkpoint

    def read(self):
        snapshot = self._snapshot
        if snapshot is None:
            raise RuntimeError("view is closed")
        return {"checkpoint": snapshot.checkpoint,
                "items": dict(snapshot.data)}

    def close(self):
        if self._snapshot is not None:
            on_close, self._on_close = self._on_close, None
            self._snapshot = None
            on_close()


class Cache:
    def __init__(self, feed):
        self.feed = feed
        # Empty version at checkpoint 0; every published version replaces it.
        self._current = _Snapshot(0, {})
        # At most one retired snapshot retained while old readers hold it.
        self._retired = None
        # Guards snapshot publication and pin/close bookkeeping. Held only
        # briefly, so queries never wait on a refresh in progress.
        self._state_lock = Lock()
        # Serializes refreshes; never held while waiting on upstream I/O
        # together with _state_lock, so commits and queries stay unblocked.
        self._refresh_lock = Lock()

    def pin(self):
        with self._state_lock:
            snapshot = self._current
            snapshot.readers += 1

            def on_close():
                self._release(snapshot)

            return View(snapshot, on_close)

    def stats(self):
        with self._state_lock:
            return {"checkpoint": self._current.checkpoint,
                    "retired_views": 1 if self._retired is not None else 0}

    def _release(self, snapshot):
        with self._state_lock:
            snapshot.readers -= 1
            # A retained snapshot is reclaimed as soon as its last reader
            # closes; from that point it no longer counts toward stats.
            if self._retired is snapshot and snapshot.readers == 0:
                self._retired = None

    def refresh(self, after_chunk=lambda position: None):
        with self._refresh_lock:
            cut = self.feed.latest()
            start = self._current.checkpoint
            if cut <= start:
                # Nothing committed since the published version; leave the
                # boundary (and any retired view) untouched.
                return start
            # Replay into a private working copy. Other queries keep reading
            # the previous complete snapshot until the new one is published.
            working = dict(self._current.data)
            for index, (_, key, value) in enumerate(self.feed.scan(start, cut)):
                if value is None:
                    working.pop(key, None)
                else:
                    working[key] = value
                if index % 3 == 2:
                    after_chunk(index + 1)
            snapshot = _Snapshot(cut, working)
            with self._state_lock:
                previous = self._current
                self._current = snapshot
                # Keep at most one retired snapshot: the immediately
                # preceding version. A displaced retired snapshot stays alive
                # only through its open Views and stops counting immediately.
                self._retired = previous
            return cut
