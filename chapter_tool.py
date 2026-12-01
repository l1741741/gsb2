#!/usr/bin/env python3
"""仓库根目录便捷入口：python3 chapter_tool.py convert ...

等价于 ``python3 -m chaptertool ...``（需在仓库根目录运行）。
"""

from chaptertool.cli import main

if __name__ == "__main__":
    raise SystemExit(main())
