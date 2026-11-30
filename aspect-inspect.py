#!/usr/bin/env python3
"""Convenience launcher so the tool runs under ``python3 -I runner.py ...``.

Running a script keeps its directory on ``sys.path`` even in isolated mode
(``-I`` drops $PYTHONPATH and the cwd, but not the script's own directory),
which keeps execution safe against planted modules next to unknown inputs.
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from aspect_inspector.cli import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
