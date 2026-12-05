#!/usr/bin/env python3
"""生成端到端演示用的织物扫描样例。

产物（默认 fixtures/）：
- fabric/source.png     未受损参考：两块调子（左深右浅）+ 笔直竖直分区线 + 斜向织纹
- fabric/damaged.png    同样画面，画上几道细划痕
- fabric/mask.png       与划痕同坐标的二值待补遮罩（含触边、跨分区、多个不连通域）
- fabric/refs.json      两块干净纹理参考框（深调 / 浅调各一）
- fabric/meta.json      生成参数真值（分区线、织纹方向/周期、划痕），供核对脚本使用
- scarce/               “可用区域不足”边界用例：已知区只剩 8px 窄条

用法：
    .venv/bin/python tools/make_fixture.py [--outdir fixtures] [--seed 20261206]
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

import numpy as np
from PIL import Image


def weave_field(h: int, w: int, phi_deg: float, period: float, rng: np.random.Generator,
                contrast: float = 1.0) -> np.ndarray:
    """返回 (H,W) 的织纹亮度调制场（约 -1..1），棱线方向角 phi_deg。"""
    phi = math.radians(phi_deg)
    nx, ny = -math.sin(phi), math.cos(phi)   # 棱线法线
    dx, dy = math.cos(phi), math.sin(phi)    # 沿棱线方向
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    q = xx * nx + yy * ny                    # 沿法线相位坐标
    t = xx * dx + yy * dy                    # 沿棱线坐标
    phase = 2.0 * math.pi * q / period
    ribs = np.sin(phase)
    fine = np.sin(2.0 * phase + 0.7) * 0.35
    cross = np.sin(2.0 * math.pi * t / (period * 0.78))
    # 经纬交织的明暗交替
    over_under = 0.5 + 0.5 * np.sin(phase) * cross
    field = 0.62 * ribs + 0.22 * fine + 0.16 * cross * (0.5 + 0.5 * ribs)
    field *= 0.75 + 0.5 * over_under
    grain = rng.normal(0.0, 0.05, size=(h, w)).astype(np.float32)
    return np.clip((field + grain) * contrast, -1.4, 1.4)


def render_fabric(h: int, w: int, dark_rgb, light_rgb, line_x: int,
                  phi_deg: float, period: float, seed: int,
                  two_zones: bool = True) -> np.ndarray:
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    img = np.zeros((h, w, 3), dtype=np.float32)
    if two_zones:
        left = xx < line_x
        base = np.where(left[..., None], np.array(dark_rgb, np.float32),
                        np.array(light_rgb, np.float32))
        zone_contrast = np.where(left, 1.05, 0.9)
    else:
        base = np.broadcast_to(np.array(dark_rgb, np.float32), (h, w, 3)).copy()
        zone_contrast = np.ones((h, w), np.float32)

    # 缓慢的照度变化（模拟扫描不均）
    shade = (1.0
             + 0.05 * np.sin(yy / 130.0 + xx / 210.0)
             + 0.03 * np.sin(xx / 57.0 + yy / 90.0))
    vignette = 1.0 - 0.07 * ((xx - w / 2) / (w / 2)) ** 2 - 0.05 * ((yy - h / 2) / (h / 2)) ** 2
    img[:] = base * (shade * vignette)[..., None]

    # 斜向织纹（两区同方向、同尺度，对比略有差别）
    wf = weave_field(h, w, phi_deg, period, rng, contrast=1.0)
    amp = 11.0 * zone_contrast
    for c in range(3):
        img[..., c] += wf * amp * (0.9 + 0.08 * c)
    # 细颗粒
    img += rng.normal(0.0, 1.6, size=(h, w, 3)).astype(np.float32)

    if two_zones:
        # 笔直分区线：硬分界 + 一道深色缝 + 一侧高光
        seam = np.exp(-((xx - line_x) / 1.5) ** 2)
        highlight = np.exp(-((xx - (line_x + 2.6)) / 0.9) ** 2)
        img *= (1.0 - 0.42 * seam[..., None])
        img += (16.0 * highlight)[..., None]
    return np.clip(img, 0, 255).astype(np.uint8)


def raster_strokes(h: int, w: int, strokes: list[dict]) -> np.ndarray:
    """把线段光栅化为覆盖率场（带约 1px 抗锯齿）。"""
    cov = np.zeros((h, w), dtype=np.float32)
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    for st in strokes:
        (x0, y0), (x1, y1) = st["p0"], st["p1"]
        width = float(st["w"])
        vx, vy = x1 - x0, y1 - y0
        l2 = vx * vx + vy * vy
        t = np.clip(((xx - x0) * vx + (yy - y0) * vy) / max(l2, 1e-9), 0.0, 1.0)
        dist = np.hypot(xx - (x0 + t * vx), yy - (y0 + t * vy))
        c = np.clip(width / 2.0 + 0.6 - dist, 0.0, 1.0)
        cov = np.maximum(cov, c)
    return cov


def paint_scratches(source: np.ndarray, cov: np.ndarray, color=(230, 228, 222),
                    alpha: float = 0.96) -> np.ndarray:
    out = source.astype(np.float32).copy()
    a = (cov * alpha)[..., None]
    out = out * (1.0 - a) + np.array(color, np.float32) * a
    return np.clip(out, 0, 255).astype(np.uint8)


def save_png(path: Path, arr: np.ndarray, mode: str = "RGB") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(np.ascontiguousarray(arr), mode=mode).save(path)


def build_fabric(out: Path, seed: int) -> dict:
    w, h = 720, 520
    line_x = 384
    phi, period = 35.0, 7.0
    dark = (52, 66, 92)
    light = (178, 162, 128)
    source = render_fabric(h, w, dark, light, line_x, phi, period, seed)

    strokes = [
        {"name": "s1_edge_vertical", "p0": (122, -8), "p1": (150, 528), "w": 3},
        {"name": "s2_cross_boundary", "p0": (298, 118), "p1": (522, 302), "w": 2},
        {"name": "s3_light_horizontal", "p0": (468, 82), "p1": (642, 96), "w": 2},
        {"name": "s4_dark_diagonal", "p0": (58, 402), "p1": (362, 330), "w": 2},
        {"name": "s5_right_edge", "p0": (600, 472), "p1": (728, 418), "w": 3},
    ]
    cov = raster_strokes(h, w, strokes)
    mask = cov > 0.0
    damaged = paint_scratches(source, cov)

    save_png(out / "source.png", source)
    save_png(out / "damaged.png", damaged)
    save_png(out / "mask.png", (mask.astype(np.uint8) * 255), mode="L")

    refs = [
        {"index": 0, "box": [20, 210, 104, 104], "zone": "dark"},
        {"index": 1, "box": [556, 176, 124, 124], "zone": "light"},
    ]
    (out / "refs.json").write_text(json.dumps({"refs": refs}, ensure_ascii=False, indent=2),
                                   encoding="utf-8")
    meta = {
        "width": w, "height": h, "seed": seed,
        "partition": {"line_x": line_x, "angle_deg": 90.0,
                      "left_zone": "dark", "right_zone": "light"},
        "weave": {"direction_deg": phi, "period_px": period,
                  "normal_xy": [-math.sin(math.radians(phi)), math.cos(math.radians(phi))]},
        "zone_colors": {"dark": list(dark), "light": list(light)},
        "strokes": strokes,
        "mask_pixels": int(mask.sum()),
    }
    (out / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    return meta


def build_scarce(out: Path, seed: int) -> None:
    w, h = 128, 96
    source = render_fabric(h, w, (96, 84, 70), (96, 84, 70), 0, 35.0, 10.0,
                           seed + 1, two_zones=False)
    mask = np.zeros((h, w), dtype=bool)
    mask[:, 8:] = True  # 只剩左侧 8px 已知条带，放不下 15px 完整块
    damaged = source.copy()
    damaged[mask] = (150, 142, 124)
    save_png(out / "source.png", source)
    save_png(out / "damaged.png", damaged)
    save_png(out / "mask.png", (mask.astype(np.uint8) * 255), mode="L")
    (out / "meta.json").write_text(json.dumps(
        {"width": w, "height": h, "known_strip_width": 8,
         "note": "已知区域仅 8px 宽，patch=15 时无完整源块，应全部输出为未补遮罩"},
        ensure_ascii=False, indent=2), encoding="utf-8")


def main() -> int:
    ap = argparse.ArgumentParser(description="生成织物补图演示样例")
    ap.add_argument("--outdir", type=Path, default=Path("fixtures"))
    ap.add_argument("--seed", type=int, default=20261206)
    ap.add_argument("--no-scarce", action="store_true")
    args = ap.parse_args()

    fab = args.outdir / "fabric"
    meta = build_fabric(fab, args.seed)
    print(f"[make-fixture] {fab}: source/damaged/mask + refs.json + meta.json; "
          f"mask_pixels={meta['mask_pixels']}")
    if not args.no_scarce:
        scarce = args.outdir / "scarce"
        build_scarce(scarce, args.seed)
        print(f"[make-fixture] {scarce}: 可用区域不足用例")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
