"""Durable lease reservations and asynchronous releases by queue."""
from contextlib import closing
import sqlite3
from time import time


class Quota:
    def __init__(self, path, clock=time, horizon=30):
        self.path = path
        self.clock = clock
        self.horizon = horizon
        with closing(self.connect()) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript("""
                CREATE TABLE IF NOT EXISTS queues(name TEXT PRIMARY KEY, capacity INTEGER, head INTEGER);
                CREATE TABLE IF NOT EXISTS leases(id INTEGER PRIMARY KEY AUTOINCREMENT,
                    queue TEXT, owner TEXT, units INTEGER, deadline REAL, retired REAL);
                CREATE TABLE IF NOT EXISTS releases(id INTEGER PRIMARY KEY AUTOINCREMENT,
                    queue TEXT, lease INTEGER UNIQUE, done REAL, outcome TEXT);
            """)

    def connect(self):
        return sqlite3.connect(self.path, timeout=5, isolation_level=None)

    def configure(self, name, limit):
        if limit < 1:
            raise ValueError("queue quota must be positive")
        with closing(self.connect()) as db:
            db.execute("INSERT INTO queues(name,capacity) VALUES(?,?)", (name, limit))

    def reserve(self, queue, owner, units, ttl):
        if units < 1 or ttl <= 0:
            raise ValueError("reservation units and TTL must be positive")
        with closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT capacity,head FROM queues WHERE name=?", (queue,)).fetchone()
            if row is None:
                raise KeyError(queue)
            capacity, prior = row
            now = self.clock()
            if units > capacity:
                return None
            if prior is not None:
                deadline = db.execute("SELECT deadline FROM leases WHERE id=?", (prior,)).fetchone()[0]
                if deadline > now:
                    return None
                db.execute("UPDATE leases SET retired=? WHERE id=?", (now, prior))
            lease_id = db.execute(
                "INSERT INTO leases(queue,owner,units,deadline) VALUES (?,?,?,?) RETURNING id",
                (queue, owner, units, now + ttl),
            ).fetchone()[0]
            db.execute("UPDATE queues SET head=? WHERE name=?", (lease_id, queue))
            db.commit()
            return lease_id

    def current(self, queue):
        with closing(self.connect()) as db:
            row = db.execute("""
                SELECT l.id,l.owner,l.units FROM queues q
                JOIN leases l ON l.id=q.head WHERE q.name=? AND l.deadline>?
            """, (queue, self.clock())).fetchone()
        return row

    def request_release(self, queue, lease):
        with closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute("SELECT id,queue FROM releases WHERE lease=?", (lease,)).fetchone()
            if existing is not None:
                if existing[1] != queue:
                    raise KeyError((queue, lease))
                return existing[0]
            if db.execute("SELECT 1 FROM leases WHERE id=? AND queue=?", (lease, queue)).fetchone() is None:
                raise KeyError((queue, lease))
            job = db.execute("INSERT INTO releases(queue,lease) VALUES (?,?) RETURNING id", (queue, lease)).fetchone()[0]
            db.commit()
            return job

    def complete(self, job, before_commit=lambda: None):
        with closing(self.connect()) as db:
            row = db.execute("SELECT queue,lease,outcome FROM releases WHERE id=?", (job,)).fetchone()
            if row is None:
                return "missing"
            if row[2] is not None:
                return row[2]
            before_commit()
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT queue,lease,outcome FROM releases WHERE id=?", (job,)).fetchone()
            if row is None:
                return "missing"
            queue, lease, outcome = row
            if outcome is not None:
                return outcome
            now = self.clock()
            head = db.execute("SELECT head FROM queues WHERE name=?", (queue,)).fetchone()[0]
            if head is not None:
                db.execute("UPDATE leases SET retired=? WHERE id=?", (now, head))
                db.execute("UPDATE queues SET head=NULL WHERE name=?", (queue,))
            outcome = "released" if head is not None else "stale"
            db.execute("UPDATE releases SET done=?,outcome=? WHERE id=?", (now, outcome, job))
            db.commit()
            return outcome

    def collect(self):
        with closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            now = self.clock()
            db.execute("UPDATE leases SET retired=? WHERE retired IS NULL AND deadline<=?", (now, now))
            db.execute("UPDATE queues SET head=NULL WHERE head IN (SELECT id FROM leases WHERE retired IS NOT NULL)")
            cutoff = now - self.horizon
            db.execute("DELETE FROM releases WHERE done<=?", (cutoff,))
            db.execute("DELETE FROM leases WHERE retired<=? AND id NOT IN (SELECT lease FROM releases)", (cutoff,))
            db.commit()

    def stats(self):
        with closing(self.connect()) as db:
            retired = db.execute("SELECT count(*) FROM leases WHERE retired IS NOT NULL").fetchone()[0]
            completions = db.execute("SELECT count(*) FROM releases WHERE done IS NOT NULL").fetchone()[0]
        return {"retired_leases": retired, "finished_releases": completions}
