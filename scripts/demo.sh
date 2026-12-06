#!/usr/bin/env bash
# 一键生成合成样图并跑完演示作业, 产出 proof_out/demo/index.html。
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -x .venv/bin/python ]; then
  PY=.venv/bin/python
else
  PY=python3
fi

$PY -c "import PIL, numpy" 2>/dev/null || {
  echo "缺少依赖, 先运行: ./scripts/setup_venv.sh" >&2
  exit 1
}

$PY -m chroma_proof synth --dir samples
$PY -m chroma_proof run samples/job.demo.json

echo
echo "校样网页: $PWD/proof_out/demo/index.html"
echo "可用浏览器打开(沙箱/无 GUI 环境请手动 open):"
echo "  open proof_out/demo/index.html"
