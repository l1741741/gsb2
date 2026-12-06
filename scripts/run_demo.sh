#!/usr/bin/env bash
# 一键本地复原演示: 建 venv(如需要) -> 装依赖 -> 生成样例 -> 跑 16/8 位与 ROI 配置
# -> 核原点位置检查 -> 单元测试。
# 用法: bash scripts/run_demo.sh
set -euo pipefail
cd "$(dirname "$0")/.."

PY="${PYTHON:-python3}"
VENV=".venv"

if [ ! -x "$VENV/bin/python" ]; then
  echo "[setup] 创建虚拟环境 $VENV (使用 $PY)"
  "$PY" -m venv "$VENV"
  "$VENV/bin/python" -m pip install --upgrade pip
  "$VENV/bin/python" -m pip install -r requirements.txt
fi
PYBIN="$VENV/bin/python"

echo "[1/6] 生成不对称拖影样例 (samples/asymmetric)"
"$PYBIN" -m psf_deblur make-sample --out samples/asymmetric --seed 42

echo "[2/6] 16 位整图、5 档强度"
"$PYBIN" -m psf_deblur run --config examples/configs/asymmetric16.json

echo "[3/6] 8 位整图 + 左侧 ROI 局部处理"
"$PYBIN" -m psf_deblur run --config examples/configs/asymmetric8.json
"$PYBIN" -m psf_deblur run --config examples/configs/roi_left.json

echo "[4/6] 核原点偏移位置检查"
"$PYBIN" -m psf_deblur position-check --sample samples/asymmetric --out output/position_check --lam 1e-2

echo "[5/6] 边界模式对照(mirror/edge/zero/wrap)"
"$PYBIN" -m psf_deblur boundary-check --sample samples/asymmetric --out output/boundary_check --lam 1e-2

echo "[6/6] 单元测试"
"$PYBIN" -m unittest discover -s tests -v

echo
echo "完成。主要产物:"
echo "  output/demo16/report.md        16 位主报告(每档统计/裁剪/位置)"
echo "  output/demo16/comparison.png   同一亮度范围对照"
echo "  output/demo16/diagnostics.png  复原/重模糊/误差/噪声放大"
echo "  output/demo16/crop_*.png       左缘刻线/高噪底/长刻线局部放大"
echo "  output/demo_roi/boundary_map.png  ROI 与边界影响图"
echo "  output/position_check/position_check.png  原点偏移位置检查"
echo "  output/boundary_check/boundary_left.png / boundary_right.png  边界模式对照"
echo
echo "校验报错示例(应返回非零并列出问题):"
echo "  $PYBIN -m psf_deblur validate --config examples/configs/bad_origin.json"
echo "  $PYBIN -m psf_deblur validate --config examples/configs/bad_negative.json"
echo "  $PYBIN -m psf_deblur validate --config examples/configs/bad_empty.json"
