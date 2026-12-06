#!/usr/bin/env python3
"""squeal-check 便捷入口,等价于 ``python3 -m squeal scan ...``。

例:
  python3 squeal_check.py make-sample demo.wav
  python3 squeal_check.py scan demo.wav --ref-file demo_refs.txt \\
      --report-dir out/report --export-dir out/clips
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from squeal.cli import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
