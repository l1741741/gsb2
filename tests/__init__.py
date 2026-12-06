"""测试包: 显式加入仓库根目录,使 ``python3 -I -m unittest`` 也能找到 squeal。"""

import os
import sys

_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)
