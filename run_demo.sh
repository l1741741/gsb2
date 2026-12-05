#!/usr/bin/env bash
# 端到端演示：生成织物样例 -> 自动多候选补图 -> 双参考框补图 -> 批量清单 -> 稀缺用例 -> 核对 -> 单元测试。
# 依赖：Python 3.10+ 与 numpy/Pillow/scipy（仓库 .venv 已装好时直接使用）。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

if [ -x "$ROOT/.venv/bin/python" ]; then
  PY="$ROOT/.venv/bin/python"
else
  PY="$(command -v python3)"
  if ! "$PY" -c "import numpy, PIL, scipy" 2>/dev/null; then
    echo "缺少依赖，尝试创建 .venv 并安装 requirements.txt ..." >&2
    /opt/homebrew/bin/python3.10 -m venv "$ROOT/.venv" 2>/dev/null || python3 -m venv "$ROOT/.venv"
    "$ROOT/.venv/bin/python" -m pip install -r "$ROOT/requirements.txt" \
      --trusted-host pypi.org --trusted-host files.pythonhosted.org
    PY="$ROOT/.venv/bin/python"
  fi
fi
export PYTHONPATH="$ROOT${PYTHONPATH:+:$PYTHONPATH}"

echo "== [1/7] 生成带斜向织纹与笔直分区线的源图及细条遮罩 =="
"$PY" tools/make_fixture.py --outdir fixtures

echo "== [2/7] 无参考框自动补图（自动识别两块调子，生成 4 个候选） =="
"$PY" -m fabric_repair.cli repair \
  --image fixtures/fabric/damaged.png \
  --mask  fixtures/fabric/mask.png \
  --out   demo_output/fabric/result_auto.png \
  --truth fixtures/fabric/source.png \
  --candidates 4 --seed 20261206

echo "== [3/7] 给两块同图纹理作参考框补图 =="
"$PY" -m fabric_repair.cli repair \
  --image fixtures/fabric/damaged.png \
  --mask  fixtures/fabric/mask.png \
  --ref 20,210,104,104 \
  --ref 556,176,124,124 \
  --out   demo_output/fabric/result_ref.png \
  --truth fixtures/fabric/source.png \
  --candidates 1 --seed 20261206

echo "== [4/7] 批量任务清单（examples/batch_jobs.json） =="
"$PY" -m fabric_repair.cli batch \
  --jobs examples/batch_jobs.json --outdir demo_output/batch

echo "== [5/7] 可用区域不足边界用例（应输出全量未补遮罩） =="
"$PY" -m fabric_repair.cli repair \
  --image fixtures/scarce/damaged.png \
  --mask  fixtures/scarce/mask.png \
  --out   demo_output/scarce/result.png \
  --patch-size 15

echo "== [6/7] 对照未受损参考核对（边线连续性/方向/尺度/遮罩外像素） =="
"$PY" tools/verify_demo.py

echo "== [7/7] 单元与 CLI 冒烟测试 =="
"$PY" -m unittest discover -s tests -v

echo "全部完成。关键产物："
echo "  fixtures/fabric/{source,damaged,mask}.png + refs.json + meta.json"
echo "  demo_output/fabric/result_auto.png（及 _c2..c4、_candidates.png、_compare.png、_report.md、_annotated.png）"
echo "  demo_output/fabric/result_ref.png 及对应报告"
echo "  demo_output/batch/ 批量产物与 batch_summary.json"
echo "  demo_output/verification.json 核对明细"
echo "  demo_output/scarce/result_unfilled.png 未补遮罩"
