"""可复现样张生成器。

生成一张带以下特征的 RGB PNG, 所有特征位置同时写入 boxes JSON,
供测试按给定坐标逐项核验:
  - 纸暗角 (二次曲面亮度衰减, 边缘偏暗, 带轻微通道偏色)
  - 红笔 / 蓝笔原始笔迹, 含一处红蓝交叉 (交叉点坐标固定)
  - 一块擦成灰黑的中性区域 (与任何一种参考墨色都不吻合 -> 存疑)
  - 一处反光过曝白斑 (反射率被推向 1 -> 存疑)
  - 三个纸色参考框、单独红墨框、单独蓝墨框 (均不压特征区域)

所有几何量一律使用像素坐标, 与输出 PNG 的像素索引一一对应。
"""

from __future__ import annotations

import json

import numpy as np

from .boxes import validate_box

# 固定的"满浓度"墨吸收向量 (log 空间), 与真实彩笔的光谱行为一致:
# 红墨主要吸收绿/蓝通道, 蓝墨主要吸收红/绿通道。
K_RED = np.array([0.06, 0.78, 0.88], dtype=np.float32)
K_BLUE = np.array([0.82, 0.55, 0.12], dtype=np.float32)
# 灰黑擦痕: 三通道近中性的重吸收
K_SMUDGE = np.array([1.15, 1.12, 1.10], dtype=np.float32)

PAPER_BASE = np.array([232.0, 226.0, 214.0], dtype=np.float32) / 255.0


def _line_concentration(grid_x, grid_y, p0, p1, half_width):
    """线段的浓度场 (像素坐标): 中心线浓度 1, 边缘线性衰减到 0。"""
    x0, y0 = p0
    x1, y1 = p1
    vx, vy = x1 - x0, y1 - y0
    length2 = vx * vx + vy * vy
    t = np.clip(
        ((grid_x - x0) * vx + (grid_y - y0) * vy) / length2, 0.0, 1.0
    )
    proj_x = x0 + t * vx
    proj_y = y0 + t * vy
    dist = np.sqrt((grid_x - proj_x) ** 2 + (grid_y - proj_y) ** 2)
    return np.clip(1.0 - dist / half_width, 0.0, 1.0).astype(np.float32)


def _ellipse_concentration(grid_x, grid_y, cx, cy, rx, ry):
    q = ((grid_x - cx) / rx) ** 2 + ((grid_y - cy) / ry) ** 2
    return np.clip(1.0 - q, 0.0, 1.0).astype(np.float32)


def build_sample(width: int = 640, height: int = 480, seed: int = 20240817):
    """构造 (rgb01, features)。rgb01 为 float32 HxWx3, 范围 0-1。"""
    rng = np.random.default_rng(seed)
    xs = np.arange(width, dtype=np.float32)
    ys = np.arange(height, dtype=np.float32)
    gx, gy = np.meshgrid(xs, ys)
    # 归一化径向坐标, 只用于暗角
    nx = (gx - width / 2.0) / (width / 2.0)
    ny = (gy - height / 2.0) / (height / 2.0)

    # ---- 纸暗角: 角落最多暗约 22%, 再叠加轻微通道偏色 ----
    radial = (nx * nx + ny * ny) / 2.0
    vignette = 1.0 - 0.22 * radial
    tint = np.stack(
        [
            np.ones_like(vignette),
            1.0 - 0.03 * radial,
            1.0 - 0.06 * radial,
        ],
        axis=-1,
    ).astype(np.float32)
    paper = PAPER_BASE[None, None, :] * vignette[..., None] * tint

    # ---- 笔迹布局 (坐标即测试用的给定坐标) ----
    crossing = (320, 230)
    red_h = ((90, 230), (550, 230))          # 红横线, 穿过交叉点
    blue_v = ((320, 80), (320, 400))         # 蓝竖线, 穿过交叉点
    red_diag = ((120, 360), (260, 150))      # 仅红
    blue_diag = ((470, 90), (590, 200))      # 仅蓝 (避开下方反光白斑)

    c_red = (
        0.85 * _line_concentration(gx, gy, red_h[0], red_h[1], 5.0)
        + 0.80 * _line_concentration(gx, gy, red_diag[0], red_diag[1], 4.0)
    )
    c_blue = (
        0.85 * _line_concentration(gx, gy, blue_v[0], blue_v[1], 5.0)
        + 0.80 * _line_concentration(gx, gy, blue_diag[0], blue_diag[1], 4.0)
    )

    # ---- 灰黑擦痕: 中性吸收, 浓度不均匀 (擦过的效果) ----
    smudge_c, smudge_cy, smudge_rx, smudge_ry = 150, 410, 70, 34
    c_smudge = 0.85 * _ellipse_concentration(
        gx, gy, smudge_c, smudge_cy, smudge_rx, smudge_ry
    )
    # 让擦痕内部深浅不一
    c_smudge *= 0.7 + 0.3 * np.cos(3.0 * nx + 2.0 * ny)

    # ---- 在吸收空间叠加所有沉积, 转回反射率 ----
    absorb = (
        c_red[..., None] * K_RED
        + c_blue[..., None] * K_BLUE
        + c_smudge[..., None] * K_SMUDGE
    )
    rgb = paper * np.exp(-absorb)

    # ---- 反光过曝: 高斯式白斑, 把反射率推向 1 ----
    glare_c, glare_cy, glare_r = 470, 250, 30
    d2 = (gx - glare_c) ** 2 + (gy - glare_cy) ** 2
    glare = 0.45 * np.exp(-d2 / (2.0 * glare_r ** 2))
    rgb = np.clip(rgb + glare[..., None], 0.0, 1.0)

    # ---- 传感器噪声 (轻微, 确定性) ----
    rgb = np.clip(rgb + rng.normal(0.0, 0.006, rgb.shape).astype(np.float32),
                  0.0, 1.0)

    features = {
        "crossing": crossing,
        # 均为对应斜线中心附近的纯单色点 (已避开交叉与反光)
        "red_only_point": (180, 270),
        "blue_only_point": (530, 145),
        "paper_point": (60, 60),
        "smudge": {"center": (smudge_c, smudge_cy),
                   "radii": [smudge_rx, smudge_ry]},
        "glare": {"center": (glare_c, glare_cy), "radius": glare_r},
        "strokes": {
            "red_horizontal": [list(red_h[0]), list(red_h[1])],
            "blue_vertical": [list(blue_v[0]), list(blue_v[1])],
            "red_diagonal": [list(red_diag[0]), list(red_diag[1])],
            "blue_diagonal": [list(blue_diag[0]), list(blue_diag[1])],
        },
    }
    return rgb.astype(np.float32), features


def default_boxes(width: int, height: int) -> dict:
    """与 build_sample 默认布局匹配的参考框 (全部避开笔迹 / 擦痕 / 反光)。"""
    boxes = {
        "paper_boxes": [
            [40, 30, 100, 70],
            [250, 30, 310, 70],
            [540, 380, 610, 440],
        ],
        # 红横线在 y=230 的纯红段 (远离 x=320 的交叉点)
        "red_box": [150, 224, 200, 236],
        # 蓝竖线在 x=320 的纯蓝段 (远离 y=230 的交叉点)
        "blue_box": [314, 110, 326, 160],
    }
    for b in boxes["paper_boxes"]:
        validate_box(tuple(b), width, height, "纸色")
    validate_box(tuple(boxes["red_box"]), width, height, "红墨")
    validate_box(tuple(boxes["blue_box"]), width, height, "蓝墨")
    return boxes


def write_sample(out_png: str, out_json: str,
                 width: int = 640, height: int = 480, seed: int = 20240817):
    """生成样张 PNG + 含参考框与特征坐标的 JSON。"""
    from PIL import Image

    rgb01, features = build_sample(width, height, seed)
    rgb_u8 = (rgb01 * 255.0 + 0.5).astype(np.uint8)
    Image.fromarray(rgb_u8, mode="RGB").save(out_png)

    payload = {
        "image": out_png,
        "seed": seed,
        "size": [width, height],
        "boxes": default_boxes(width, height),
        "features": features,
    }
    with open(out_json, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)
    return payload
