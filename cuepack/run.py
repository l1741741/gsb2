#!/usr/bin/env python3
"""cuepack 的免安装启动器：把本目录加入 sys.path 后调用包 CLI。

用法示例（在任意目录）：
    python3 /path/to/cuepack/run.py make-fixtures --dir /tmp/demo
    python3 /path/to/cuepack/run.py build --config /tmp/demo/cuepack.json
也可以在 cuepack/ 目录内使用：python3 -m cuepack build --config ...
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from cuepack.cli import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
