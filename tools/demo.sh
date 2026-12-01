#!/usr/bin/env bash
# 一键端到端演示 + 测试。在仓库根目录执行: bash tools/demo.sh
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
export PYTHONPATH="$ROOT${PYTHONPATH:+:$PYTHONPATH}"

echo "### 1/2 端到端演示 (生成测试片 / 接触表 / 校验)"
python3 tools/run_demo.py

echo
echo "### 2/2 单元 + 集成测试"
python3 -m unittest discover -s tests -v
