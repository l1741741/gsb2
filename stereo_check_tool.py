#!/usr/bin/env python3
"""仓库根目录启动器: python3 stereo_check_tool.py ...

等价于 python3 -m stereo_check, 但在隔离环境(-I)下也能定位包。
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from stereo_check.cli import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
