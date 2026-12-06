"""测试引导：python3 -I 下 PYTHONPATH 会被忽略，在此显式加入仓库根目录。"""

import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)
