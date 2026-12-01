#!/bin/sh
# vsync launcher: run the stdlib-only Python package from this checkout.
# Usage: ./vsync <command> [args...]   (equivalent to: python3 -m vsync ...)
set -e
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PYTHONPATH="$SCRIPT_DIR${PYTHONPATH:+:$PYTHONPATH}" exec python3 -m vsync "$@"
