#!/usr/bin/env python3
"""根目录启动脚本：python3 extract_frames.py INPUT -o OUTDIR [选项]。

完整用法见 ``python3 extract_frames.py --help`` 与 README.md。
本工具只使用 Python 标准库（Python 3.9+），无需 pip 安装任何依赖。
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from animframe.cli import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
