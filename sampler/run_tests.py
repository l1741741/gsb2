#!/usr/bin/env python3
"""Test runner compatible with isolated mode (python3 -I)."""

import os
import sys
import unittest

if __name__ == "__main__":
    root = os.path.dirname(os.path.abspath(__file__))
    sys.path.insert(0, os.path.join(root, "src"))
    loader = unittest.TestLoader()
    suite = loader.discover(os.path.join(root, "tests"), pattern="test_*.py")
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    raise SystemExit(0 if result.wasSuccessful() else 1)
