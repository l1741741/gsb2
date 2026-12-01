#!/usr/bin/env bash
# audio_delivery 交付检查一键脚本: 单元测试 + 端到端标识音矩阵。
# 用法: bash scripts/run_checks.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

PY="${PYTHON:-python3}"

echo "== 环境 =="
"${PY}" --version
command -v ffmpeg >/dev/null && ffmpeg -version | head -1 || { echo "缺少 ffmpeg"; exit 2; }
command -v ffprobe >/dev/null || { echo "缺少 ffprobe"; exit 2; }

echo
echo "== 1/2 单元测试 + 端到端矩阵(unittest) =="
"${PY}" -m unittest discover -s tests -v

echo
echo "== 2/2 CLI 自检矩阵(独立进程, 产物在临时目录) =="
WORKDIR="${TMPDIR:-/tmp}/audio-delivery-cli-selftest"
"${PY}" -m audio_delivery.cli selftest --workdir "${WORKDIR}" | tail -30

echo
echo "全部检查通过。"
