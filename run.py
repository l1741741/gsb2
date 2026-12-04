#!/usr/bin/env python3
"""Convenience entry point: ``python3 run.py <command> ...``."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from tplimiter.cli import main

if __name__ == "__main__":
    raise SystemExit(main())
