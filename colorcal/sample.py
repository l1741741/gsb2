"""色块 ROI 采样与统计。

每个色块按表格中的外接矩形取区域，再向内收缩 ``inset_frac`` 以避开
色块边缘/边框；代表色取 ROI 内逐通道中位数（对局部高光、噪声稳健）。
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from .chart import Chart, Patch

# BT.601 亮度权重，仅用于质量判定与统计（颜色拟合在 RGB 三通道进行）
LUMA_WEIGHTS = np.array([0.299, 0.587, 0.114], dtype=np.float64)

HARD_CLIP_VALUE = 254   # 通道 >= 此值视为硬裁切（255 溢出）
NEAR_CLIP_VALUE = 248   # 通道 >= 此值视为接近裁切


@dataclass
class RoiStats:
    requested_box: tuple[int, int, int, int]  # 表格给定 [x,y,w,h]
    used_box: tuple[int, int, int, int]       # 实际采样半开区间 (x0,y0,x1,y1)
    n_pixels: int
    mean: tuple[float, float, float]
    median: tuple[float, float, float]
    std: tuple[float, float, float]
    median_luma: float
    mean_luma: float
    std_luma: float
    p95_luma: float
    p99_luma: float
    max_luma: float
    hard_clip_frac: float          # 任一通道 >= HARD_CLIP_VALUE 的像素比例
    near_clip_frac: float          # 任一通道 >= NEAR_CLIP_VALUE 的像素比例
    channel_clip_frac: tuple[float, float, float]  # 各通道硬裁切比例
    bright_neutral_frac: float    # 高亮且近中性（反光核心）像素比例

    def evidence(self) -> dict:
        return {
            "used_box": list(self.used_box),
            "n_pixels": self.n_pixels,
            "mean_rgb": [round(v, 2) for v in self.mean],
            "median_rgb": [round(v, 2) for v in self.median],
            "std_rgb": [round(v, 2) for v in self.std],
            "median_luma": round(self.median_luma, 2),
            "std_luma": round(self.std_luma, 2),
            "p95_luma": round(self.p95_luma, 2),
            "p99_luma": round(self.p99_luma, 2),
            "hard_clip_frac": round(self.hard_clip_frac, 4),
            "near_clip_frac": round(self.near_clip_frac, 4),
            "channel_clip_frac": [round(v, 4) for v in self.channel_clip_frac],
            "bright_neutral_frac": round(self.bright_neutral_frac, 4),
        }


@dataclass
class PatchSample:
    patch: Patch
    stats: RoiStats | None = None
    geometry_error: str | None = None
    crop: np.ndarray | None = field(default=None, repr=False)  # 完整矩形裁剪 uint8

    @property
    def measured_rgb(self) -> tuple[float, float, float] | None:
        return self.stats.median if self.stats is not None else None


def _luma(rgb_float: np.ndarray) -> np.ndarray:
    return rgb_float @ LUMA_WEIGHTS


def sample_roi(rgb: np.ndarray, rect: tuple[int, int, int, int],
               inset_frac: float = 0.18) -> RoiStats | None:
    """统计一个矩形 ROI。矩形与图像无交集时返回 None。"""
    h_img, w_img = rgb.shape[:2]
    x, y, w, h = rect
    x0 = max(0, int(x))
    y0 = max(0, int(y))
    x1 = min(w_img, int(x + w))
    y1 = min(h_img, int(y + h))
    if x1 <= x0 or y1 <= y0:
        return None

    # 向内收缩，避开色块边界与相邻色块
    mx = int(round(inset_frac * max(w, 1)))
    my = int(round(inset_frac * max(h, 1)))
    sx0, sy0 = x0 + mx, y0 + my
    sx1, sy1 = x1 - mx, y1 - my
    if sx1 - sx0 < 4 or sy1 - sy0 < 4:
        sx0, sy0, sx1, sy1 = x0, y0, x1, y1

    roi_u8 = rgb[sy0:sy1, sx0:sx1]
    roi = roi_u8.astype(np.float64)
    n = roi.shape[0] * roi.shape[1]
    if n == 0:
        return None

    mean = roi.reshape(-1, 3).mean(axis=0)
    median = np.median(roi.reshape(-1, 3), axis=0)
    std = roi.reshape(-1, 3).std(axis=0)

    luma = _luma(roi).reshape(-1)
    any_hard = np.any(roi_u8 >= HARD_CLIP_VALUE, axis=2).reshape(-1)
    any_near = np.any(roi_u8 >= NEAR_CLIP_VALUE, axis=2).reshape(-1)
    channel_hard = [
        float(np.mean(roi_u8[:, :, c] >= HARD_CLIP_VALUE)) for c in range(3)
    ]
    min_ch = roi_u8.min(axis=2).astype(np.float64)
    max_ch = roi_u8.max(axis=2).astype(np.float64)
    bright_neutral = (min_ch >= 190.0) & ((max_ch - min_ch) <= 30.0)

    return RoiStats(
        requested_box=(int(x), int(y), int(w), int(h)),
        used_box=(int(sx0), int(sy0), int(sx1), int(sy1)),
        n_pixels=int(n),
        mean=tuple(float(v) for v in mean),  # type: ignore[arg-type]
        median=tuple(float(v) for v in median),  # type: ignore[arg-type]
        std=tuple(float(v) for v in std),  # type: ignore[arg-type]
        median_luma=float(np.median(luma)),
        mean_luma=float(luma.mean()),
        std_luma=float(luma.std()),
        p95_luma=float(np.percentile(luma, 95)),
        p99_luma=float(np.percentile(luma, 99)),
        max_luma=float(luma.max()),
        hard_clip_frac=float(any_hard.mean()),
        near_clip_frac=float(any_near.mean()),
        channel_clip_frac=(channel_hard[0], channel_hard[1], channel_hard[2]),
        bright_neutral_frac=float(bright_neutral.mean()),
    )


def sample_chart(chart: Chart, rgb: np.ndarray,
                 inset_frac: float = 0.18) -> list[PatchSample]:
    """采样整张色块表；几何越界的色块带 geometry_error 返回。"""
    h_img, w_img = rgb.shape[:2]
    samples: list[PatchSample] = []
    for patch in chart.patches:
        x, y, w, h = patch.rect
        # 完整矩形裁剪（用于接触表；越界部分由切片自然截断）
        cx0, cy0 = max(0, x), max(0, y)
        cx1, cy1 = min(w_img, x + w), min(h_img, y + h)
        crop = rgb[cy0:cy1, cx0:cx1].copy() if cx1 > cx0 and cy1 > cy0 else None

        stats = sample_roi(rgb, patch.rect, inset_frac=inset_frac)
        error = None
        if stats is None:
            error = (f"色块矩形 {patch.rect} 与图像 {w_img}x{h_img} 无交集或尺寸为 0")
        else:
            ux0, uy0, ux1, uy1 = stats.used_box
            if ux1 - ux0 < 8 or uy1 - uy0 < 8:
                error = (f"有效采样区域过小（{ux1 - ux0}x{uy1 - uy0} px），"
                         f"不足以稳定代表色块")
        samples.append(PatchSample(patch=patch, stats=stats,
                                   geometry_error=error, crop=crop))
    return samples
