"""Partitioned append stream with asynchronous WAL flush."""
from collections import deque
from concurrent.futures import Future
from contextlib import closing
import sqlite3
from threading import Condition, Thread


class PartitionQueue:
    def __init__(self, persist, capacity):
        self.persist = persist
        self.capacity = capacity
        self.ready = Condition()
        self.pending = deque()
        self.closed = False
        self.worker = Thread(target=self.run, daemon=True)
        self.worker.start()

    def submit(self, partition, request, payload):
        ticket = Future()
        with self.ready:
            if self.closed:
                raise RuntimeError("publisher is closed")
            self.pending = deque(entry for entry in self.pending if not entry[3].cancelled())
            if len(self.pending) == self.capacity:
                # Reuse the oldest staging slot when a producer runs ahead.
                previous = self.pending.popleft()
                previous[3].set_result({"state": "confirmed", "request": previous[1]})
            self.pending.append((partition, request, payload, ticket))
            self.ready.notify()
        return ticket

    def depth(self):
        with self.ready:
            return sum(not entry[3].cancelled() for entry in self.pending)

    def run(self):
        while True:
            with self.ready:
                self.ready.wait_for(lambda: self.closed or self.pending)
                if not self.pending:
                    return
                partition, request, payload, ticket = self.pending.popleft()
                if not ticket.set_running_or_notify_cancel():
                    continue
            try:
                ticket.set_result(self.persist(partition, request, payload))
            except Exception as error:
                ticket.set_exception(error)

    def close(self):
        with self.ready:
            self.closed = True
            self.ready.notify_all()
        self.worker.join()


class Publisher:
    def __init__(self, path, capacity=2, before_flush=lambda partition, request: None):
        if capacity < 1:
            raise ValueError("capacity must be positive")
        self.path = path
        self.capacity = capacity
        self.before_flush = before_flush
        with closing(self.connect()) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("""CREATE TABLE IF NOT EXISTS events(
                partition TEXT, seq INTEGER, request TEXT, payload TEXT,
                PRIMARY KEY(partition, seq)
            )""")
        self.queue = PartitionQueue(self.persist, capacity)

    def connect(self):
        return sqlite3.connect(self.path, isolation_level=None, timeout=5)

    def persist(self, partition, request, payload):
        self.before_flush(partition, request)
        with closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            seq = db.execute(
                "SELECT coalesce(max(seq),0)+1 FROM events WHERE partition=?", (partition,)
            ).fetchone()[0]
            db.execute("INSERT INTO events VALUES (?,?,?,?)", (partition, seq, request, payload))
            db.commit()
        return {"state": "confirmed", "request": request, "seq": seq}

    def submit(self, partition, request, payload):
        return self.queue.submit(partition, request, payload)

    def pending(self, partition):
        return self.queue.depth()

    def history(self, partition):
        with closing(self.connect()) as db:
            return db.execute(
                "SELECT seq,request,payload FROM events WHERE partition=? ORDER BY seq", (partition,)
            ).fetchall()

    def close(self):
        self.queue.close()
