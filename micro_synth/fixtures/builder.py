"""夹具生成：已知细条真值 + 半像素相位点采样。

真值场景定义在 2H×2W 的输出网格上（坐标即输出像素 (R, C)），包含：
- 背景 30；
- 两条宽 1 个输出格的竖直细条（亮度 220），列 C=6 与 C=15（后者仅
  在宽度足够时出现），贯穿全高；
- 两条宽 1 个输出格的水平细条（亮度 200），行 R=5 与 R=16（后者仅
  在高度足够时出现），贯穿全宽；
- 一个 4×4 输出格的小方块（亮度 160），位于 (R=18, C=20) 附近，
  空间不足时自动省略；交叉处取较高亮度（可叠加的线性场景取最大）。

输入图由真值做**点采样**得到：图像 i 的像素 (r,c) 中心位于场景
(c+dx, r+dy)，对应输出格 (2r+2dy, 2c+2dx)，因此相位 (qx,qy) 的
输入像素严格等于真值网格 (2r+qy, 2c+qx)。这样完整四相位下，每个
输出格恰好有一个与真值相等的直接样本，恢复可以逐格严格断言。

三套变体：
- full:        四相位 (0,0)/(0.5,0)/(0,0.5)/(0.5,0.5) + 重复 (0,0) 图
- missing_v:   去掉两张 qy=1 相位（无竖直半像素相位），并带 ROI，
               用于核对竖直方向插值标记与 ROI 外不当黑样本问题
- local_error: 同 full 的五张图，重复 (0,0) 图的局部小块被改成错误
               亮度，用于核对阈值降权/存疑标记与分歧报告
"""

from __future__ import annotations

import os
from typing import Callable, Dict, List, Tuple

from .. import geometry

GROUND_BG = 30
GROUND_BAR = 220       # 竖直细条
GROUND_HBAR = 200      # 水平细条
GROUND_BLOCK = 160     # 小方块

#: 夹具固定几何（输出网格坐标）；空间不足的条目自动省略
V_BAR_COLS = (6, 15)
H_BAR_ROWS = (5, 16)
BLOCK_R0, BLOCK_C0, BLOCK_SIZE = 18, 20, 4
#: local_error 变体的错误补丁（输出网格坐标，半开区间）
ERROR_R0, ERROR_R1, ERROR_C0, ERROR_C1 = 9, 12, 9, 13
ERROR_DELTA = 120      # 错误像素相对真值的增量
#: missing_v 变体的 ROI（自身像素索引，半开区间）
MISSING_V_ROI = {"r0": 1, "r1": None, "c0": 1, "c1": None}  # None 在运行期填 H/W

PHASES = [
    # name, dx, dy
    ("p00", 0.0, 0.0),
    ("p10", 0.5, 0.0),
    ("p01", 0.0, 0.5),
    ("p11", 0.5, 0.5),
]
DUPLICATE_NAME = "p00_dup"


def ground_truth_2x(H: int, W: int) -> Tuple[List[List[int]], int, int]:
    """生成 2H×2W 输出网格上的已知真值场景。"""
    OH, OW = geometry.SCALE * H, geometry.SCALE * W
    grid = [[GROUND_BG] * OW for _ in range(OH)]
    for C in V_BAR_COLS:
        if C < OW:
            for R in range(OH):
                grid[R][C] = max(grid[R][C], GROUND_BAR)
    for R in H_BAR_ROWS:
        if R < OH:
            for C in range(OW):
                grid[R][C] = max(grid[R][C], GROUND_HBAR)
    if BLOCK_R0 + BLOCK_SIZE <= OH and BLOCK_C0 + BLOCK_SIZE <= OW:
        for R in range(BLOCK_R0, BLOCK_R0 + BLOCK_SIZE):
            for C in range(BLOCK_C0, BLOCK_C0 + BLOCK_SIZE):
                grid[R][C] = max(grid[R][C], GROUND_BLOCK)
    return grid, OH, OW


def sample_input(truth: List[List[int]], H: int, W: int,
                 dx: float, dy: float) -> List[List[int]]:
    """按位移 (dx, dy) 对 2x 真值做点采样，得到 H×W 输入图。"""
    qx, qy = geometry.quantize_half_grid(dx, dy)
    image = [[0] * W for _ in range(H)]
    for r in range(H):
        for c in range(W):
            R, C = geometry.output_index(r, c, qx, qy)
            image[r][c] = truth[R][C]
    return image


def _roi_with_size(roi_tmpl: Dict, H: int, W: int) -> Dict[str, int]:
    return {
        "r0": roi_tmpl["r0"],
        "r1": H if roi_tmpl["r1"] is None else roi_tmpl["r1"],
        "c0": roi_tmpl["c0"],
        "c1": W if roi_tmpl["c1"] is None else roi_tmpl["c1"],
    }


def build_variant(
    variant: str,
    out_dir: str,
    height: int = 12,
    width: int = 16,
    writer: Callable[[str, List[List[int]]], None] | None = None,
) -> dict:
    """构建并落盘一套夹具，返回可直接使用的作业 dict。"""
    if writer is None:
        from .. import pngio
        writer = pngio.write_gray_png
    H, W = height, width
    truth, _OH, _OW = ground_truth_2x(H, W)
    images: List[Dict] = []

    if variant == "full":
        chosen = PHASES
        include_duplicate = True
        corrupt_duplicate = False
        roi = None
    elif variant == "missing_v":
        chosen = [p for p in PHASES if p[2] == 0.0]  # 仅 dy=0，缺竖直相位
        include_duplicate = False
        corrupt_duplicate = False
        roi = _roi_with_size(MISSING_V_ROI, H, W)
    elif variant == "local_error":
        chosen = PHASES
        include_duplicate = True
        corrupt_duplicate = True
        roi = None
    else:
        raise ValueError(f"未知夹具变体 {variant!r}")

    for name, dx, dy in chosen:
        img = sample_input(truth, H, W, dx, dy)
        fname = f"{variant}_{name}.png"
        writer(os.path.join(out_dir, fname), img)
        ent = {"name": name, "path": fname, "dx": dx, "dy": dy}
        if roi is not None:
            ent["roi"] = dict(roi)
        images.append(ent)

    if include_duplicate:
        dup = sample_input(truth, H, W, 0.0, 0.0)
        if corrupt_duplicate:
            # 局部错误补丁：把对应输出格区域（p00 下 R,C 均为偶数）改坏
            for r in range(H):
                for c in range(W):
                    R, C = 2 * r, 2 * c
                    if ERROR_R0 <= R < ERROR_R1 and ERROR_C0 <= C < ERROR_C1:
                        dup[r][c] = max(0, min(255, dup[r][c] + ERROR_DELTA))
        fname = f"{variant}_{DUPLICATE_NAME}.png"
        writer(os.path.join(out_dir, fname), dup)
        images.append({"name": DUPLICATE_NAME, "path": fname, "dx": 0.0, "dy": 0.0})

    job = {
        "name": f"fixture_{variant}",
        "threshold": 40,
        "policy": "downweight",
        "profiles": [
            {"name": "through_vbar", "axis": "col", "index": V_BAR_COLS[0]},
            {"name": "through_hbar", "axis": "row", "index": H_BAR_ROWS[0]},
        ],
        "images": images,
    }
    if variant == "local_error":
        # 让补丁在报告里位置稳定，补充元信息（合成器会忽略未知键）
        job["fixture_note"] = {
            "error_patch_output_cells": {
                "r0": ERROR_R0, "r1": ERROR_R1, "c0": ERROR_C0, "c1": ERROR_C1},
            "error_delta": ERROR_DELTA,
            "corrupt_image": DUPLICATE_NAME,
        }
    return job
