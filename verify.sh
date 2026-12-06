#!/usr/bin/env bash
# 运行 snaremark 全部单元/端到端测试。
set -euo pipefail
cd "$(dirname "$0")"

if [ -x .venv/bin/python ]; then
  PY=.venv/bin/python
else
  PY="${PYTHON:-python3}"
fi

exec "$PY" -m unittest discover -s tests -v
