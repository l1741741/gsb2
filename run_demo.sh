#!/usr/bin/env bash
# 重新生成 dither16 的全套演示样片与报告。
# 用法: ./run_demo.sh
set -euo pipefail

cd "$(dirname "$0")"
PY="${PYTHON:-python3}"
SEED="${SEED:-20261207}"
FIX="samples/fixture_24bit_stereo_48k.wav"

echo "== [1/3] 生成三段式 24 位自检样片 =="
"$PY" dither_wav.py make-fixture -o "$FIX" --rate 48000

echo "== [2/3] 0 dB：trunc/round/tpdf/efb 四版 + 误差校听 WAV =="
"$PY" dither_wav.py convert "$FIX" -o samples/out_0db \
  --modes trunc,round,tpdf,efb --seed "$SEED" --save-error

echo "== [3/3] +6 dB 同输入同种子对照版（round/tpdf/efb） =="
"$PY" dither_wav.py convert "$FIX" -o samples/out_plus6db \
  --modes round,tpdf,efb --seed "$SEED" --gain-db 6 --save-error

echo
echo "完成。报告见 samples/out_0db/report_*.txt 与 samples/out_plus6db/report_*.txt"
echo "运行 '$PY dither_wav.py verify' 可执行全部 78 项性质自检。"
