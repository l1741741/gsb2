#!/usr/bin/env python3
"""便捷入口：python3 bench.py [list|write-inputs|generate|segment ...]"""
import sys

from oscbench.cli import main

if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
