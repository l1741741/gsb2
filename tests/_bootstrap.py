"""测试包引导：允许直接 `python3 tests/test_xxx.py` 或 `python3 -m unittest discover -s tests`。"""
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)
