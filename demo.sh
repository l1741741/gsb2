#!/usr/bin/env bash
# 一键端到端演示：重建合成录音 -> 检测 -> 处理 -> 选段导出 -> 逐项核对 -> 封顶告警演示。
# 产物全部在 deess_demo/（已被 .gitignore 忽略，可随时 rm -rf 后重建）。
set -euo pipefail
cd "$(dirname "$0")"

PY="${PYTHON:-python3}"
DEMO="deess_demo"
rm -rf "$DEMO"
mkdir -p "$DEMO"

echo "=============================================================="
echo "1/6 生成可重建合成录音（basic：持续高频底声 + 短宽带 + 高频叠低音）"
echo "=============================================================="
$PY -m deess synth --profile basic --outdir "$DEMO/synth_basic" --seed 48971

echo "=============================================================="
echo "2/6 生成 merge 剖面（两个很近的高频斑 + 一个远处孤立斑）"
echo "=============================================================="
$PY -m deess synth --profile merge --outdir "$DEMO/synth_merge" --seed 48972

echo "=============================================================="
echo "3/6 basic 检测（候选 / 未处理理由 / 持续底声）"
echo "=============================================================="
$PY -m deess analyze "$DEMO/synth_basic/synthetic_basic.wav"

echo "=============================================================="
echo "4/6 basic 处理并导出三组选段（宽带段 / 齿声叠低音段 / 纯底声段）"
echo "=============================================================="
$PY -m deess process "$DEMO/synth_basic/synthetic_basic.wav" \
  --outdir "$DEMO/basic" \
  --clip 1.55-2.15 --clip 3.70-4.35 --clip 0.10-1.00

echo "=============================================================="
echo "5/6 对照 ground truth 逐项核对 basic 与 merge"
echo "=============================================================="
$PY -m deess verify --outdir "$DEMO/basic" \
  --ground-truth "$DEMO/synth_basic/ground_truth.json" | tail -12
echo
$PY -m deess process "$DEMO/synth_merge/synthetic_merge.wav" --outdir "$DEMO/merge" >/dev/null
$PY -m deess verify --outdir "$DEMO/merge" \
  --ground-truth "$DEMO/synth_merge/ground_truth.json" | tail -8

echo "=============================================================="
echo "6/6 封顶告警演示（--reduction-db 8 --max-reduction-db 3）"
echo "=============================================================="
$PY -m deess process "$DEMO/synth_basic/synthetic_basic.wav" \
  --outdir "$DEMO/cap" --reduction-db 8.0 --max-reduction-db 3.0 \
  >"$DEMO/cap_stdout.txt" 2>"$DEMO/cap_stderr.txt" || true
cat "$DEMO/cap_stderr.txt"
$PY -m deess verify --outdir "$DEMO/cap" --require-cap | tail -4

echo
echo "全部完成。"
echo "  试听圈选页： open $DEMO/basic/audition.html   （或在 $DEMO/basic 运行 python3 -m http.server 8000）"
echo "  中文报告：    $DEMO/basic/report.md"
echo "  机器报告：    $DEMO/basic/report.json"
echo "  选段三元组：  $DEMO/basic/clips/K0{1,2,3}_*.wav"
echo "  单元测试：    python3 -m unittest discover -s tests -v"
