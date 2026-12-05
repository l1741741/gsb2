#!/usr/bin/env python3
"""pcm_pack —— 编码命令：16 位 PCM WAV -> PCMC 分块无损缓存。

示例:
    ./pcm_pack.py assets/clip.wav cache/clip.pcmc
    python3 pcm_pack.py clip.wav clip.pcmc --block-frames 128 --json
"""

from __future__ import annotations

import sys
from pathlib import Path

# 允许从任意工作目录直接运行本脚本。
sys.path.insert(0, str(Path(__file__).resolve().parent))

from pcmcache.cli import pack_main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(pack_main())
