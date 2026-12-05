#!/bin/sh
# 生成 examples/ 下的一套校样小样：分级 PNG、同坐标比较图、像素读数日志/JSON。
# 用法: ./scripts/demo.sh
set -e
cd "$(dirname "$0")/.."
PY="${PY:-python3}"
L=assets/luts
O=examples/out
C=examples/compare
P=examples/probes
mkdir -p "$O" "$C" "$P"

echo ">> 重建资产"
"$PY" scripts/make_fixtures.py assets >/dev/null

echo ">> 1) 恒等表核对 16 位静帧（应逐码值不变）"
"$PY" -m lutproof.cli apply assets/samples/still-gradient-16.png \
  --lut "$L/identity.cube" --depth 16 -o "$O/identity-still16.png" \
  --probe 192,128 --probe 300,70 --probe 72,190 \
  --report examples/identity-still16.json \
  2>&1 | tee "$P/identity-still16.txt"

echo ">> 2) 透明产品图 + 暖调偏色表（单表）"
"$PY" -m lutproof.cli compare assets/samples/product-transparent-16.png \
  --lut "$L/warm-tint-17.cube" \
  --at 128,140 --at 97,140 --at 128,214 \
  --sheet "$C/product-warm.png" -o "$O/product-warm-tint-16.png" \
  --report examples/product-warm.json \
  2>&1 | tee "$P/product-warm.txt"

echo ">> 3) 透明产品图串接 warm-tint -> rb-swap"
"$PY" -m lutproof.cli compare assets/samples/product-transparent-16.png \
  --lut "$L/warm-tint-17.cube" --lut "$L/rb-swap-2.cube" \
  --at 128,140 --at 97,140 --at 128,214 \
  --sheet "$C/product-warm-swap-AB.png" -o "$O/product-chain-AB-16.png" \
  --report examples/product-chain-AB.json \
  2>&1 | tee "$P/product-chain-AB.txt"

echo ">> 4) 边界色卡串接（精确仿射表）顺序 A->B"
"$PY" -m lutproof.cli compare assets/cards/boundary-card-8.png \
  --lut "$L/warm-bias-2.cube" --lut "$L/rb-swap-2.cube" \
  --at 429,111 --at 190,474 --at 456,648 \
  --sheet "$C/card-chain-AB.png" -o "$O/card-chain-AB.png" \
  --report examples/card-chain-AB.json \
  2>&1 | tee "$P/card-chain-AB.txt"

echo ">> 5) 边界色卡串接顺序 B->A（与上一张对照可见非对易）"
"$PY" -m lutproof.cli compare assets/cards/boundary-card-8.png \
  --lut "$L/rb-swap-2.cube" --lut "$L/warm-bias-2.cube" \
  --at 429,111 --at 190,474 --at 456,648 \
  --sheet "$C/card-chain-BA.png" -o "$O/card-chain-BA.png" \
  --report examples/card-chain-BA.json \
  2>&1 | tee "$P/card-chain-BA.txt"

echo ">> 6) 16 位静帧 + 恒等表同坐标比较图"
"$PY" -m lutproof.cli compare assets/samples/still-gradient-16.png \
  --lut "$L/identity.cube" --depth 16 \
  --at 192,128 --at 300,70 --at 72,190 \
  --sheet "$C/still-identity.png" -o "$O/still-identity16.png"

echo
echo "演示产物已生成在 examples/ ："
echo "  比较图: examples/compare/*.png"
echo "  分级PNG: examples/out/*.png"
echo "  像素读数: examples/probes/*.txt 与 examples/*.json"
