"""可生成的验证样本：网格样本（彩色）与弱线样本（灰度）。

每个样本同时生成对应的处理配置 JSON，可直接交给 `scanprep process`。
样本布局固定（无随机性，噪声用固定种子），便于测试断言。
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
from PIL import Image


def _illumination(h: int, w: int, dark_corner: bool = False) -> np.ndarray:
    """平滑不均匀照明场 0.55..1.0；dark_corner 时右下额外压暗。"""
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float64)
    field = (
        0.78
        + 0.16 * np.sin(xx / w * np.pi)
        + 0.10 * np.cos(yy / h * np.pi * 1.5)
        - 0.06 * np.sin((xx + yy) / (w + h) * 2 * np.pi)
    )
    if dark_corner:
        d = np.hypot((xx - w) / w, (yy - h) / h)  # 右下角为 0
        field -= 0.35 * np.clip(1 - d / 0.55, 0, 1) ** 2
    return np.clip(field, 0.4, 1.0)


def make_grid_sample(out_dir: str | Path) -> dict:
    """彩色网格样本：不均匀照明 + 网格线 + 红图章 + 照片块 + 淡铅笔线。

    布局（800x600）：
      空白采样区：左上 (20,20,90,60)、右下 (660,500,110,70)
      图章（keep, priority 10）：圆心 (560,150) 半径 60
      照片（keep, priority 0）：(90,360,220,150)，与图章保护框不重叠
      淡线区（faint_line）：(300,80,260,180)，与图章保护框重叠一角
        —— 重叠处按 priority 裁决：图章(10) 胜 淡线区(0)
    """
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    h, w = 600, 800
    rng = np.random.default_rng(20261129)

    illum = _illumination(h, w)
    # 每通道轻微色偏的纸面
    paper = np.stack(
        [illum * 0.98, illum * 0.96, illum * 0.90], axis=-1
    )
    img = paper.copy()

    yy, xx = np.mgrid[0:h, 0:w]

    # 网格线（每 40px，深灰细线）
    grid_line = ((xx % 40) == 0) | ((yy % 40) == 0)
    img[grid_line] = illum[grid_line, None] * np.array([0.45, 0.45, 0.45])

    # 淡铅笔线：淡线区内几条斜线（局部亮度的 0.8）——先画，图章后画压在上面
    faint = np.zeros((h, w), dtype=bool)
    for k in range(4):
        offset = 340 + k * 45
        line = np.abs((xx - yy) - offset) < 1
        faint |= line
    faint_region = (xx >= 300) & (xx < 560) & (yy >= 80) & (yy < 260)
    faint &= faint_region
    img[faint] = illum[faint, None] * np.array([0.80, 0.80, 0.80])

    # 区外也有一条淡线，验证全局校正同样保留淡线（右上空白区，不压任何保护区）
    outside_line = (np.abs(xx - yy - 280) < 1) & (yy > 300) & (yy < 380) & (xx < 660)
    img[outside_line] = illum[outside_line, None] * np.array([0.78, 0.78, 0.78])

    # 红图章：圆环 + 内方块
    seal_c = (150, 560)  # (cy, cx)
    r = np.hypot(yy - seal_c[0], xx - seal_c[1])
    ring = (r >= 48) & (r <= 56)
    inner = (np.abs(yy - seal_c[0]) < 22) & (np.abs(xx - seal_c[1]) < 22) & (
        (np.abs(yy - seal_c[0]) > 16) | (np.abs(xx - seal_c[1]) > 16)
    )
    seal_red = np.array([0.75, 0.10, 0.08])
    img[ring | inner] = seal_red * illum[ring | inner, None] * 1.05

    # 照片块：平滑彩色渐变 + 圆
    px0, py0, pw, ph = 90, 360, 220, 150
    in_photo = (xx >= px0) & (xx < px0 + pw) & (yy >= py0) & (yy < py0 + ph)
    gx = np.clip((xx - px0) / pw, 0, 1)
    gy = np.clip((yy - py0) / ph, 0, 1)
    photo = np.stack(
        [0.25 + 0.5 * gx, 0.55 - 0.3 * gy, 0.65 - 0.4 * gx], axis=-1
    )
    sun = np.hypot(yy - (py0 + 40), xx - (px0 + 160)) < 25
    photo[sun] = np.array([0.95, 0.85, 0.4])
    img[in_photo] = photo[in_photo] * illum[in_photo, None]

    img += rng.normal(0, 0.006, img.shape)
    img = np.clip(img, 0, 1)

    path = out_dir / "grid_sample.png"
    Image.fromarray((img * 255).round().astype(np.uint8), "RGB").save(path)

    config = {
        "input": path.name,
        "output_dir": "out_grid",
        "options": {"tile_size": 64, "feather": 6},
        "blank_samples": [
            {"name": "top_left", "rect": [20, 20, 90, 60]},
            {"name": "bottom_right", "rect": [660, 500, 110, 70]},
        ],
        "protected": [
            {"name": "pencil_area", "type": "faint_line", "rect": [300, 80, 260, 180], "priority": 0},
            {"name": "seal", "type": "stamp", "rect": [490, 80, 140, 140], "priority": 10},
            {"name": "photo", "type": "photo", "rect": [90, 360, 220, 150]},
        ],
    }
    cfg_path = out_dir / "grid_sample.config.json"
    cfg_path.write_text(json.dumps(config, ensure_ascii=False, indent=2), encoding="utf-8")
    return {"image": path, "config": cfg_path}


def make_weakline_sample(out_dir: str | Path) -> dict:
    """灰度弱线样本：不同灰度细线跨越保护区边缘，右下角过暗且无空白依据。"""
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    h, w = 400, 600
    rng = np.random.default_rng(7)

    illum = _illumination(h, w, dark_corner=True)
    img = illum.copy()

    yy, xx = np.mgrid[0:h, 0:w]

    # 三条不同深度的水平弱线，横穿 keep 保护区边界
    for i, depth in enumerate((0.92, 0.85, 0.75)):
        y = 90 + i * 60
        img[y : y + 1, 80:520] = illum[y : y + 1, 80:520] * depth

    # keep 保护区：一块"照片"
    keep_rect = (250, 60, 140, 180)  # x, y, w, h
    kx, ky, kw, kh = keep_rect
    in_keep = (xx >= kx) & (xx < kx + kw) & (yy >= ky) & (yy < ky + kh)
    tex = 0.5 + 0.3 * np.sin(xx / 9.0) * np.cos(yy / 7.0)
    img[in_keep] = tex[in_keep] * illum[in_keep]

    img += rng.normal(0, 0.005, img.shape)
    img = np.clip(img, 0, 1)

    path = out_dir / "weakline_sample.png"
    Image.fromarray((img * 255).round().astype(np.uint8), "L").save(path)

    config = {
        "input": path.name,
        "output_dir": "out_weakline",
        "options": {"tile_size": 48, "feather": 5, "reference_radius": 180},
        "blank_samples": [
            {"name": "top_left", "rect": [15, 15, 70, 50]},
        ],
        "protected": [
            {"name": "photo", "type": "keep", "rect": list(keep_rect)},
        ],
    }
    cfg_path = out_dir / "weakline_sample.config.json"
    cfg_path.write_text(json.dumps(config, ensure_ascii=False, indent=2), encoding="utf-8")
    return {"image": path, "config": cfg_path}


def make_all(out_dir: str | Path) -> dict:
    out = {
        "grid": make_grid_sample(out_dir),
        "weakline": make_weakline_sample(out_dir),
    }
    return out
