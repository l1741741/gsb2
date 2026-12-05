#!/usr/bin/env python3
"""make_sample.py — 生成可重建的测试组合图与遮罩。

组合图（RGBA，480x300，固定随机种子，可完全重建）：
- 水平渐变背景（低能量，天然适合裁切）；
- 若干高对比直线（竖线/横线/斜线，模拟人物与标题等要保住的结构）；
- 左右各一条透明边，透明区填了随机隐藏颜色——用来验证隐藏颜色
  不影响选路、透明边被优先移除。

输出到 out/：
    sample.png          组合图
    mask_protect.png    保护遮罩（中央结构区）
    mask_remove.png     优先移除遮罩（渐变空旷区）
    mask_band.png       横贯全高的保护带（测试“被挡住”用）
"""

import os

import numpy as np
from PIL import Image

W, H = 480, 300
EDGE = 40          # 两侧透明边宽度
SEED = 20261206


def build(out_dir: str) -> dict[str, str]:
    rng = np.random.default_rng(SEED)
    img = np.zeros((H, W, 4), dtype=np.uint8)

    # 渐变背景：蓝 → 橙，随 x 线性过渡。
    t = np.linspace(0, 1, W, dtype=np.float64)
    top = np.array([40, 90, 200])
    bottom = np.array([240, 150, 60])
    grad = (top[None, :] * (1 - t[:, None]) + bottom[None, :] * t[:, None])
    img[:, :, :3] = np.broadcast_to(grad[None, :, :], (H, W, 3)).astype(np.uint8)
    img[:, :, 3] = 255

    # 高对比直线（要保住的“内容”）。
    img[:, 150:154, :3] = 255            # 竖线
    img[70:74, 120:360, :3] = 20         # 横线
    for i in range(120):                 # 斜线
        y, x = 100 + i, 240 + i
        if 0 <= y < H and 0 <= x < W:
            img[y, x, :3] = 255

    # 透明边：alpha=0，但塞进随机隐藏颜色（正常渲染不可见）。
    hidden = rng.integers(0, 256, size=(H, EDGE, 3), dtype=np.uint8)
    img[:, :EDGE, :3] = hidden
    img[:, :EDGE, 3] = 0
    img[:, W - EDGE:, :3] = hidden[:, ::-1]
    img[:, W - EDGE:, 3] = 0

    # 保护遮罩：包住竖线与斜线主体的中央矩形。
    protect = np.zeros((H, W), dtype=np.uint8)
    protect[90:260, 140:380] = 255

    # 优先移除遮罩：右侧一条空旷渐变区，下角与保护矩形重叠
    # （y 90-120 × x 370-380，共 300 px），用来验证冲突按保护处理。
    remove = np.zeros((H, W), dtype=np.uint8)
    remove[20:120, 370:470] = 255

    # 横贯全宽的水平保护带（测试“目标被保护带挡住”：任何竖直路径都
    # 必须穿过它，因此宽度方向一列也删不掉）。
    band = np.zeros((H, W), dtype=np.uint8)
    band[130:154, :] = 255

    os.makedirs(out_dir, exist_ok=True)
    paths = {}
    for name, arr, mode in (
        ("sample.png", img, "RGBA"),
        ("mask_protect.png", protect, "L"),
        ("mask_remove.png", remove, "L"),
        ("mask_band.png", band, "L"),
    ):
        p = os.path.join(out_dir, name)
        Image.fromarray(arr, mode).save(p)
        paths[name] = p
    return paths


if __name__ == "__main__":
    for p in build(os.path.join(os.path.dirname(__file__), "..", "out")).values():
        print("written:", p)
