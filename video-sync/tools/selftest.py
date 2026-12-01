#!/usr/bin/env python3
"""Standalone entry point for the vsync self-verification suite.

Usage: python3 tools/selftest.py [--workdir DIR]
"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from vsync.selftest import run_all  # noqa: E402


def main() -> int:
    workdir = None
    if "--workdir" in sys.argv:
        workdir = Path(sys.argv[sys.argv.index("--workdir") + 1])
    checks = run_all(workdir, log=print)
    failed = [c for c in checks if not c.ok]
    print("\n" + "=" * 78)
    for c in checks:
        print(f"[{'PASS' if c.ok else 'FAIL'}] {c.name}"
              + (f" — {c.detail}" if c.detail and not c.ok else ""))
    print("=" * 78)
    print(f"自检 {len(checks) - len(failed)}/{len(checks)} 通过")
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
