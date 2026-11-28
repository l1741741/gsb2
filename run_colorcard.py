#!/usr/bin/env python3
"""色卡校正工具的入口包装。

用隔离模式运行，避免从数据目录拾取到同名模块：
    .venv/bin/python -I run_colorcard.py synth --out <数据目录>
也可走标准包入口：
    .venv/bin/python -m colorcard.cli --help
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from colorcard.cli import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
