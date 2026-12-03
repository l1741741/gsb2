#!/usr/bin/env bash
# demo.sh —— 端到端演示 wavcue：
#   1. 自行生成双声道样例（含奇数无关块、bext 素材编号、两个同位置标记）
#   2. 检查原始样例（区分单点/选段）
#   3. 应用清单移除其中一个标记（ID=2 选段），输出新文件（不动源样例）
#   4. 重新检查成品
#   5. 同一清单再应用一次，验证幂等（两次产物逐字节相同）
#   6. 校验音频/无关块/未知子块完好，且 wave / afinfo 仍可读取
#   7. 运行单元测试
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

WORK="$SCRIPT_DIR/demo_work"
PY="${PYTHON:-python3}"

echo "=============================================================="
echo " wavcue 演示  (Python: $($PY --version 2>&1))"
echo " 工作目录: $WORK"
echo "=============================================================="
rm -rf "$WORK"
mkdir -p "$WORK"

SAMPLE="$WORK/demo_sample.wav"
REMOVED="$WORK/demo_removed.wav"
REMOVED2="$WORK/demo_removed_second_apply.wav"

echo
echo "--- 步骤 1/7：生成双声道样例 ---"
"$PY" make_demo.py "$SAMPLE"

echo
echo "--- 步骤 2/7：检查原始样例（文本视图） ---"
"$PY" wavcue.py inspect "$SAMPLE" --text

echo
echo "--- 步骤 2b/7：检查结果同时存为 JSON ---"
"$PY" wavcue.py inspect "$SAMPLE" --json > "$WORK/inspect_before.json"
"$PY" -c "import json;d=json.load(open('$WORK/inspect_before.json'));print('markers:',[(m['id'],m['type'],m['position'],m['length']) for m in d['markers']])"

echo
echo "--- 步骤 3/7：应用 examples/manifest_remove_id2.json（移除 ID=2） ---"
"$PY" wavcue.py update "$SAMPLE" examples/manifest_remove_id2.json -o "$REMOVED" --text

echo
echo "--- 步骤 4/7：重新检查成品（应只剩 ID=1 单点） ---"
"$PY" wavcue.py inspect "$REMOVED" --text
"$PY" wavcue.py inspect "$REMOVED" --json > "$WORK/inspect_after.json"

echo
echo "--- 步骤 5/7：同一清单再次应用到成品，验证幂等 ---"
"$PY" wavcue.py update "$REMOVED" examples/manifest_remove_id2.json -o "$REMOVED2" --json > "$WORK/update_second.json"
if cmp -s "$REMOVED" "$REMOVED2"; then
  SIZE="$(wc -c < "$REMOVED" | tr -d ' ')"
  echo "  幂等通过：第二次应用后的文件与首次成品逐字节相同 (${SIZE} 字节)"
else
  echo "  幂等失败：两次产物不一致" >&2
  cmp "$REMOVED" "$REMOVED2" || true
  exit 1
fi

echo
echo "--- 步骤 6/7：深度校验（音频逐字节一致 / bext / 奇数块 / 未知子块 / wave 可读） ---"
"$PY" verify_demo.py "$SAMPLE" "$REMOVED"

echo
echo "--- 步骤 6b/7：macOS afinfo 可读性（若可用） ---"
if command -v afinfo >/dev/null 2>&1; then
  afinfo "$REMOVED" | sed -n '1,12p' || echo "  afinfo 读取失败（沙箱可能限制），不影响 Python 校验结论"
else
  echo "  未找到 afinfo，跳过"
fi

echo
echo "--- 步骤 7/7：运行单元测试 ---"
"$PY" -m unittest discover -s tests -v

echo
echo "=============================================================="
echo " 演示完成。产物在: $WORK"
echo "   - demo_sample.wav                 原始样例（两个同位置标记）"
echo "   - demo_removed.wav                移除 ID=2 后的成品"
echo "   - demo_removed_second_apply.wav    再次应用清单的产物（与上者相同）"
echo "   - inspect_before.json / after.json 检查结果"
echo " 也可试试完整清单: $PY wavcue.py update $SAMPLE examples/manifest_update.json -o $WORK/full.wav --text"
echo "=============================================================="
