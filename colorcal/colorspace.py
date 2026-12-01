"""sRGB(8-bit 编码值) 与 CIE Lab 转换，以及色差 ΔE76 / CIEDE2000。

仅用于残差报告；校正本身在 RGB 编码域进行（见 model.py）。
"""
from __future__ import annotations

import numpy as np

# sRGB -> 线性光 的传递函数（IEC 61966-2-1）
def srgb_to_linear(rgb: np.ndarray) -> np.ndarray:
    c = np.asarray(rgb, dtype=np.float64) / 255.0
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


# 线性 sRGB -> XYZ（D65）
_SRGB_TO_XYZ = np.array([
    [0.4124564, 0.3575761, 0.1804375],
    [0.2126729, 0.7151522, 0.0721750],
    [0.0193339, 0.1191920, 0.9503041],
])
_XN, _YN, _ZN = 0.95047, 1.00000, 1.08883  # D65 白点


def rgb_to_lab(rgb: np.ndarray) -> np.ndarray:
    """把 0..255 的 sRGB 数组（形状 (...,3)）转为 CIE Lab（同形状）。"""
    rgb = np.asarray(rgb, dtype=np.float64)
    lin = srgb_to_linear(rgb)
    with np.errstate(divide="ignore", over="ignore", invalid="ignore"):
        xyz = lin @ _SRGB_TO_XYZ.T
    xyz[..., 0] /= _XN
    xyz[..., 1] /= _YN
    xyz[..., 2] /= _ZN

    delta = 6.0 / 29.0
    theta = delta ** 3
    f = np.where(xyz > theta, np.cbrt(xyz), xyz / (3.0 * delta ** 2) + 4.0 / 29.0)
    fx, fy, fz = f[..., 0], f[..., 1], f[..., 2]
    L = 116.0 * fy - 16.0
    a = 500.0 * (fx - fy)
    b = 200.0 * (fy - fz)
    return np.stack([L, a, b], axis=-1)


def delta_e76(lab1: np.ndarray, lab2: np.ndarray) -> np.ndarray:
    """CIE76 ΔE*ab，输入 Lab 数组（(N,3) 或可广播）。"""
    d = np.asarray(lab1, dtype=np.float64) - np.asarray(lab2, dtype=np.float64)
    return np.sqrt(np.sum(d * d, axis=-1))


def delta_e2000(lab1: np.ndarray, lab2: np.ndarray,
                kL: float = 1.0, kC: float = 1.0, kH: float = 1.0) -> np.ndarray:
    """CIEDE2000 色差（Sharma 2005 公式），向量化实现。

    接受形状 (N,3) 的两组 Lab，返回 (N,)。
    """
    lab1 = np.asarray(lab1, dtype=np.float64)
    lab2 = np.asarray(lab2, dtype=np.float64)
    L1, a1, b1 = lab1[..., 0], lab1[..., 1], lab1[..., 2]
    L2, a2, b2 = lab2[..., 0], lab2[..., 1], lab2[..., 2]

    C1 = np.sqrt(a1 ** 2 + b1 ** 2)
    C2 = np.sqrt(a2 ** 2 + b2 ** 2)
    Cbar = (C1 + C2) / 2.0
    Cbar7 = Cbar ** 7
    G = 0.5 * (1.0 - np.sqrt(Cbar7 / (Cbar7 + 25.0 ** 7)))
    a1p = (1.0 + G) * a1
    a2p = (1.0 + G) * a2
    C1p = np.sqrt(a1p ** 2 + b1 ** 2)
    C2p = np.sqrt(a2p ** 2 + b2 ** 2)

    def hue_angle(ap: np.ndarray, bp: np.ndarray) -> np.ndarray:
        h = np.degrees(np.arctan2(bp, ap))
        return np.where(h < 0, h + 360.0, h)

    h1p = hue_angle(a1p, b1)
    h2p = hue_angle(a2p, b2)

    dLp = L2 - L1
    dCp = C2p - C1p
    dhp = np.where(
        (C1p * C2p) == 0, 0.0,
        np.where(np.abs(h2p - h1p) <= 180.0, h2p - h1p,
                 np.where(h2p - h1p > 180.0, h2p - h1p - 360.0,
                         h2p - h1p + 360.0)))
    dHp = 2.0 * np.sqrt(C1p * C2p) * np.sin(np.radians(dhp / 2.0))

    Lbarp = (L1 + L2) / 2.0
    Cbarp = (C1p + C2p) / 2.0
    hbarp = np.where(
        (C1p * C2p) == 0, h1p + h2p,
        np.where(np.abs(h1p - h2p) <= 180.0, (h1p + h2p) / 2.0,
                 np.where(h1p + h2p < 360.0, (h1p + h2p + 360.0) / 2.0,
                         (h1p + h2p - 360.0) / 2.0)))

    T = (1.0 - 0.17 * np.cos(np.radians(hbarp - 30.0))
         + 0.24 * np.cos(np.radians(2.0 * hbarp))
         + 0.32 * np.cos(np.radians(3.0 * hbarp + 6.0))
         - 0.20 * np.cos(np.radians(4.0 * hbarp - 63.0)))
    dtheta = 30.0 * np.exp(-((hbarp - 275.0) / 25.0) ** 2)
    RC = 2.0 * np.sqrt(Cbarp ** 7 / (Cbarp ** 7 + 25.0 ** 7))
    SL = 1.0 + (0.015 * (Lbarp - 50.0) ** 2) / np.sqrt(20.0 + (Lbarp - 50.0) ** 2)
    SC = 1.0 + 0.045 * Cbarp
    SH = 1.0 + 0.015 * Cbarp * T
    RT = -np.sin(np.radians(2.0 * dtheta)) * RC

    termL = dLp / (kL * SL)
    termC = dCp / (kC * SC)
    termH = dHp / (kH * SH)
    return np.sqrt(termL ** 2 + termC ** 2 + termH ** 2 + RT * termC * termH)


def color_differences(corrected_rgb: np.ndarray,
                      reference_rgb: np.ndarray) -> dict[str, np.ndarray]:
    """两组 0..255 RGB (N,3) 的残差指标。"""
    corrected_rgb = np.asarray(corrected_rgb, dtype=np.float64)
    reference_rgb = np.asarray(reference_rgb, dtype=np.float64)
    err = corrected_rgb - reference_rgb
    lab_c = rgb_to_lab(corrected_rgb)
    lab_r = rgb_to_lab(reference_rgb)
    return {
        "err_rgb": err,
        "channel_rmse": np.sqrt(np.mean(err ** 2, axis=0)),
        "rgb_rmse": np.sqrt(np.mean(err ** 2)),
        "mae": float(np.mean(np.abs(err))),
        "de76": delta_e76(lab_c, lab_r),
        "de2000": delta_e2000(lab_c, lab_r),
    }
