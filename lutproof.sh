#!/bin/sh
# lutproof 启动器（美术同学可直接用）：
#   ./lutproof.sh compare 输入.png --lut 表.cube --sheet 比较图.png --at x,y
# 仅依赖系统 python3 标准库，无需安装任何包。
DIR=$(cd "$(dirname "$0")" && pwd)
exec python3 -m lutproof.cli "$@"
