#!/usr/bin/env bash
# 演示脚本：一次性跑通任务要求的两个核心场景（可解 / 锁定后无解），
# 并附加一个「故意违规安排」场景展示违规路线与触发条件输出、以及求解修复。
# 所有报告与发布配置写入 orchestrator/reports/（该目录已 gitignore，可随时删除重跑）。
# 注意：macOS 自带 bash 3.2 对 UTF-8 变量名边界处理较弱，变量后紧跟中文时一律用 ${var} 界定。
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT}" || exit 1

NODE=(node --experimental-strip-types)
mkdir -p reports

run_case() {
  local name="$1"
  local cfg="$2"
  local expect="$3"
  echo "============================================================"
  echo "[${name}] fixtures/${cfg} （期望退出码 ${expect}）"
  echo "============================================================"
  "${NODE[@]}" src/cli.ts orchestrate "fixtures/${cfg}" --out reports
  local rc=$?
  if [ "${rc}" -eq "${expect}" ]; then
    echo "✅ [${name}] 退出码 ${rc} 符合预期"
  else
    echo "❌ [${name}] 退出码 ${rc}，期望 ${expect}（请查看上方输出与报告）"
  fi
  echo
}

run_case "演示一 · 双岔路可解配置（seed=64，候选安排直接通过）" demo-solvable.json 0
run_case "演示二 · 锁定后无解配置（补给窗口硬冲突 + 放松探针）" demo-unsat.json 3
run_case "附加 · 故意违规安排（19 条违规）→ 求解器修复为可发布解" demo-violations.json 0

echo "============================================================"
echo "复查命令："
echo "  node --experimental-strip-types src/cli.ts verify reports/demo-solvable.published.json"
echo "  node --experimental-strip-types src/cli.ts reproduce fixtures/demo-solvable.json --seed 64"
echo
echo "报告产物（reports/）："
ls -1 reports/ 2>/dev/null
echo
echo "逐步核对指引："
echo "  demo-solvable.report.md       可解报告：路线清单、seed=64 安排表、0 违规、求解器参考解"
echo "  demo-solvable.published.json  可发布配置（含 assignment 与 sha256 指纹，verify 可复查）"
echo "  demo-unsat-locked.report.md   无解报告：C1/C2 两个补给窗口冲突（含房间序列与触发条件）+ 9 项放松探针"
echo "  demo-violations.report.md     违规报告：19 条违规逐条列出完整路线序列与触发条件"
