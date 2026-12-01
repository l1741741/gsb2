#!/usr/bin/env bash
# 运行全部标准库单元/端到端测试（无需 pytest，无需联网）。
set -euo pipefail
cd "$(dirname "$0")/.."
python3 -B -m unittest discover -s tests -v "$@"
