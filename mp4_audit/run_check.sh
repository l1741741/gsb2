#!/usr/bin/env bash
# 一条命令复查 MP4 查验工具: 生成样本(需要本机 ffmpeg) + 运行全部整数刻度断言 + 打印复查表
set -euo pipefail
cd "$(dirname "$0")"
python3 test_mp4_audit.py "$@"
