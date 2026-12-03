#!/usr/bin/env bash
# midi_slicer 端到端演示:
#   1) 生成覆盖四个检查点的多轨素材 (含 Type-0 版本与诊断坏文件)
#   2) 按 segments.json 切出 4 个片段 (MIDI + 核对单 + report.json)
#   3) 独立复核脚本逐项断言检查点
#   4) 运行单元测试
#   5) 渲染 WAV 预览并留存诊断样例输出
#
# 用法: bash run_demo.sh   (在仓库根目录或任意目录均可)
set -euo pipefail
cd "$(dirname "$0")"
PY=python3

echo "== 1/5 生成素材 =="
$PY -m midi_slicer.fixture --outdir midi_slicer/examples

echo "== 2/5 切片 =="
$PY -m midi_slicer.cli cut midi_slicer/examples/fixture_practice.mid \
  --plan midi_slicer/examples/segments.json \
  --outdir midi_slicer/examples/output

echo "== 3/5 独立复核 =="
$PY -m midi_slicer.verify --output-dir midi_slicer/examples/output

echo "== 4/5 单元测试 =="
$PY -m unittest midi_slicer.tests

echo "== 5/5 WAV 预览 =="
$PY -m midi_slicer.wav_preview midi_slicer/examples/output/*.mid \
  --outdir midi_slicer/examples/wav

echo
echo "== 诊断样例 (预期: 三个坏文件给出明确错误; 孤立松键给 warning 但可切) =="
LOG=midi_slicer/examples/diagnostics/diagnostic_log.txt
mkdir -p "$(dirname "$LOG")"
: > "$LOG"
set +e
for f in bad_smpte bad_format2 bad_truncated; do
  {
    echo "=== python3 -m midi_slicer.cli info diagnostics/$f.mid ==="
    $PY -m midi_slicer.cli info "midi_slicer/examples/diagnostics/$f.mid"
    echo "exit_code=$?"
    echo
  } >> "$LOG" 2>&1
done
{
  echo "=== cut diagnostics/unmatched_release.mid --segment demo_unmatched:0:960 ==="
  $PY -m midi_slicer.cli cut midi_slicer/examples/diagnostics/unmatched_release.mid \
    --segment demo_unmatched:0:960 --outdir midi_slicer/examples/diagnostics/unmatched_out
  echo "exit_code=$?"
} >> "$LOG" 2>&1
set -e
cat "$LOG"

echo
echo "全部完成。主要产物:"
echo "  素材:   midi_slicer/examples/fixture_practice.mid / fixture_type0.mid"
echo "  计划:   midi_slicer/examples/segments.json"
echo "  片段:   midi_slicer/examples/output/*.mid + *.checklist.md + report.json"
echo "  试听:   midi_slicer/examples/wav/*.wav  (afplay <file>)"
echo "  诊断:   midi_slicer/examples/diagnostics/diagnostic_log.txt"
