#!/usr/bin/env bash
# 一键生成合成验证照片并运行全部端到端断言。
# 优先使用仓库内 .venv（见 README「安装」），否则使用系统 python3。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
if [ -x "$ROOT/.venv/bin/python" ]; then
  PY="$ROOT/.venv/bin/python"
else
  PY="$(command -v python3)"
fi
echo "使用解释器: $PY"
exec env PYTHONDONTWRITEBYTECODE=1 "$PY" scripts/run_demo.py "$@"
