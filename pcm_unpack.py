#!/usr/bin/env python3
"""pcm_unpack —— 解码/校验命令：PCMC 缓存 -> WAV 或区间报告。

示例:
    ./pcm_unpack.py cache/clip.pcmc out.wav                 # 整段还原
    ./pcm_unpack.py cache/clip.pcmc range.wav --start 1140 --end 1165
    ./pcm_unpack.py cache/clip.pcmc --verify                # 检查坏块并定位
    ./pcm_unpack.py cache/clip.pcmc --inspect --json        # 块明细
"""

from __future__ import annotations

import sys
from pathlib import Path

# 允许从任意工作目录直接运行本脚本。
sys.path.insert(0, str(Path(__file__).resolve().parent))

from pcmcache.cli import unpack_main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(unpack_main())
