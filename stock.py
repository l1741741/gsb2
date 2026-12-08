"""Conditional warehouse reservations, confirmed after intake and WAL commit."""
from contextlib import closing
from pathlib import Path
import sqlite3


class Inventory:
    def __init__(self, path, intake=None):
        self.path = Path(path)
        self.intake = intake or (lambda item, request: None)

    def connect(self):
        return sqlite3.connect(self.path, timeout=5, isolation_level=None)

    def reset(self, stock):
        with closing(self.connect()) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript("""
                CREATE TABLE stock(item TEXT PRIMARY KEY, remaining INTEGER NOT NULL);
                CREATE TABLE receipts(item TEXT, request TEXT, accepted INTEGER, units INTEGER,
                                      remaining INTEGER, UNIQUE(item, request));
            """)
            db.executemany("INSERT INTO stock VALUES (?, ?)", stock.items())

    def balance(self, item):
        with closing(self.connect()) as db:
            result = db.execute("SELECT remaining FROM stock WHERE item = ?", (item,)).fetchone()
        if result is None:
            raise KeyError(item)
        return result[0]

    def history(self, item):
        with closing(self.connect()) as db:
            return [(key, bool(accepted), units) for key, accepted, units in db.execute(
                "SELECT request, accepted, units FROM receipts WHERE item = ? ORDER BY rowid",
                (item,),
            )]

    def _old_receipt(self, db, item, request, requested_units):
        old = db.execute(
            "SELECT accepted, units, remaining FROM receipts WHERE item = ? AND request = ?",
            (item, request),
        ).fetchone()
        if old is None:
            return None
        accepted, units, remaining = old
        if units != requested_units:
            raise ValueError("Retry changed the requested quantity")
        return {"accepted": bool(accepted), "remaining": remaining}

    def reserve(self, item, request, units):
        if units <= 0 or not request:
            raise ValueError("An identified positive reservation is required")
        with closing(self.connect()) as db:
            previous = self._old_receipt(db, item, request, units)
            if previous is not None:
                return previous
            remaining = self.balance(item)
            accepted = units <= remaining
            reported_remaining = remaining - units if accepted else remaining
            self.intake(item, request)
            db.execute("BEGIN IMMEDIATE")
            try:
                if accepted:
                    db.execute("UPDATE stock SET remaining = remaining - ? WHERE item = ?", (units, item))
                db.execute(
                    "INSERT INTO receipts VALUES (?, ?, ?, ?, ?)",
                    (item, request, int(accepted), units, reported_remaining),
                )
                db.commit()
            except sqlite3.IntegrityError:
                db.rollback()
                previous = self._old_receipt(db, item, request, units)
                if previous is None:
                    raise
                return previous
            return {"accepted": accepted, "remaining": reported_remaining}
