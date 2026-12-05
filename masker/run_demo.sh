#!/bin/sh
# 一键演示: 生成测试片 -> 遮盖导出 -> 逐帧验证 -> 生成预览页
set -e
cd "$(dirname "$0")"
OUT=../out

python3 gen_clips.py --outdir "$OUT"

for name in clip_a clip_b; do
  python3 mask_tool.py "$OUT/clips/$name.mp4" "$OUT/clips/${name}_keys.json" \
    -o "$OUT/masked/${name}_masked.mp4" \
    --record "$OUT/records/${name}_record.json"
  python3 verify.py "$OUT/clips/$name.mp4" "$OUT/clips/${name}_keys.json" \
    "$OUT/masked/${name}_masked.mp4" "$OUT/records/${name}_record.json" \
    --report "$OUT/verify/${name}_verify.json"
done

python3 make_preview.py --outdir "$OUT"
echo "完成。打开 $OUT/preview.html 查看结果。"
