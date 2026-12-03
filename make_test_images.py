#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
make_test_images.py — 生成 exposure_fuse.py 的测试图

场景内容（线性光场景，两次"拍摄"只有移动色块位置不同）：
  - 顶部：12 级亮暗阶梯（辐射亮度对数等距，两端在两种曝光下都会失效）
  - 中部：6 个静态饱和色块
  - 下部：一个红色移动色块（A 图在左，B 图在右）
  - 右下：极亮白色块（两种曝光下都溢出）
  - 左下：极暗色块（两种曝光下都缺失）

输出 image_a.png（快曝光）与 image_b.png（慢曝光），并打印建议的融合命令。
"""

import argparse
import os

import numpy as np
from PIL import Image


def linear_to_srgb(v):
    v = np.clip(v, 0.0, 1.0)
    return np.where(v <= 0.0031308, v * 12.92,
                    1.055 * np.power(np.maximum(v, 1e-12), 1.0 / 2.4) - 0.055)


def build_scene(w, h, block_x):
    """构造线性辐射亮度场景，移动红块放在 block_x。"""
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float64)
    scene = np.zeros((h, w, 3), dtype=np.float64)

    # 背景：柔和渐变
    bg = (0.03 + 0.09 * yy / h) * (0.9 + 0.2 * xx / w)
    scene[..., 0] = bg
    scene[..., 1] = bg * 0.95
    scene[..., 2] = bg * 1.05

    # 顶部：12 级亮暗阶梯（对数等距，两端在两种曝光下都失效）
    n_steps = 12
    levels = np.logspace(-4, np.log10(20.0), n_steps)
    step_w = w // n_steps
    for i, lev in enumerate(levels):
        x0, x1 = i * step_w, (i + 1) * step_w if i < n_steps - 1 else w
        scene[16:80, x0 + 4:x1 - 4] = lev

    # 中部：静态饱和色块
    colors = [
        (0.45, 0.05, 0.05), (0.05, 0.40, 0.08), (0.06, 0.10, 0.50),
        (0.40, 0.35, 0.05), (0.05, 0.35, 0.40), (0.35, 0.08, 0.40),
    ]
    bw = w // (len(colors) + 1)
    for i, c in enumerate(colors):
        x0 = bw // 2 + i * bw
        scene[110:180, x0:x0 + bw // 2] = c

    # 移动色块：红色双格（便于肉眼确认位置）
    by0, by1, bs = 220, 300, 70
    scene[by0:by1, block_x:block_x + bs // 2] = (0.55, 0.06, 0.05)
    scene[by0:by1, block_x + bs // 2:block_x + bs] = (0.35, 0.04, 0.12)

    # 右下：极亮白色块（两种曝光都溢出）
    scene[230:290, w - 90:w - 30] = 30.0
    # 左下：极暗色块（两种曝光都缺失）
    scene[320:370, 30:90] = 5e-5

    return scene


def expose(scene, t, seed):
    """线性场景 × 曝光时间 -> 裁剪 -> 加噪 -> sRGB 8bit。"""
    rng = np.random.default_rng(seed)
    lin = scene * t
    lin += rng.normal(0.0, 8e-4, size=lin.shape)
    srgb = linear_to_srgb(lin)
    return Image.fromarray((srgb * 255.0 + 0.5).astype(np.uint8))


def main():
    p = argparse.ArgumentParser(description="生成双曝光融合测试图")
    p.add_argument("--outdir", default="test_images")
    p.add_argument("--width", type=int, default=640)
    p.add_argument("--height", type=int, default=400)
    p.add_argument("--t-fast", type=float, default=0.125, help="A 图（快）曝光时间")
    p.add_argument("--t-slow", type=float, default=1.0, help="B 图（慢）曝光时间")
    args = p.parse_args()

    os.makedirs(args.outdir, exist_ok=True)
    w, h = args.width, args.height
    block_x_a, block_x_b = 100, 420

    scene_a = build_scene(w, h, block_x_a)
    scene_b = build_scene(w, h, block_x_b)

    path_a = os.path.join(args.outdir, "image_a.png")
    path_b = os.path.join(args.outdir, "image_b.png")
    expose(scene_a, args.t_fast, seed=1).save(path_a)
    expose(scene_b, args.t_slow, seed=2).save(path_b)

    print(f"已生成：{path_a}（曝光 {args.t_fast}，红块在 x={block_x_a}）")
    print(f"已生成：{path_b}（曝光 {args.t_slow}，红块在 x={block_x_b}）")
    print()
    print("建议的融合命令：")
    print(f"  python3 exposure_fuse.py {path_a} {path_b} \\")
    print(f"      --time-a {args.t_fast} --time-b {args.t_slow} --ref a \\")
    print(f"      --out fused_ref-a.png --map regions_ref-a.png "
          f"--report report_ref-a.txt")


if __name__ == "__main__":
    main()
