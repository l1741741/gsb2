#!/usr/bin/env bash
# 一键生成并核对 replaymerge 三来源对照小案例。
# 用法: bash examples/run_demo.sh [案例目录]   (默认 examples/case)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
PY="${PYTHON:-python3}"
CASE_DIR="${1:-examples/case}"

echo "== 1/4 生成三个来源素材与清单 ($CASE_DIR) =="
"$PY" examples/generate_case.py "$CASE_DIR"

echo
echo "== 2/4 预检查并生成计划报告 (不写成片) =="
"$PY" -m replaymerge check "$CASE_DIR/manifest.json" \
  --report "$CASE_DIR/out/check.plan.json" | tee "$CASE_DIR/out/check.txt"

echo
echo "== 3/4 合成两版对照成片 =="
"$PY" -m replaymerge merge "$CASE_DIR/manifest.json" \
  -o "$CASE_DIR/out/replay_black.mp4" --gap-mode black \
  --report "$CASE_DIR/out/replay_black.plan.json" | tee "$CASE_DIR/out/merge_black.txt"
"$PY" -m replaymerge merge "$CASE_DIR/manifest.json" \
  -o "$CASE_DIR/out/replay_hold.mp4" --gap-mode hold \
  --report "$CASE_DIR/out/replay_hold.plan.json" | tee "$CASE_DIR/out/merge_hold.txt"

echo
echo "== 4/4 ffprobe 硬性核对 (两版都必须是 360 帧 / 12.0s / 48000Hz) =="
for f in replay_black.mp4 replay_hold.mp4; do
  echo "--- $f"
  ffprobe -v error -count_frames \
    -show_entries stream=codec_type,codec_name,r_frame_rate,nb_read_frames,width,height,sample_rate,channels \
    -of default=noprint_wrappers=1 "$CASE_DIR/out/$f"
done

echo
echo "完成。对照文件:"
echo "  $CASE_DIR/out/replay_black.mp4   缺口=黑画面+静音"
echo "  $CASE_DIR/out/replay_hold.mp4    缺口=冻结 B 的末帧+静音"
echo "  $CASE_DIR/out/*.plan.json        源文件/实际选用范围/目标区间/补齐策略"
echo "对照方法见 examples/README.md"
