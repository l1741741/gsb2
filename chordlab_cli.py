#!/usr/bin/env python3
"""仓库根目录便捷入口：

    python3 chordlab_cli.py demo
    python3 chordlab_cli.py analyze samples/demo_keyboard.wav --out output/demo
    python3 chordlab_cli.py verify

等价于 ``python3 -m chordlab ...``（在仓库根目录运行时）。
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from chordlab.cli import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
