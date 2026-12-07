"""固定坐标约定与相位判定。

本模块把全项目的坐标约定固化为单一事实来源，合成、报告、夹具与测试
均只能使用这里的映射函数，不允许各自换算。

坐标约定（输入像素单位）
------------------------
1. 输入帧为 H 行 W 列的线性灰度图。像素用 (r, c) 索引，r 向下为正、
   c 向右为正。
2. 像素中心约定：第 0 号帧（首图）像素 (r, c) 的中心位于场景坐标
       x = c,  y = r
   即首图 (0,0) 像素中心即场景原点，x 向右为正、y 向下为正。
3. 第 i 张图相对首图的位移为 (dx_i, dy_i)，单位与原图像素相同，
   允许半像素。其像素 (r, c) 的中心位于
       x = c + dx_i,  y = r + dy_i
   位移表只使用相对首图的位移，首图自身位移为 (0, 0)。
4. 输出为 2H × 2W，输出像素用 (R, C) 索引，输出像素间距为原图像素
   的 1/2。输出原点与首图原点固定对齐：输出 (0,0) 中心即场景 (0,0)，
   因此输出 (R, C) 的中心为
       x = C / 2,  y = R / 2
5. 直接采样判定（严格落在输出网格上才算直接采样）：图像 i 的像素
   (r, c) 是输出 (R, C) 的直接样本，当且仅当
       C = 2c + qx_i,  R = 2r + qy_i
   其中 (qx_i, qy_i) = 2*(dx_i, dy_i)，位移必须落在半像素网格上
   （公差 HALF_GRID_TOL），否则无法定义严格直接采样，直接报错。
6. 有效区域 ROI 为半开区间 [r0, r1) × [c0, c1)，按各输入图自身的
   像素索引给出。ROI 之外的像素一律跳过，绝不以黑色样本参与累积。
"""

from __future__ import annotations

from typing import Dict, Tuple

#: 半像素网格公差（原图像素单位）。位移乘 2 后与最近整数的差不得超过它。
HALF_GRID_TOL = 1e-6

#: 输出放大倍率（本任务固定为两倍）。
SCALE = 2


def quantize_half_grid(dx: float, dy: float) -> Tuple[int, int]:
    """把连续位移 (dx, dy) 量化为半像素整数网格 (qx, qy) = 2*(dx, dy)。

    超出 :data:`HALF_GRID_TOL` 时抛出 ``ValueError``，避免把未对齐的
    位移悄悄当成直接采样。
    """
    qx_f, qy_f = SCALE * float(dx), SCALE * float(dy)
    qx, qy = round(qx_f), round(qy_f)
    if abs(qx_f - qx) > HALF_GRID_TOL or abs(qy_f - qy) > HALF_GRID_TOL:
        raise ValueError(
            f"位移 ({dx}, {dy}) 未落在半像素网格上（公差 {HALF_GRID_TOL}）；"
            "严格直接采样重建只支持半像素整数倍位移"
        )
    return int(qx), int(qy)


def output_index(r: int, c: int, qx: int, qy: int) -> Tuple[int, int]:
    """输入像素 (r,c) 在输出网格上的整数索引 (R, C)。

    调用方负责判断该索引是否落在 2H×2W 输出框内。
    """
    return SCALE * r + qy, SCALE * c + qx


def output_center_xy(R: int, C: int) -> Tuple[float, float]:
    """输出像素 (R, C) 中心对应的场景坐标 (x, y)。"""
    return C / SCALE, R / SCALE


def input_pixel_center_xy(r: int, c: int, dx: float, dy: float) -> Tuple[float, float]:
    """第 i 张图（位移 dx, dy）的像素 (r, c) 中心对应的场景坐标。"""
    return c + dx, r + dy


def normalize_roi(roi: Dict[str, int] | None, H: int, W: int) -> Dict[str, int]:
    """把 ROI 配置规范化为含 r0/r1/c0/c1 的半开区间，默认整帧。

    显式给出的边界必须落在 [0, H]/[0, W] 内，越界直接抛 ValueError
    （位移表写错应尽早暴露，而不是被静默裁剪）；并校验 r0 < r1、
    c0 < c1。
    """
    if roi is None:
        return {"r0": 0, "r1": H, "c0": 0, "c1": W}
    r0 = int(roi.get("r0", 0))
    r1 = int(roi.get("r1", H))
    c0 = int(roi.get("c0", 0))
    c1 = int(roi.get("c1", W))
    if not (0 <= r0 < r1 <= H and 0 <= c0 < c1 <= W):
        raise ValueError(f"非法有效区域 ROI={roi}（帧尺寸 {H}x{W}）")
    return {"r0": r0, "r1": r1, "c0": c0, "c1": c1}


def in_roi(r: int, c: int, roi: Dict[str, int]) -> bool:
    """判断输入像素 (r, c) 是否在半开 ROI 内。"""
    return roi["r0"] <= r < roi["r1"] and roi["c0"] <= c < roi["c1"]
