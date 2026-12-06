#!/usr/bin/env bash
# 一键：同步三枚输入 -> 跑测试 -> 生成全部报告 -> 演示中间段导出核对
set -euo pipefail
cd "$(dirname "$0")"
export PYTHONDONTWRITEBYTECODE=1

echo "== [1/4] 同步三枚内置输入 JSON（inputs/） =="
python3 -m oscbench.cli write-inputs

echo "== [2/4] 运行单元测试（30 项） =="
python3 -m unittest discover -s tests

echo "== [3/4] 生成三枚预设的两路 WAV + 报告 + 频谱图 =="
python3 -m oscbench.cli generate --all --chunk 4096

echo "== [4/4] 中间段导出核对（上扫 k=48000..72000） =="
python3 -m oscbench.cli segment \
  --preset sweep-boundary --start 48000 --length 24000 \
  --out outputs/segment-demo --chunk 1024

echo
echo "全部完成。打开试听台索引： osc_bench/outputs/index.html"
echo "或在 osc_bench/ 目录执行： python3 -m http.server 8000 后浏览器访问 http://localhost:8000/outputs/"
