#!/usr/bin/env bash
# 一键生成可复现短样片并跑通转换 + 副本读回核对 + 锚点自检。
set -euo pipefail
cd "$(dirname "$0")/.."
python3 -B -m chaptertool sample --dir examples/sample "$@"
