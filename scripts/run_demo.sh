#!/usr/bin/env bash
# 一键端到端演示：
#   1. 生成五组样图（双粒/三粒/不等大/顶部截断/带孔）
#   2. 五场景自动种子分割
#   3. 双粒“修改前只有一个人工中心” -> “补第二个中心重分” -> 前后对照
#   4. 合并指定一对区域 -> 合并前后对照
#   5. 重复/背景/越界种子的分类报告
#   6. 多连通区样本上的局部补种子（其他连通区标签不变）
#
# 用法：bash scripts/run_demo.sh            # 用 python3，产物在 work/
#       PYTHON=/path/to/python OUT_DIR=demo_out bash scripts/run_demo.sh
set -euo pipefail

cd "$(dirname "$0")/.."
PY="${PYTHON:-python3}"
OUT="${OUT_DIR:-work}"

echo "########## 0. Python: $($PY --version 2>&1) ##########"
rm -rf "$OUT"
mkdir -p "$OUT/seeds"

echo "########## 1. 生成五组样图 -> samples/ ##########"
$PY -m grainmeter generate-samples --dir samples

echo "########## 2. 五场景自动分割（--auto） ##########"
for s in double_touch triple_touch unequal_sizes top_truncated holed_ring; do
  echo "---- auto_$s ----"
  $PY -m grainmeter run \
    --gray "samples/$s/gray.png" --mask "samples/$s/mask.png" \
    --length-per-pixel 0.02 --unit mm --auto \
    --out "$OUT/auto_$s"
done

echo "########## 3. 修改前：双粒只给一个人工种子（整条粘连区算 1 个） ##########"
cat > "$OUT/seeds/double_one.csv" <<'EOF'
x,y,source,note
185,180,manual,检验员先点出的左粒中心
EOF
$PY -m grainmeter run \
  --gray samples/double_touch/gray.png --mask samples/double_touch/mask.png \
  --length-per-pixel 0.02 --unit mm \
  --seeds "$OUT/seeds/double_one.csv" \
  --out "$OUT/double_before"

echo "########## 4. 修改后：补点右粒中心，仅重分该连通区 ##########"
$PY -m grainmeter add-seed --run "$OUT/double_before" --x 295 --y 180 \
  --note "检验员点出的右粒中心" \
  --out "$OUT/double_after"

echo "########## 5. 对照修改局部种子前后（数量/总面积/邻区标签） ##########"
$PY -m grainmeter compare --a "$OUT/double_before" --b "$OUT/double_after" \
  --out-md "$OUT/compare_double.md" --out-json "$OUT/compare_double.json"

echo "########## 6. 合并指定一对区域（1+2 -> 保留标签 1）并对照 ##########"
$PY -m grainmeter merge --run "$OUT/double_after" --label-a 1 --label-b 2 \
  --out "$OUT/double_merged"
$PY -m grainmeter compare --a "$OUT/double_after" --b "$OUT/double_merged" \
  --out-md "$OUT/compare_merge.md" --out-json "$OUT/compare_merge.json"

echo "########## 7. 问题种子：重复点 / 背景 / 越界 分别提示 ##########"
cat > "$OUT/seeds/double_warnings.csv" <<'EOF'
x,y,source,note
185,180,manual,有效人工中心
185,180,manual,重复点（与第一行同坐标）
10,10,manual,落在左上角背景
500,200,manual,超出图像宽度
EOF
$PY -m grainmeter run \
  --gray samples/double_touch/gray.png --mask samples/double_touch/mask.png \
  --length-per-pixel 0.02 --unit mm \
  --seeds "$OUT/seeds/double_warnings.csv" \
  --out "$OUT/warn_double"

echo "########## 8. 顶部截断样本：向 C0002 补种子（验证其他连通区不变） ##########"
$PY -m grainmeter add-seed --run "$OUT/auto_top_truncated" --x 100 --y 250 \
  --out "$OUT/top_patch"

echo
echo "########## 演示完成，关键对照摘要 ##########"
echo "---- $OUT/compare_double.md（总量与事件） ----"
sed -n '1,32p' "$OUT/compare_double.md"
echo
echo "全部产物位于：$OUT/ ；每个 run 目录含 labels.png / metrics.csv / boundaries.png / report.md / report.json"
echo "测试：$PY -m unittest discover -s tests"
