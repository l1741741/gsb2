#!/usr/bin/env python3
"""dither_wav.py — 24 位 WAV 转 16 位试听版的离线转换/比对命令入口。

用法见同目录 README.md，或运行：
    python3 dither_wav.py --help
"""
import os
import sys

# 允许从任意工作目录直接运行本脚本：把脚本所在目录加入 sys.path，
# 以便导入同级的 dither16 包。
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from dither16.cli import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
