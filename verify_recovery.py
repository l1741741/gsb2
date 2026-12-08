"""Verification for journal-replay txid idempotency (task 49573)."""
import subprocess
import sys
import tempfile
import tracemalloc
from pathlib import Path

from engine import Store, frame


def wal(root, idx, seq, txid, key, amount):
    (root / f"log-{idx}.wal").write_bytes(
        frame([seq, txid, [["add", key, amount]]])
    )


def test_duplicate_txid_applies_once():
    with tempfile.TemporaryDirectory() as d:
        root = Path(d)
        wal(root, 1, 1, "tx-a", "total", 3)
        wal(root, 2, 2, "tx-b", "total", 5)
        wal(root, 3, 3, "tx-a", "total", 3)  # retried tx-a, new volume/seq
        db = Store(root)
        assert db.get("total") == 8, db.get("total")
        # a later, distinct transaction still applies normally
        wal(root, 4, 4, "tx-c", "total", 7)
        db = Store(root)
        assert db.get("total") == 15, db.get("total")


def test_reopen_is_stable():
    with tempfile.TemporaryDirectory() as d:
        root = Path(d)
        for i, (seq, tx, n) in enumerate([(1, "a", 3), (2, "b", 5), (2, "a", 3)], 1):
            wal(root, i, seq, tx, "total", n)
        size_before = sum(p.stat().st_size for p in root.glob("*.wal"))
        first = Store(root)
        assert first.get("total") == 8
        second = Store(root)
        assert second.get("total") == 8
        size_after = sum(p.stat().st_size for p in root.glob("*.wal"))
        assert size_before == size_after, (size_before, size_after)
        assert sorted(p.name for p in root.glob("*.wal")) == [
            "log-1.wal", "log-2.wal", "log-3.wal"]


def test_duplicate_in_active_journal():
    with tempfile.TemporaryDirectory() as d:
        root = Path(d)
        wal(root, 1, 1, "a", "total", 3)
        with (root / "active.wal").open("ab") as f:
            f.write(frame([2, "b", [["add", "total", 5]]]))
            f.write(frame([3, "a", [["add", "total", 3]]]))  # dup of sealed tx
        db = Store(root)
        assert db.get("total") == 8, db.get("total")


def test_duplicate_after_flush():
    with tempfile.TemporaryDirectory() as d:
        root = Path(d)
        db = Store(root)
        db.commit("a", [("add", "total", 3)])
        db.commit("b", [("add", "total", 5)])
        db.flush()
        assert db.get("total") == 8
        # power loss: a stale retry of tx-a lands in the new active journal
        db.journal.append([3, "a", [["add", "total", 3]]])
        reopened = Store(root)
        assert reopened.get("total") == 8, reopened.get("total")
        # distinct new transactions keep working after recovery
        reopened.commit("c", [("add", "total", 7)])
        assert reopened.get("total") == 15
        reopened.flush()
        assert Store(root).get("total") == 15


def test_online_commit_remains_idempotent():
    with tempfile.TemporaryDirectory() as d:
        db = Store(Path(d))
        assert db.commit("a", [("add", "total", 3)]) == 1
        assert db.commit("a", [("add", "total", 3)]) == 1  # same txid, no-op
        assert db.get("total") == 3


def test_crash_during_flush_recovers():
    with tempfile.TemporaryDirectory() as d:
        root = Path(d)
        db = Store(root)
        for tx, n in [("a", 3), ("b", 5), ("c", 7)]:
            db.commit(tx, [("add", "total", n)])
        command = (
            "import sys; from engine import Store; "
            "Store(sys.argv[1]).flush(lambda p: __import__('os')._exit(97) "
            "if p == 'file-written' else None)"
        )
        repo = Path(__file__).resolve().parent
        proc = subprocess.run(
            [sys.executable, "-B", "-c", command, str(root)],
            capture_output=True, cwd=repo)
        assert proc.returncode == 97, proc.stderr
        recovered = Store(root)
        assert recovered.get("total") == 15, recovered.get("total")
        recovered.flush()
        assert Store(root).get("total") == 15


def test_memory_peak_under_limit():
    # mirrors the two failure/extension profiles from probe.py
    for extra in ([(2, "alpha", 3)], [(2, "alpha", 3), (2, "beta", 5)]):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            plan = [(1, "alpha", 3), (2, "beta", 5), (3, "delta", 7)]
            for seq, tx, n in extra:
                plan.insert(2, (seq, tx, n))
            for idx, (seq, tx, n) in enumerate(plan, 1):
                wal(root, idx, seq, tx, "total", n)
            tracemalloc.start()
            db = Store(root)
            assert db.get("total") == 15
            _, peak = tracemalloc.get_traced_memory()
            tracemalloc.stop()
            assert peak < 320 * 1024, peak


if __name__ == "__main__":
    failures = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print(f"PASS {name}")
            except AssertionError as exc:
                failures += 1
                print(f"FAIL {name}: {exc}")
    raise SystemExit(1 if failures else 0)
