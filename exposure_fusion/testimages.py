"""生成可复现的合成测试图。

场景内容：
  * 静态亮暗阶梯（8 级灰度 + 两个纯色块），用于核对曝光补偿与亮度次序；
  * 一个在 A/B 两张图里位置不同的彩块（模拟掠过的移动物体）；
  * 一块两张图都过曝的高光区、一块两张图都沉底的暗部区；
  * 轻微传感器噪声，避免纯色平坦区域造成阈值退化。

输出：
  test_A.png / test_B.png —— 等尺寸 sRGB PNG
  truth.json —— 各关键区域的像素坐标，供自动化测试与人工核对
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
from PIL import Image

from .imaging import linear_to_srgb, srgb_to_linear

W, H = 480, 360

# 关键区域坐标（x0, y0, x1, y1，半开区间）
WEDGE_RECT = (30, 240, 450, 320)          # 8 级静态阶梯
MOTION_RECT_A = (340, 60, 420, 140)       # 移动物体在 A 中的位置
MOTION_RECT_B = (60, 60, 140, 140)        # 移动物体在 B 中的位置
BOTH_HIGHLIGHT_RECT = (190, 40, 290, 110) # 两张图都过曝（无可靠高光）
PARTIAL_CLIP_RECT = (300, 140, 380, 210)  # A 截断、B 可靠（检验通道保护）
BOTH_SHADOW_RECT = (190, 130, 290, 200)   # 两张都沉底
COLOR_PATCH_RECT = (30, 20, 110, 90)      # 静态彩色块


def _fill_rect(img: np.ndarray, rect: tuple[int, int, int, int], color_srgb: tuple[float, float, float]) -> None:
    x0, y0, x1, y1 = rect
    img[y0:y1, x0:x1] = np.array(color_srgb, dtype=np.float64)


def _render_scene(motion_rect: tuple[int, int, int, int], exposure: float, seed: int) -> np.ndarray:
    """按给定曝光时间渲染一帧（线性光场景 → 曝光积分 → sRGB 编码）。"""
    rng = np.random.default_rng(seed)

    # 场景定义在线性光域：中灰背景
    scene = np.full((H, W, 3), 0.25, dtype=np.float64)

    # 静态 8 级阶梯，线性辐照度从暗到亮
    x0, y0, x1, y1 = WEDGE_RECT
    steps = 8
    step_w = (x1 - x0) // steps
    irrads = np.array([0.01, 0.03, 0.06, 0.12, 0.25, 0.45, 0.75, 1.15])
    for i, e in enumerate(irrads):
        sx0 = x0 + i * step_w
        sx1 = x0 + (i + 1) * step_w if i < steps - 1 else x1
        scene[y0:y1, sx0:sx1] = e

    # 静态彩色块（饱和红，检查通道级处理）
    _fill_rect(scene, COLOR_PATCH_RECT, (0.55, 0.08, 0.10))

    # 两图都缺细节的高光区：场景极亮，任意曝光都全通道截断（无可靠高光）
    _fill_rect(scene, BOTH_HIGHLIGHT_RECT, (20.0, 20.0, 20.0))
    # 单边截断区：长曝光 A 的强通道截断、弱通道仍有效；短曝光 B 三通道可靠。
    # 用来检验“A 已截断的通道不能冲掉 B 对应通道的有效颜色”。
    # 数值按 B 曝光 0.25 标定：B 的三通道线性值均 < 0.5。
    _fill_rect(scene, PARTIAL_CLIP_RECT, (1.9, 1.1, 0.4))
    # 两图都沉底：场景极暗，两张图对应像素都落在噪声底附近
    _fill_rect(scene, BOTH_SHADOW_RECT, (0.0004, 0.0004, 0.0004))

    # 移动物体：高饱和青色块，放在当前帧的位置
    _fill_rect(scene, motion_rect, (0.15, 0.65, 0.60))

    # 曝光积分（线性值 = 辐照度 × 曝光时间）+ 与信号相关的噪声
    linear = scene * exposure
    noise_std = 0.004 + 0.006 * np.sqrt(np.clip(linear, 0, None))
    linear = linear + rng.normal(0.0, 1.0, linear.shape) * noise_std
    linear = np.clip(linear, 0.0, 1.0)

    srgb = linear_to_srgb(linear)
    u8 = np.clip(np.round(srgb * 255.0), 0, 255).astype(np.uint8)
    return u8


def generate(out_dir: str | Path, exposure_a: float = 1.0, exposure_b: float = 0.25) -> dict:
    """生成 A/B 两张测试 PNG 与真值 JSON，返回文件路径字典。"""
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    img_a = _render_scene(MOTION_RECT_A, exposure_a, seed=20261204)
    img_b = _render_scene(MOTION_RECT_B, exposure_b, seed=20261205)

    path_a = out_dir / "test_A.png"
    path_b = out_dir / "test_B.png"
    Image.fromarray(img_a, "RGB").save(path_a, format="PNG")
    Image.fromarray(img_b, "RGB").save(path_b, format="PNG")

    truth = {
        "size": [W, H],
        "exposures": {"A": exposure_a, "B": exposure_b},
        "rects_srgb_xyxy": {
            "wedge": WEDGE_RECT,
            "motion_in_A": MOTION_RECT_A,
            "motion_in_B": MOTION_RECT_B,
            "both_highlight": BOTH_HIGHLIGHT_RECT,
            "partial_clip": PARTIAL_CLIP_RECT,
            "both_shadow": BOTH_SHADOW_RECT,
            "static_color_patch": COLOR_PATCH_RECT,
        },
        "wedge_irradiance_linear": [0.01, 0.03, 0.06, 0.12, 0.25, 0.45, 0.75, 1.15],
        "motion_color_srgb": [0.15, 0.65, 0.60],
        "files": {"A": str(path_a), "B": str(path_b)},
    }
    with open(out_dir / "truth.json", "w", encoding="utf-8") as f:
        json.dump(truth, f, ensure_ascii=False, indent=2)
    return truth
