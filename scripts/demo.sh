#!/usr/bin/env bash
# 生成 duckmix 小样并运行全部场景核对。
set -euo pipefail
cd "$(dirname "$0")/.."

python3 scripts/make_samples.py
python3 scripts/verify_samples.py

echo
echo "各用例试听核对页面（用浏览器打开）:"
for f in samples/out/*/review.html; do
  echo "  $f"
done
echo
echo "macOS 可执行: open samples/out/protected_cross/review.html"
