#!/usr/bin/env python3
"""Thin launcher so the CLI also works under isolated mode (``python -I``).

Usage from the repository root::

    python3 -I sampler/run.py make-samples sampler/build
    python3 -I sampler/run.py render sampler/build/manifest.json \\
        sampler/build/events.csv sampler/build/out.wav
"""

import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "src"))

from sampler.cli import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
