"""Balance-index generations backing the online closing report."""
from contextlib import closing
import sqlite3


class ClosingBook:
    def __init__(self, path):
        self.path = path

    def connect(self):
        return sqlite3.connect(self.path, isolation_level=None, timeout=5)

    def reset(self, accounts):
        with closing(self.connect()) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript("""
                CREATE TABLE accounts(id INTEGER PRIMARY KEY, balance INTEGER NOT NULL);
                CREATE TABLE status(active INTEGER NOT NULL);
                INSERT INTO status VALUES(1);
                CREATE TABLE balance_index(generation INTEGER, balance INTEGER, id INTEGER,
                                           PRIMARY KEY(generation, balance, id));
                CREATE TABLE changes(seq INTEGER PRIMARY KEY, id INTEGER, balance INTEGER);
            """)
            db.executemany("INSERT INTO accounts VALUES (?,?)", accounts.items())
            db.executemany("INSERT INTO balance_index VALUES (1,?,?)",
                           ((balance, account) for account, balance in accounts.items()))

    def change(self, account, balance):
        with closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            generation = db.execute("SELECT active FROM status").fetchone()[0]
            db.execute("DELETE FROM balance_index WHERE generation = ? AND id = ?", (generation, account))
            if balance is None:
                db.execute("DELETE FROM accounts WHERE id = ?", (account,))
            else:
                db.execute("INSERT OR REPLACE INTO accounts VALUES (?,?)", (account, balance))
                db.execute("INSERT INTO balance_index VALUES (?,?,?)", (generation, balance, account))
            db.execute("INSERT INTO changes(id, balance) VALUES (?,?)", (account, balance))
            db.commit()

    def report(self, after_accounts=lambda: None):
        with closing(self.connect()) as db:
            accounts = [item[0] for item in db.execute("SELECT id FROM accounts ORDER BY id")]
            after_accounts()
            generation = db.execute("SELECT active FROM status").fetchone()[0]
            values = db.execute(
                "SELECT balance,id FROM balance_index WHERE generation = ? ORDER BY balance,id",
                (generation,),
            ).fetchall()
            return {"generation": generation, "accounts": accounts, "sum": sum(row[0] for row in values),
                    "balances": values}

    def rebuild(self, before_publish=lambda: None):
        with closing(self.connect()) as db:
            current = db.execute("SELECT active FROM status").fetchone()[0]
            source = db.execute("SELECT balance,id FROM accounts ORDER BY balance,id").fetchall()
            generation = current + 1
            before_publish()
            db.execute("BEGIN IMMEDIATE")
            db.executemany("INSERT INTO balance_index VALUES (?,?,?)",
                           ((generation, balance, account) for balance, account in source))
            db.execute("UPDATE status SET active = ?", (generation,))
            db.execute("DELETE FROM balance_index WHERE generation <> ?", (generation,))
            db.commit()
            return generation
