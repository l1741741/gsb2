"""生成质检台演示用的合成小图（纯标准库）。

每个场景产出同尺寸的 gray.png（染色试片照片风格灰度）与 mask.png（二值前景），
以及 truth.json（几何真值，供测试与对照）。

场景：
- double_touch      双粒相接（等大、适度重叠）
- triple_touch      三粒相接（链式）
- unequal_sizes     不等大小双粒相接
- top_truncated     顶部被贴图边截断的颗粒 + 相接同伴 + 两个独立正常粒
- holed_ring        单个带孔的正常样本（环形，孔洞不算前景）

渲染采用 SS 倍超采样覆盖 + 确定性 LCG 噪声，结果逐次运行一致。
"""

from __future__ import annotations

import json
import math
import os
from dataclasses import dataclass, asdict
from typing import Dict, List, Optional, Sequence, Tuple

from .pngcodec import write_gray8

W, H = 480, 360


@dataclass
class Shape:
    cx: float
    cy: float
    r: float
    gray: int = 150
    hole_r: float = 0.0
    name: str = ""


SCENARIOS: Dict[str, Dict] = {
    "double_touch": {
        "title": "双粒相接（等大）",
        "description": "两个半径 60 的等大颗粒中心距 110，重叠约 10px，常被误算为一个。",
        "width": W, "height": H,
        "background_gray": 238,
        "shapes": [
            Shape(185, 180, 60, gray=150, name="left"),
            Shape(295, 180, 60, gray=142, name="right"),
        ],
        "expected_particles": 2,
        "notes": ["两圆重叠形成单一连通区，需要两个种子分水。"],
    },
    "triple_touch": {
        "title": "三粒相接（链式）",
        "description": "三个半径 60 的颗粒呈链状相接，相邻中心距约 114。",
        "width": W, "height": H,
        "background_gray": 236,
        "shapes": [
            Shape(150, 215, 60, gray=150, name="left"),
            Shape(240, 145, 60, gray=140, name="middle"),
            Shape(330, 215, 60, gray=158, name="right"),
        ],
        "expected_particles": 3,
        "notes": ["三个峰簇对应三个种子；中间粒与两侧各有一个鞍部。"],
    },
    "unequal_sizes": {
        "title": "不等大小双粒相接",
        "description": "半径 62 的大粒与半径 42 的小粒相接，面积/等效直径差异明显。",
        "width": W, "height": H,
        "background_gray": 239,
        "shapes": [
            Shape(158, 185, 62, gray=148, name="big"),
            Shape(258, 185, 42, gray=162, name="small"),
        ],
        "expected_particles": 2,
        "notes": ["CSV 中两行面积与等效直径应显著不同。"],
    },
    "top_truncated": {
        "title": "顶部截断 + 正常粒",
        "description": "半径 82 的颗粒中心位于 y=22，顶部被图像边截断并与下方半径 52 的颗粒相接；另有两个独立正常粒。",
        "width": W, "height": H,
        "background_gray": 237,
        "shapes": [
            Shape(250, 22, 82, gray=150, name="truncated_top"),
            Shape(250, 154, 52, gray=145, name="lower_companion"),
            Shape(110, 250, 46, gray=155, name="normal_left"),
            Shape(385, 260, 40, gray=160, name="normal_right"),
        ],
        "expected_particles": 4,
        "notes": ["顶部截断颗粒的区域 touches_border=true / truncated=true，需在报告中单独提示。"],
    },
    "holed_ring": {
        "title": "单个带孔正常样本",
        "description": "外半径 72、内孔半径 26 的环形颗粒；孔洞是背景，不得计入前景面积。",
        "width": W, "height": H,
        "background_gray": 238,
        "shapes": [
            Shape(240, 180, 72, gray=150, hole_r=26, name="ring"),
        ],
        "expected_particles": 1,
        "notes": ["遮罩面积应为 π(72²-26²)；标签图中孔洞保持 0；自动种子应只产一个。"],
    },
}


def _lcg(seed: int) -> int:
    state = seed & 0xFFFFFFFF
    state = (state * 1664525 + 1013904223) & 0xFFFFFFFF
    return state


def _shape_value(shapes: Sequence[Shape], x: float, y: float) -> Optional[Tuple[Shape, float]]:
    """返回覆盖该点的（最上层/第一个）形状及其径向明暗系数。"""
    for s in shapes:
        dx = x - s.cx
        dy = y - s.cy
        d2 = dx * dx + dy * dy
        if d2 <= s.r * s.r:
            if s.hole_r > 0 and d2 < s.hole_r * s.hole_r:
                continue
            # 径向明暗：中心略深、边缘略浅（染色不均）
            t = math.sqrt(d2) / s.r
            shade = 1.0 - 0.18 * t * t
            return s, shade
    return None


def render_scenario(key: str, ss: int = 4) -> Tuple[bytearray, bytearray]:
    spec = SCENARIOS[key]
    w, h = spec["width"], spec["height"]
    shapes: List[Shape] = spec["shapes"]
    bg = spec["background_gray"]
    gray = bytearray(w * h)
    mask = bytearray(w * h)
    noise_state = 0x12345678 ^ (sum(ord(c) for c in key) * 2654435761 & 0xFFFFFFFF)
    sub = 1.0 / ss
    for py in range(h):
        for px in range(w):
            cov = 0
            gsum = 0.0
            for sy in range(ss):
                yy = py + (sy + 0.5) * sub
                for sx in range(ss):
                    xx = px + (sx + 0.5) * sub
                    hit = _shape_value(shapes, xx, yy)
                    noise_state = _lcg(noise_state)
                    nz = ((noise_state >> 8) % 13) - 6
                    if hit is not None:
                        cov += 1
                        s, shade = hit
                        gsum += max(0, min(255, s.gray * shade + nz))
                    else:
                        # 背景轻微渐变 + 噪声
                        grad = 6 * ((px / w) - 0.5) + 4 * ((py / h) - 0.5)
                        gsum += max(0, min(255, bg + grad + nz * 0.6))
            n = ss * ss
            coverage = cov / n
            gray[py * w + px] = int(round(gsum / n))
            mask[py * w + px] = 255 if coverage >= 0.5 else 0
    return gray, mask


def generate_samples(out_dir: str, ss: int = 4) -> List[str]:
    os.makedirs(out_dir, exist_ok=True)
    written: List[str] = []
    manifest = {"format": "grainmeter-samples/1", "scenarios": []}
    for key, spec in SCENARIOS.items():
        d = os.path.join(out_dir, key)
        os.makedirs(d, exist_ok=True)
        gray, mask = render_scenario(key, ss=ss)
        write_gray8(os.path.join(d, "gray.png"), spec["width"], spec["height"], gray,
                    text={"grainmeter-sample": key})
        write_gray8(os.path.join(d, "mask.png"), spec["width"], spec["height"], mask,
                    text={"grainmeter-sample": key, "kind": "binary-foreground"})
        truth = {
            "scenario": key,
            "title": spec["title"],
            "description": spec["description"],
            "width": spec["width"],
            "height": spec["height"],
            "expected_particles": spec["expected_particles"],
            "notes": spec["notes"],
            "shapes": [asdict(s) for s in spec["shapes"]],
            "mask_foreground_px_approx": _approx_mask_area(spec["shapes"]),
        }
        with open(os.path.join(d, "truth.json"), "w", encoding="utf-8") as f:
            json.dump(truth, f, ensure_ascii=False, indent=2)
        manifest["scenarios"].append({
            "id": key, "title": spec["title"], "dir": key,
            "expected_particles": spec["expected_particles"],
        })
        written.append(d)
    with open(os.path.join(out_dir, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    return written


def _approx_mask_area(shapes: Sequence[Shape]) -> int:
    """几何近似前景面积（未计重叠/截断），仅作文档参考。"""
    total = 0.0
    for s in shapes:
        area = 3.141592653589793 * s.r * s.r
        if s.hole_r > 0:
            area -= 3.141592653589793 * s.hole_r * s.hole_r
        total += area
    return int(round(total))
