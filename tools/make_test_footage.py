#!/usr/bin/env python3
"""生成带帧编号的测试原片 (contact_sheet 的校验基准素材)。

用法:
    python3 tools/make_test_footage.py [--outdir work/fixture] [--frames 150]

实际逻辑在 contact_sheet.fixture, 这里只是便于从仓库根目录直接调用的薄封装。
"""

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from contact_sheet.fixture import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
