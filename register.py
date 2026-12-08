"""Optimistic account register with segmented WAL-backed history."""
from contextlib import closing
import sqlite3


class Register:
    def __init__(self, path, segment_size=2, rotate=lambda account, segment: None,
                 reply=lambda account, request: None):
        if segment_size < 1:
            raise ValueError("segment_size must be positive")
        self.path = path
        self.segment_size = segment_size
        self.rotate = rotate
        self.reply = reply
        with closing(self.connect()) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript("""
                CREATE TABLE IF NOT EXISTS accounts(account TEXT PRIMARY KEY, revision INTEGER,
                                                     balance INTEGER, segment INTEGER, used INTEGER);
                CREATE TABLE IF NOT EXISTS segments(account TEXT, segment INTEGER, revision INTEGER,
                                                     request TEXT, balance INTEGER,
                                                     PRIMARY KEY(account, revision));
            """)

    def connect(self):
        return sqlite3.connect(self.path, isolation_level=None, timeout=5)

    def add(self, name, balance):
        with closing(self.connect()) as db:
            db.execute("INSERT INTO accounts VALUES (?,0,?,1,0)", (name, balance))

    def _state(self, db, account):
        row = db.execute(
            "SELECT revision,balance,segment,used FROM accounts WHERE account=?", (account,)
        ).fetchone()
        if row is None:
            raise KeyError(account)
        return row

    def current(self, account):
        with closing(self.connect()) as db:
            revision, balance, segment, used = self._state(db, account)
        return {"revision": revision, "balance": balance, "segment": segment}

    def history(self, account):
        with closing(self.connect()) as db:
            return db.execute("""
                SELECT revision,request,balance,segment FROM segments
                WHERE account=? ORDER BY revision
            """, (account,)).fetchall()

    def cas(self, account, request, expected, balance):
        with closing(self.connect()) as db:
            revision, current_balance, segment, used = self._state(db, account)
            if revision != expected:
                return {"accepted": False, "revision": revision, "balance": current_balance, "segment": segment}
            if used >= self.segment_size:
                self.rotate(account, segment + 1)
            db.execute("BEGIN IMMEDIATE")
            revision, current_balance, segment, used = self._state(db, account)
            if used >= self.segment_size:
                segment, used = segment + 1, 0
            revision += 1
            db.execute("UPDATE accounts SET revision=?,balance=?,segment=?,used=? WHERE account=?",
                       (revision, balance, segment, used + 1, account))
            db.execute("INSERT INTO segments VALUES (?,?,?,?,?)", (account, segment, revision, request, balance))
            db.commit()
        self.reply(account, request)
        return {"accepted": True, **self.current(account)}
