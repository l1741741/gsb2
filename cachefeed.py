"""Replay storage changes into the cache served to lookup clients."""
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


class View:
    def __init__(self, checkpoint, data, on_close):
        self.checkpoint = checkpoint
        self._data = data
        self._on_close = on_close

    def read(self):
        if self._data is None:
            raise RuntimeError("view is closed")
        return {"checkpoint": self.checkpoint, "items": dict(self._data)}

    def close(self):
        if self._data is not None:
            self._data = None
            self._on_close()


class Cache:
    def __init__(self, feed):
        self.feed = feed
        self._active = {}
        self._checkpoint = 0
        self._refresh_lock = Lock()

    def pin(self):
        return View(self._checkpoint, self._active, lambda: None)

    def stats(self):
        return {"checkpoint": self._checkpoint, "retired_views": 0}

    def refresh(self, after_chunk=lambda position: None):
        with self._refresh_lock:
            cut = self.feed.latest()
            start = self._checkpoint
            self._checkpoint = cut
            for index, (_, key, value) in enumerate(self.feed.scan(start, cut)):
                if value is None:
                    self._active.pop(key, None)
                else:
                    self._active[key] = value
                if index % 3 == 2:
                    after_chunk(index + 1)
            return cut
