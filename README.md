# gsb2
gsb2 任务工作仓库

## tools/ 内容感知缩小（seam carving）

宽幅插画改窄横版：设计师圈出必须保住的像素（保护遮罩）和可以优先裁掉的
区域（优先移除遮罩），工具沿低能量区域逐条移除路径，保护像素一个也不删。

```bash
python3 -m venv .venv && .venv/bin/pip install numpy pillow

# 生成可重建的测试组合图（直线 + 渐变背景 + 透明边）与遮罩 → out/
.venv/bin/python tools/make_sample.py

# 缩小：结果、原图路径对照、JSON 报告分别保存，不覆盖源文件
.venv/bin/python tools/seam_carve.py out/sample.png --target 360x220 \
    --protect out/mask_protect.png --remove out/mask_remove.png \
    --out out/small.png --overlay out/paths.png --report out/report.json
```

- 输入 RGB/RGBA PNG；遮罩为同尺寸二值图（白 = 生效）。两遮罩重叠时
  报告冲突像素数并按保护处理。
- 只缩小不放大；横纵可单独或同时缩，`--order` 选 `auto`（默认，按剩余
  比例交替）/ `width-first` / `height-first`。
- 能量按 alpha 预乘计算：透明边天然优先移除，透明区的隐藏颜色不影响
  选路。每删一条路径，保护/移除遮罩与原图坐标映射同步更新。
- 目标被保护带挡住等达不到的情况：报告给出具体原因、当前可达尺寸、
  横纵顺序与离目标的差距，退出码为 2。
- `--dump-map map.npy` 可导出结果每个像素对应的原图坐标，供复核。

验收测试（保护带阻挡 + 横纵双缩的映射核对）：

```bash
.venv/bin/python tools/test_seam_carve.py
```
