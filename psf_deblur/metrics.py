"""误差统计、裁剪统计、刻线位置与噪声区域测量。

所有统计同时给出归一化([0,1] 尺度)与原始灰度位深尺度两套数值。
"""
from __future__ import annotations

import numpy as np


def residual_stats(y: np.ndarray, yhat: np.ndarray, mask: np.ndarray | None = None,
                   bitdepth: int = 16) -> dict:
    """观测与重模糊之间的误差统计。mask 为 True 的像素参与统计。"""
    y = np.asarray(y, dtype=np.float64)
    yhat = np.asarray(yhat, dtype=np.float64)
    r = y - yhat
    if mask is None:
        m = np.ones(y.shape, dtype=bool)
    else:
        m = np.asarray(mask, dtype=bool)
    rv = r[m]
    maxv = float(255 if bitdepth == 8 else 65535)
    n = int(rv.size)
    mse = float(np.mean(rv ** 2)) if n else float("nan")
    rmse = float(np.sqrt(mse))
    return {
        "n_pixels": n,
        "mse_norm": mse,
        "rmse_norm": rmse,
        "mae_norm": float(np.mean(np.abs(rv))) if n else float("nan"),
        "max_abs_norm": float(np.max(np.abs(rv))) if n else float("nan"),
        "rms_raw": rmse * maxv,
        "mae_raw": float(np.mean(np.abs(rv))) * maxv if n else float("nan"),
        "max_abs_raw": float(np.max(np.abs(rv))) * maxv if n else float("nan"),
        "psnr_db": float(10.0 * np.log10(1.0 / mse)) if mse > 0 else float("inf"),
        "residual_mean_norm": float(np.mean(rv)) if n else float("nan"),
    }


def comparison_stats(x: np.ndarray, truth: np.ndarray,
                     mask: np.ndarray | None = None, bitdepth: int = 16) -> dict:
    """复原 vs 真值(合成样例有真值时)。"""
    return residual_stats(truth, x, mask=mask, bitdepth=bitdepth)


def clip_stats(x: np.ndarray, bitdepth: int = 16) -> dict:
    """统计未裁剪复原结果相对输出位深范围 [0, maxv] 的超界情况。

    x 为归一化 [0,1] 尺度的原始浮点复原(允许超界)。
    """
    x = np.asarray(x, dtype=np.float64)
    maxv = float(255 if bitdepth == 8 else 65535)
    n_total = int(x.size)
    n_low = int(np.sum(x < 0.0))
    n_high = int(np.sum(x > 1.0))
    return {
        "bitdepth": bitdepth,
        "range_raw_min": float(x.min()) * maxv,
        "range_raw_max": float(x.max()) * maxv,
        "clip_lower_threshold": 0.0,
        "clip_upper_threshold": maxv,
        "clipped_below_zero_pixels": n_low,
        "clipped_above_max_pixels": n_high,
        "clipped_total_pixels": n_low + n_high,
        "clipped_fraction": float((n_low + n_high) / n_total) if n_total else 0.0,
        # 被裁掉的超出幅度(原始灰度单位, 供报告说明"范围")
        "overflow_below_max_magnitude_raw": float(np.sum(-x[x < 0]) * maxv) if n_low else 0.0,
        "overflow_above_max_magnitude_raw": float(np.sum((x[x > 1] - 1.0)) * maxv) if n_high else 0.0,
    }


def region_std(arr01: np.ndarray, box: list[int] | tuple[int, int, int, int]) -> dict:
    """矩形区域 [y0,x0,y1,x1) 内的均值/标准差(归一化尺度)。"""
    y0, x0, y1, x1 = box
    sub = np.asarray(arr01)[y0:y1, x0:x1]
    return {
        "box": [int(y0), int(x0), int(y1), int(x1)],
        "mean_norm": float(sub.mean()),
        "std_norm": float(sub.std()),
        "std_raw16": float(sub.std() * 65535),
    }


def _weighted_centroid(profile: np.ndarray, coords: np.ndarray,
                       weights: np.ndarray | None = None) -> float:
    if weights is None:
        weights = np.maximum(profile - profile.min(), 0)
    w = np.asarray(weights, dtype=np.float64)
    s = w.sum()
    if s <= 1e-12:
        return float(coords[int(np.argmax(profile))])
    return float(np.sum(coords * w) / s)


def line_position(
    img01: np.ndarray,
    axis: str,
    band: tuple[int, int],
    search: tuple[int, int],
    polarity: str = "bright",
    centroid_halfwidth: int | None = 8,
) -> dict:
    """测量一条刻线的位置与宽度。

    axis="x": 刻线沿 y 方向延伸(竖线), 在 band=(y0,y1) 的行范围内对 x 求平均剖面,
              在 search=(x0,x1) 列窗口内找峰; 若给 centroid_halfwidth, 只在峰附近
              ±半宽 的局部窗口内、以窗口边缘中位数为基线做加权质心, 避免附近其他
              亮结构(如左边界亮条)把质心拉走。
    axis="y": 刻线沿 x 方向延伸(横线), 对称地在 band=(x0,x1) 内对 y 求剖面。
    polarity="bright" 取亮线(值越高权重越大); "dark" 取暗线(用 1-值)。
    """
    a = np.asarray(img01, dtype=np.float64)
    if axis == "x":  # 竖线 -> 沿 y 平均得到 x 剖面
        y0, y1 = band
        prof = a[y0:y1, :].mean(axis=0)
        s0, s1 = search
        coords = np.arange(s0, s1)
        p = prof[s0:s1]
    elif axis == "y":  # 横线 -> 沿 x 平均得到 y 剖面
        x0, x1 = band
        prof = a[:, x0:x1].mean(axis=1)
        s0, s1 = search
        coords = np.arange(s0, s1)
        p = prof[s0:s1]
    else:
        raise ValueError(f"axis 必须是 'x' 或 'y', 得到 {axis!r}")

    score = (1.0 - p) if polarity == "dark" else p
    peak_idx = int(np.argmax(score))
    peak_coord = float(coords[peak_idx])

    if centroid_halfwidth is not None and centroid_halfwidth > 0 and p.size > 3:
        hw = int(centroid_halfwidth)
        lo = max(0, peak_idx - hw)
        hi = min(p.size, peak_idx + hw + 1)
        wc = coords[lo:hi]
        ws = score[lo:hi]
        edge_n = min(3, ws.size // 2)
        edge = np.concatenate([ws[:edge_n], ws[-edge_n:]]) if edge_n > 0 else ws
        base = float(np.median(edge))
        weights = np.clip(ws - base, 0, None)
        center = _weighted_centroid(ws, wc, weights)
        fwhm = _fwhm_width(weights)
        used = {"lo": int(wc[0]), "hi": int(wc[-1]) + 1, "baseline": base}
    else:
        base = float(np.median(score))
        weights = np.clip(score - base, 0, None)
        center = _weighted_centroid(p, coords, weights)
        fwhm = _fwhm_width(weights)
        used = {"lo": int(s0), "hi": int(s1), "baseline": base}

    return {
        "axis": axis,
        "center": center,
        "peak_coord": peak_coord,
        "fwhm_px": fwhm,
        "profile_min": float(p.min()),
        "profile_max": float(p.max()),
        "profile_contrast": float(p.max() - p.min()),
        "search": [int(s0), int(s1)],
        "window": used,
        "band": [int(band[0]), int(band[1])],
        "polarity": polarity,
    }


def _fwhm_width(weights: np.ndarray) -> float:
    """去底权重峰的半高宽(像素, 基于连续超过半峰的区间)。"""
    if weights.size == 0 or weights.max() <= 0:
        return float("nan")
    half = weights.max() / 2.0
    above = np.nonzero(weights >= half)[0]
    if above.size:
        return float(above[-1] - above[0] + 1)
    return float("nan")


def high_frequency_energy_map(img01: np.ndarray, radius: int = 3,
                              hp_cutoff_frac: float = 0.12) -> np.ndarray:
    """噪声放大指示图: 高频高通后的局部 RMS。

    先用 FFT 理想低通得到低频背景, hp = x - lowpass;
    再用积分图做半径 radius 的局部 RMS。返回与输入同尺寸的非负图(归一化尺度)。
    """
    a = np.asarray(img01, dtype=np.float64)
    H, W = a.shape
    fy = np.fft.fftfreq(H)[:, None]
    fx = np.fft.fftfreq(W)[None, :]
    freq = np.sqrt(fy ** 2 + fx ** 2)
    cutoff = hp_cutoff_frac * 0.5  # fftfreq  Nyquist=0.5
    low_mask = (freq <= cutoff).astype(np.float64)
    low = np.fft.irfft2(np.fft.rfft2(a) * low_mask[:H, : W // 2 + 1], s=(H, W))
    hp = a - low

    # 盒式局部均值(积分图, 全向量化; 边界处窗口自动裁剪)
    def box_mean(z: np.ndarray, r: int) -> np.ndarray:
        zc = np.zeros((z.shape[0] + 1, z.shape[1] + 1), dtype=np.float64)
        zc[1:, 1:] = np.cumsum(np.cumsum(z, axis=0), axis=1)
        h, w = z.shape
        y0 = np.clip(np.arange(h) - r, 0, h)
        y1 = np.clip(np.arange(h) + r + 1, 0, h)
        x0 = np.clip(np.arange(w) - r, 0, w)
        x1 = np.clip(np.arange(w) + r + 1, 0, w)
        yy0, yy1 = y0[:, None], y1[:, None]
        xx0, xx1 = x0[None, :], x1[None, :]
        s = zc[yy1, xx1] - zc[yy0, xx1] - zc[yy1, xx0] + zc[yy0, xx0]
        area = (y1 - y0)[:, None] * (x1 - x0)[None, :]
        return s / area

    hp2 = hp * hp
    local_var = np.maximum(box_mean(hp2, radius) - box_mean(hp, radius) ** 2, 0)
    return np.sqrt(local_var)
