#!/usr/bin/env bash
# 运行 cuepack 全部单元/端到端测试（仅需 Python 标准库 + ffmpeg/ffprobe）。
set -euo pipefail
cd "$(dirname "$0")"
export PYTHONPATH="$PWD${PYTHONPATH:+:$PYTHONPATH}"
exec python3 -m unittest discover -s tests -t . -v "$@"
