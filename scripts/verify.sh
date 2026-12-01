#!/usr/bin/env bash
#  aspect_audit 全量验证：单元测试 + 自生成视频端到端巡检断言。
#  只依赖 Python3 标准库与本机 ffmpeg/ffprobe；所有产物写入 build/。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "============================================================"
echo " 1/2 单元测试（坐标变换 / 边界鲁棒性 / 分段 / 对比 / PNG）"
echo "============================================================"
python3 -m unittest discover -s tests -p 'test_*.py' -v

echo
echo "============================================================"
echo " 2/2 端到端验证（生成恒定边框 / 片中切换 / 全黑窗 / 旋转 / SAR 视频）"
echo "============================================================"
python3 tools/verify_e2e.py

echo
echo "全部验证通过。报告位于 build/reports/<场景>/report.md"
