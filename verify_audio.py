#!/usr/bin/env python3
"""audio_check 命令的仓库根入口。

推荐直接在仓库根目录运行：

    python3 -m audio_check check MASTER.wav MANIFEST.csv

若需要在隔离模式（``-I``，处理不可信来源的 WAV/目录时推荐）下运行，
``-I`` 会屏蔽当前目录与 PYTHONPATH，用本包装入口：

    python3 -I verify_audio.py check MASTER.wav MANIFEST.csv
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from audio_check.cli import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
