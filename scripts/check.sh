#!/usr/bin/env bash
# ChordLab 一键自检：Python 单元/集成测试 + 端到端复核（含 Node JS parity）
# + 报告内联 bundle 的 DOM 冒烟。
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== Python unittest =="
python3 -m unittest discover -s tests -v

echo "== chordlab verify（合成小样 + 16 项复核） =="
python3 -m chordlab verify --workdir output/verify

if command -v node >/dev/null 2>&1; then
  echo "== 报告 bundle DOM 冒烟（Node + vm 桩） =="
  node tests/smoke_report_dom.mjs output/verify/analysis/report.html
else
  echo "== 未检测到 node，跳过 JS parity / DOM 冒烟 =="
fi

echo "全部自检完成 ✅"
