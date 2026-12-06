#!/usr/bin/env bash
# 创建本地虚拟环境并安装 chroma_proof 依赖(Pillow + numpy)。
set -euo pipefail
cd "$(dirname "$0")/.."

PY="${PYTHON:-python3}"
if ! command -v "$PY" >/dev/null 2>&1; then
  echo "找不到 $PY, 请先安装 Python 3.10+ (例如 brew install python)" >&2
  exit 1
fi

if [ ! -d .venv ]; then
  "$PY" -m venv .venv
fi
.venv/bin/python -m pip install --upgrade pip
.venv/bin/pip install -r requirements.txt

echo
echo "完成。用法:"
echo "  .venv/bin/python -m chroma_proof --help"
echo "  ./scripts/demo.sh"
