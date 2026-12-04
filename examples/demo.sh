#!/usr/bin/env bash
# fieldcheck 端到端演示：生成已知场序小样 → 取样核对 → 多区间报告 → 导出检查片 + 自检
# 用法：bash examples/demo.sh [工作目录，默认 demo-work]
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

WORKDIR="${1:-demo-work}"

if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v ffprobe >/dev/null 2>&1; then
  echo "错误：未找到 ffmpeg/ffprobe，请先安装本机 ffmpeg（含 ffprobe）。" >&2
  exit 2
fi
if ! command -v python3 >/dev/null 2>&1; then
  echo "错误：未找到 python3（需要 3.10+）。" >&2
  exit 2
fi

echo "==> 工作目录：$REPO_ROOT/$WORKDIR"
python3 -m fieldcheck demo --workdir "$WORKDIR"

echo
echo "完成。可打开："
echo "  $WORKDIR/WALKTHROUGH.md"
echo "  $WORKDIR/out/<文件>/intervals/move_tff/compare.html"
echo "  $WORKDIR/out/<mixed>/report.md"
