#!/usr/bin/env bash
# Full offline check for vsync: unit tests (includes the media end-to-end
# self-verification) and the standalone verification report.
set -euo pipefail
cd "$(dirname "$0")"

echo "== ffmpeg/ffprobe =="
command -v ffmpeg >/dev/null && ffmpeg -version | head -1
command -v ffprobe >/dev/null && ffprobe -version | head -1

echo "== unit + e2e tests =="
python3 -m unittest discover -s tests -v

echo "== standalone self-test =="
python3 tools/selftest.py "$@"
