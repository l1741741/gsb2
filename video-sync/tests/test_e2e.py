import tempfile
import unittest
from pathlib import Path

from vsync.selftest import run_all


class TestFullSelfVerification(unittest.TestCase):
    def test_all_checks_pass(self):
        with tempfile.TemporaryDirectory(prefix="vsync-unittest-") as td:
            checks = run_all(Path(td) / "work", log=lambda *_: None)
        failed = [c for c in checks if not c.ok]
        if failed:
            for c in failed:
                print(f"FAILED CHECK: {c.name}: {c.detail}")
        self.assertEqual(failed, [], f"{len(failed)} checks failed")
        self.assertGreaterEqual(len(checks), 18)


if __name__ == "__main__":
    unittest.main()
