#!/bin/sh
# Run the materialmap test suite. No third-party packages required.
# PYTHONPYCACHEPREFIX is redirected so the suite never writes into a sandboxed
# global cache location; override it via the environment if needed.
set -e
cd "$(dirname "$0")"
export PYTHONPYCACHEPREFIX="${PYTHONPYCACHEPREFIX:-$(mktemp -d)/mm_pycache}"
exec python3 -m unittest discover -s tests -v
