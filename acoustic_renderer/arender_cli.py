#!/usr/bin/env python3
"""arender 命令行启动脚本。

用法（无需安装、无需第三方依赖，python3 标准库即可）::

    python3 arender_cli.py render  config.json [--block-size N]
                                  [--tail-mode full|original]
                                  [--on-clip error|attenuate]
    python3 arender_cli.py samples 目标目录 [--force]
    python3 arender_cli.py inspect config.json

也可以在本目录用 ``python3 -m arender ...``（需要本目录在 sys.path 上）。
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from arender.cli import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
