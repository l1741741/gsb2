"""JPEG 实际使用的 BT.601 全范围 YCbCr 变换与误差指标。

JPEG 码流里的色度采样/量化都发生在这个分量空间; 校样差异图也在
Y / Cb / Cr 三个分量上分别计算, 保证“亮度变化”和“两路色度变化”
用同一把尺子(共享量程)比较。
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np

# ITU-R BT.601 / JFIF 全范围(0..255)矩阵
_M_Y = np.array([0.299, 0.587, 0.114], dtype=np.float64)
_M_CB = np.array([-0.168736, -0.331264, 0.5], dtype=np.float64)
_M_CR = np.array([0.5, -0.418688, -0.081312], dtype=np.float64)


def rgb_to_ycbcr(rgb: np.ndarray) -> np.ndarray:
    """RGB -> float64 Y,Cb,Cr(约 0..255, 色度中心 128)。

    接受 HxWx3(图像/选区)或 Nx3(单条像素线), 以及更高维批量。
    """
    a = np.asarray(rgb, dtype=np.float64)
    if a.ndim < 1 or a.shape[-1] != 3:
        raise ValueError(f"rgb_to_ycbcr 需要最后一维为 3 的 RGB 数组, 得到 {a.shape}")
    y = a @ _M_Y
    cb = a @ _M_CB + 128.0
    cr = a @ _M_CR + 128.0
    return np.stack([y, cb, cr], axis=-1)


def ycbcr_to_rgb(ycbcr: np.ndarray) -> np.ndarray:
    """rgb_to_ycbcr 的逆变换(浮点), 合成样图选色用。"""
    y = ycbcr[..., 0]
    cb = ycbcr[..., 1] - 128.0
    cr = ycbcr[..., 2] - 128.0
    r = y + 1.402 * cr
    g = y - 0.344136 * cb - 0.714136 * cr
    b = y + 1.772 * cb
    return np.stack([r, g, b], axis=-1)


def ycbcr_target_to_rgb(y: float, cb: float, cr: float) -> tuple[int, int, int]:
    """给定 Y/Cb/Cr 目标值, 裁剪并取整为合法 uint8 RGB。"""
    rgb = ycbcr_to_rgb(np.array([[[y, cb, cr]]]))[0, 0]
    return tuple(int(x) for x in np.clip(np.rint(rgb), 0, 255))  # type: ignore[return-value]


@dataclass(frozen=True)
class ChannelMetrics:
    mae: float
    rmse: float
    max_abs: float
    bias: float  # 平均误差(带符号), 反映整体偏亮/偏色

    def as_dict(self) -> dict[str, float]:
        return {
            "mae": round(self.mae, 4),
            "rmse": round(self.rmse, 4),
            "max_abs": round(self.max_abs, 1),
            "bias": round(self.bias, 4),
        }


def channel_metrics(ref: np.ndarray, dec: np.ndarray) -> dict[str, ChannelMetrics]:
    """ref/dec 为同形状 HxWx3 的 YCbCr 浮点数组, 逐分量统计。"""
    diff = dec - ref
    out: dict[str, ChannelMetrics] = {}
    for i, name in enumerate(("Y", "Cb", "Cr")):
        d = diff[..., i]
        out[name] = ChannelMetrics(
            mae=float(np.mean(np.abs(d))),
            rmse=float(math.sqrt(float(np.mean(d * d)))),
            max_abs=float(np.max(np.abs(d))),
            bias=float(np.mean(d)),
        )
    return out


def edge_mask_rgb(rgb: np.ndarray, threshold: int = 28) -> np.ndarray:
    """找出参考图中的强边缘像素(任一通道相邻差 >= threshold)。

    用于“边缘染色”专项指标: 细字/细线边缘正是色度子采样最易串色的位置。
    返回 HxW bool, 边缘像素本身(梯度来源位置)。
    """
    a = np.asarray(rgb, dtype=np.int16)
    h, w, _ = a.shape
    mask = np.zeros((h, w), dtype=bool)
    # 水平相邻差(左右)
    if w >= 2:
        dh = np.max(np.abs(a[:, 1:, :] - a[:, :-1, :]), axis=2)
        mask[:, 1:] |= dh >= threshold
        mask[:, :-1] |= dh >= threshold
    if h >= 2:
        dv = np.max(np.abs(a[1:, :, :] - a[:-1, :, :]), axis=2)
        mask[1:, :] |= dv >= threshold
        mask[:-1, :] |= dv >= threshold
    return mask


def edge_chroma_bleed(ref_ycbcr: np.ndarray, dec_ycbcr: np.ndarray, mask: np.ndarray) -> float:
    """边缘像素上的平均色度误差 (|dCb|+|dCr|)/2; 无边缘时返回 0。"""
    if not mask.any():
        return 0.0
    dcb = np.abs(dec_ycbcr[..., 1] - ref_ycbcr[..., 1])
    dcr = np.abs(dec_ycbcr[..., 2] - ref_ycbcr[..., 2])
    return float(np.mean((dcb[mask] + dcr[mask]) * 0.5))


# ---- 差异图配色: 蓝(负) -> 白(0) -> 红(正), 与常见 bwr 一致但自实现 ----
_COL_STOPS = np.array(
    [
        [33, 102, 172],    # -R 深蓝
        [146, 197, 222],   # -R/2 浅蓝
        [255, 255, 255],   # 0
        [244, 165, 130],   # +R/2 浅红
        [178, 24, 43],     # +R 深红
    ],
    dtype=np.float64,
)


def diverging_map(values: np.ndarray, rng: float) -> np.ndarray:
    """把带符号误差映射为 uint8 RGB; values 与 rng 共用同一对称量程。

    超出 ±rng 的值裁剪到端点(调用方应保证 rng 覆盖全部数据,
    作业默认取全局最大绝对误差, 因此不会裁剪)。
    """
    v = np.asarray(values, dtype=np.float64)
    t = np.clip((v / max(rng, 1e-9) + 1.0) * 0.5, 0.0, 1.0)
    pos = t * (len(_COL_STOPS) - 1)
    idx = np.floor(pos).astype(np.int32)
    idx = np.clip(idx, 0, len(_COL_STOPS) - 2)
    frac = (pos - idx)[..., None]
    c0 = _COL_STOPS[idx]
    c1 = _COL_STOPS[idx + 1]
    rgb = c0 * (1.0 - frac) + c1 * frac
    return np.clip(np.rint(rgb), 0, 255).astype(np.uint8)


def nice_range(max_abs: float) -> int:
    """把全局最大绝对误差向上取成整洁的整数量程(至少 8)。"""
    r = int(math.ceil(max_abs))
    return max(8, r)
