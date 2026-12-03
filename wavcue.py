#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""仓库根目录便捷入口。

用法（在仓库根目录）：
    python3 wavcue.py inspect wavcue_tool/demo_work/demo_sample.wav --text
    python3 wavcue.py update  <in.wav> <manifest.json> -o <out.wav>

实际实现位于 wavcue_tool/wavcue.py；也可以直接运行：
    python3 wavcue_tool/wavcue.py ...
"""

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL_DIR = os.path.join(HERE, "wavcue_tool")
sys.path.insert(0, TOOL_DIR)

from wavcue import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
