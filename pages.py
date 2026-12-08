"""Generation-pinned report cursors with lease renewal and compaction."""
from contextlib import closing
import sqlite3
from time import monotonic
from uuid import uuid4


class Reports:
    def __init__(self, path, clock=monotonic):
        self.path = path
        self.clock = clock
        with closing(self.connect()) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript("""
                CREATE TABLE IF NOT EXISTS generations(id INTEGER PRIMARY KEY);
                CREATE TABLE IF NOT EXISTS entries(generation INTEGER, key INTEGER, value TEXT,
                                                   PRIMARY KEY(generation,key));
                CREATE TABLE IF NOT EXISTS leases(token TEXT PRIMARY KEY, generation INTEGER, expiry REAL);
            """)

    def connect(self):
        return sqlite3.connect(self.path, timeout=5, isolation_level=None)

    def _latest(self, db):
        generation = db.execute("SELECT max(id) FROM generations").fetchone()[0]
        if generation is None:
            raise KeyError("no report")
        return generation

    def publish(self, rows):
        with closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            generation = db.execute("INSERT INTO generations DEFAULT VALUES RETURNING id").fetchone()[0]
            db.executemany("INSERT INTO entries VALUES (?,?,?)",
                           ((generation, key, value) for key, value in rows))
            db.commit()
        return generation

    def open(self, ttl):
        if ttl <= 0:
            raise ValueError("TTL must be positive")
        token = uuid4().hex
        with closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            generation = self._latest(db)
            db.execute("INSERT INTO leases VALUES (?,?,?)", (token, generation, self.clock() + ttl))
            db.commit()
        return token

    def _lease(self, db, token):
        answer = db.execute(
            "SELECT generation FROM leases WHERE token=? AND expiry>?", (token, self.clock())
        ).fetchone()
        if answer is None:
            raise KeyError("unknown or expired reader")
        return answer[0]

    def renew(self, token, ttl):
        if ttl <= 0:
            raise ValueError("TTL must be positive")
        with closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            self._lease(db, token)
            generation = self._latest(db)
            db.execute("UPDATE leases SET generation=?,expiry=? WHERE token=?",
                       (generation, self.clock() + ttl, token))
            db.commit()
        return generation

    def cancel(self, token):
        with closing(self.connect()) as db:
            result = db.execute("SELECT generation FROM leases WHERE token=?", (token,)).fetchone()
            if result is None:
                return False
            db.execute("DELETE FROM leases WHERE generation=?", (result[0],))
            return True

    def page(self, token, after, limit):
        if limit <= 0:
            raise ValueError("page limit must be positive")
        with closing(self.connect()) as db:
            generation = self._lease(db, token)
            rows = db.execute(
                """SELECT key,value FROM entries WHERE generation=? AND (? IS NULL OR key>?)
                   ORDER BY key LIMIT ?""",
                (generation, after, after, limit),
            ).fetchall()
        return {"generation": generation, "rows": rows}

    def collect(self):
        with closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("DELETE FROM leases WHERE expiry<=?", (self.clock(),))
            latest = self._latest(db)
            db.execute("DELETE FROM generations WHERE id<>? AND id NOT IN (SELECT generation FROM leases)",
                       (latest,))
            db.execute("DELETE FROM entries WHERE generation NOT IN (SELECT id FROM generations)")
            db.commit()

    def retained(self):
        with closing(self.connect()) as db:
            return [row[0] for row in db.execute("SELECT id FROM generations ORDER BY id")]
