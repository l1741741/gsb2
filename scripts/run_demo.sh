#!/usr/bin/env bash
# 一键跑通三种节奏小样的生成、检测、对照与校验。
# 优先使用仓库内 .venv（uv/python 建好并 pip install -r requirements.txt）。
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -x .venv/bin/python ]; then
  PY=.venv/bin/python
else
  PY="${PYTHON:-python3}"
fi

if ! "$PY" -c "import numpy" 2>/dev/null; then
  echo "未找到 numpy：$PY"
  echo "请先执行: python3 -m pip install -r requirements.txt"
  echo "或: uv venv .venv && uv pip install -r requirements.txt"
  exit 1
fi

WORKDIR="${1:-demo_work}"
exec "$PY" -m snaremark demo --workdir "$WORKDIR"
