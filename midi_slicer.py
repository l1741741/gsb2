#!/usr/bin/env python3
"""midi_slicer 仓库根启动器。

等价于在仓库根目录执行:
    python3 -m midi_slicer.cli <command> [options]

示例:
    python3 midi_slicer.py info midi_slicer/examples/fixture_practice.mid
    python3 midi_slicer.py cut song.mid --plan segments.json --outdir out/
    python3 midi_slicer.py cut song.mid --segment seg1:480:2400
"""

import os
import sys

# 确保无论从哪个工作目录调用, 都能导入同目录下的 midi_slicer 包
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from midi_slicer.cli import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
