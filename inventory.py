"""Inventory storage and the report stream used by the reconciliation client."""
import sqlite3


class Inventory:
    def __init__(self, path):
        self.path = path

    def connect(self, timeout=5):
        return sqlite3.connect(self.path, timeout=timeout, isolation_level=None)

    def reset(self, rows):
        db = self.connect()
        try:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript("""
                DROP TABLE IF EXISTS inventory;
                DROP TABLE IF EXISTS revision;
                CREATE TABLE inventory(sku INTEGER PRIMARY KEY, units INTEGER NOT NULL);
                CREATE TABLE revision(value INTEGER NOT NULL);
                INSERT INTO revision VALUES (0);
            """)
            db.execute("BEGIN IMMEDIATE")
            db.executemany("INSERT INTO inventory(sku, units) VALUES (?, ?)", rows)
            db.commit()
        finally:
            db.close()

    def transfer(self, source, destination, amount, timeout=5):
        if source == destination or amount <= 0:
            raise ValueError("Choose distinct locations and a positive transfer amount")
        db = self.connect(timeout)
        try:
            db.execute("BEGIN IMMEDIATE")
            debited = db.execute(
                "UPDATE inventory SET units = units - ? WHERE sku = ? AND units >= ?",
                (amount, source, amount),
            )
            credited = db.execute(
                "UPDATE inventory SET units = units + ? WHERE sku = ?",
                (amount, destination),
            )
            if debited.rowcount != 1 or credited.rowcount != 1:
                raise ValueError("Missing inventory location or insufficient stock")
            revision = db.execute("UPDATE revision SET value = value + 1 RETURNING value").fetchone()[0]
            db.commit()
            return revision
        finally:
            db.close()

    def _summary(self, db):
        revision, rows, units = db.execute("""
            SELECT (SELECT value FROM revision), count(*), coalesce(sum(units), 0) FROM inventory
        """).fetchone()
        return {"revision": revision, "rows": rows, "units": units}

    def _pages(self, db, page_size):
        last_key = None
        while True:
            if last_key is None:
                page = db.execute(
                    "SELECT sku, units FROM inventory ORDER BY sku LIMIT ?", (page_size,)
                ).fetchall()
            else:
                page = db.execute(
                    "SELECT sku, units FROM inventory WHERE sku > ? ORDER BY sku LIMIT ?",
                    (last_key, page_size),
                ).fetchall()
            if not page:
                return
            yield page
            last_key = page[-1][0]

    def report(self, page_size=64):
        if page_size < 1:
            raise ValueError("Page size must be positive")
        db = self.connect()
        try:
            yield self._summary(db)
            yield from self._pages(db, page_size)
        finally:
            db.close()
