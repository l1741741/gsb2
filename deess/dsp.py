"""纯标准库 DSP：RBJ biquad、滤波链、分帧 RMS/dB 包络、滚动中位数、波形峰值。

全部为离线、确定性处理；不依赖 numpy/scipy。
"""

from __future__ import annotations

import cmath
import math
from typing import Sequence


# ---------------------------------------------------------------- biquad

def biquad_coeffs(kind: str, fc: float, sr: int, q: float = 0.7071067811865476) -> tuple[float, ...]:
    """Audio EQ Cookbook biquad 系数，返回归一化后的 (b0,b1,b2,a1,a2)。

    差分方程：y[n] = b0*x[n] + b1*x[n-1] + b2*x[n-2] - a1*y[n-1] - a2*y[n-2]
    """
    if fc <= 0:
        raise ValueError("fc must be > 0")
    w0 = 2.0 * math.pi * fc / sr
    cosw = math.cos(w0)
    sinw = math.sin(w0)
    alpha = sinw / (2.0 * q)

    if kind == "lp":
        b0 = (1.0 - cosw) * 0.5
        b1 = 1.0 - cosw
        b2 = (1.0 - cosw) * 0.5
    elif kind == "hp":
        b0 = (1.0 + cosw) * 0.5
        b1 = -(1.0 + cosw)
        b2 = (1.0 + cosw) * 0.5
    elif kind == "bp":  # 峰值 0 dB 的带通（Q 决定带宽）
        b0 = alpha
        b1 = 0.0
        b2 = -alpha
    else:
        raise ValueError(f"unknown biquad kind: {kind}")

    a0 = 1.0 + alpha
    a1 = -2.0 * cosw
    a2 = 1.0 - alpha
    return (b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0)


def biquad(x: Sequence[float], c: tuple[float, ...]) -> list[float]:
    """转置直接 II 型 biquad，零初始状态。"""
    b0, b1, b2, a1, a2 = c
    n = len(x)
    y = [0.0] * n
    z1 = 0.0
    z2 = 0.0
    for i in range(n):
        xv = x[i]
        yv = b0 * xv + z1
        z1 = b1 * xv - a1 * yv + z2
        z2 = b2 * xv - a2 * yv
        y[i] = yv
    return y


def apply_chain(x: Sequence[float], coeffs: Sequence[tuple[float, ...]]) -> list[float]:
    cur = x
    for c in coeffs:
        cur = biquad(cur, c)
    return cur


def lowpass(x: Sequence[float], fc: float, sr: int, sections: int = 2) -> list[float]:
    """串联 sections 个二阶低通（默认 4 阶斜率）。"""
    fc = min(fc, sr * 0.49)
    return apply_chain(x, [biquad_coeffs("lp", fc, sr) for _ in range(max(1, sections))])


def highpass(x: Sequence[float], fc: float, sr: int, sections: int = 2) -> list[float]:
    fc = max(fc, 1.0)
    return apply_chain(x, [biquad_coeffs("hp", fc, sr) for _ in range(max(1, sections))])


def bandpass(x: Sequence[float], lo: float, hi: float, sr: int, sections: int = 1) -> list[float]:
    """[lo, hi] 带通：高通(lo) 串联低通(hi)，每边 sections 个二阶节。"""
    cur = x
    if lo and lo > 0:
        cur = highpass(cur, lo, sr, sections=sections)
    if hi and hi < sr * 0.5:
        cur = lowpass(cur, hi, sr, sections=sections)
    return cur


def butterworth_edge_coeffs(kind: str, fc: float, sr: int, order: int = 4) -> list[tuple[float, ...]]:
    """order 阶 Butterworth 边沿的 biquad 节系数（order 为偶数，默认 4 阶=2 节）。

    每节 Q = 1 / (2 sin((2k-1)π/(2N)))，N=order；4 阶时 Q≈1.3066 与 0.5412。
    比串联两个相同 Q=0.707 的节在通带内更平坦、边沿更陡。
    """
    if order % 2 != 0:
        raise ValueError("Butterworth 级联节实现要求偶数阶")
    n_sections = order // 2
    coeffs: list[tuple[float, ...]] = []
    for k in range(1, n_sections + 1):
        q = 1.0 / (2.0 * math.sin((2 * k - 1) * math.pi / (2.0 * order)))
        coeffs.append(biquad_coeffs(kind, fc, sr, q=q))
    return coeffs


def filtfilt_chain(x: Sequence[float], coeffs: Sequence[tuple[float, ...]]) -> list[float]:
    """前向 + 反向级联滤波：零相位、幅频响应为 |H|^2（更陡）。

    离线处理可用；不做边缘填充，文件两端极少数样本可能有启动瞬态，
    调用方若只在中段事件区间使用结果则无影响。
    """
    forward = apply_chain(x, coeffs)
    backward = apply_chain(forward[::-1], coeffs)
    return backward[::-1]


def zero_phase_bandpass(
    x: Sequence[float], lo: float, hi: float, sr: int, order: int = 4
) -> list[float]:
    """零相位、平坦通带、陡边沿的 [lo, hi] 带通信号（用于精确取目标高频成分）。

    每个边沿用 order 阶 Butterworth 节，再前后向滤波（等效双倍阶数、零相位）。
    """
    coeffs: list[tuple[float, ...]] = []
    if lo and lo > 0:
        coeffs.extend(butterworth_edge_coeffs("hp", lo, sr, order=order))
    if hi and hi < sr * 0.5:
        coeffs.extend(butterworth_edge_coeffs("lp", hi, sr, order=order))
    return filtfilt_chain(x, coeffs)


# ---------------------------------------------------------------- 能量包络

def square_prefix(x: Sequence[float]) -> list[float]:
    pref = [0.0] * (len(x) + 1)
    s = 0.0
    for i, v in enumerate(x):
        s += v * v
        pref[i + 1] = s
    return pref


def rms_range_pref(pref: Sequence[float], a: int, b: int) -> float:
    a = max(0, a)
    b = min(len(pref) - 1, b)
    if b <= a:
        return 0.0
    mean_sq = (pref[b] - pref[a]) / (b - a)
    return math.sqrt(max(0.0, mean_sq))


def rms_range(x: Sequence[float], a: int = 0, b: int | None = None) -> float:
    if b is None:
        b = len(x)
    a = max(0, a)
    b = min(len(x), b)
    if b <= a:
        return 0.0
    s = 0.0
    for i in range(a, b):
        v = x[i]
        s += v * v
    return math.sqrt(s / (b - a))


def db_from_rms(rms: float, floor: float = 1e-12) -> float:
    return 20.0 * math.log10(max(rms, floor))


def frame_db_series(
    x: Sequence[float],
    sr: int,
    win_ms: float = 20.0,
    hop_ms: float = 5.0,
) -> tuple[list[int], list[float], int, int]:
    """居中移动 RMS 窗 + 每 hop 采样输出一个 dB 值。

    返回 (帧中心样本列表, dB 列表, 窗长 W, 帧移 H)。
    """
    n = len(x)
    w = max(1, int(round(win_ms / 1000.0 * sr)))
    h = max(1, int(round(hop_ms / 1000.0 * sr)))
    pref = square_prefix(x)
    half = w // 2
    centers: list[int] = []
    dbs: list[float] = []
    c = half
    while c < n:
        a = c - half
        b = a + w
        rms = rms_range_pref(pref, a, b)
        centers.append(c)
        dbs.append(db_from_rms(rms))
        c += h
    return centers, dbs, w, h


def moving_average(vals: Sequence[float], radius: int = 1) -> list[float]:
    """居中均值平滑（radius=1 即 3 帧）。"""
    n = len(vals)
    out = [0.0] * n
    for i in range(n):
        a = max(0, i - radius)
        b = min(n, i + radius + 1)
        s = 0.0
        for j in range(a, b):
            s += vals[j]
        out[i] = s / (b - a)
    return out


def rolling_median(vals: Sequence[float], half_window: int) -> list[float]:
    """居中滚动中位数（边缘截断），用作慢基线。"""
    n = len(vals)
    out = [0.0] * n
    hw = max(0, half_window)
    for i in range(n):
        a = max(0, i - hw)
        b = min(n, i + hw + 1)
        window = list(vals[a:b])
        window.sort()
        out[i] = window[len(window) // 2]
    return out


def peak_buckets(x: Sequence[float], buckets: int = 1600) -> list[tuple[float, float]]:
    """把样本压缩成每桶 (min, max)，供 Canvas 波形绘制。"""
    n = len(x)
    if n == 0:
        return []
    width = max(1, n // buckets)
    out: list[tuple[float, float]] = []
    for b in range(buckets):
        a = b * width
        e = min(n, a + width) if b < buckets - 1 else n
        if a >= n:
            break
        mn = 1.0
        mx = -1.0
        for i in range(a, e):
            v = x[i]
            if v < mn:
                mn = v
            if v > mx:
                mx = v
        out.append((mn, mx))
    return out


def cosine_ramp(u: float) -> float:
    """u in [0,1] 的余弦平滑：0->1 或配合 1-ramp 做 1->0。"""
    u = min(1.0, max(0.0, u))
    return 0.5 - 0.5 * math.cos(math.pi * u)


def clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else hi if v > hi else v


# ---------------------------------------------------------------- FFT / STFT

def fft_radix2(a: list[complex]) -> list[complex]:
    """原地迭代基-2 FFT（长度必须是 2 的幂），返回 a。纯标准库实现。"""
    n = len(a)
    if n <= 1:
        return a
    j = 0
    for i in range(1, n):
        bit = n >> 1
        while j & bit:
            j ^= bit
            bit >>= 1
        j ^= bit
        if i < j:
            a[i], a[j] = a[j], a[i]
    length = 2
    while length <= n:
        wlen = cmath.exp(-2j * math.pi / length)
        half = length >> 1
        for i in range(0, n, length):
            w = 1 + 0j
            for jj in range(i, i + half):
                u = a[jj]
                v = a[jj + half] * w
                a[jj] = u + v
                a[jj + half] = u - v
                w *= wlen
        length <<= 1
    return a


def stft_band_db(
    x: Sequence[float],
    sr: int,
    bands: dict[str, tuple[float, float]],
    n_fft: int = 1024,
    hop: int = 220,
) -> tuple[list[int], dict[str, list[float]], int]:
    """Hann 窗 STFT，按频带求“每频点平均功率”的 dB 序列。

    比级联 biquad 带通的频带隔离更干净（Hann 旁瓣低、频点分辨率高），
    适合做相邻频带相对变化检测。返回 (帧中心样本, {band: dB 序列}, n_fft)。
    """
    n = len(x)
    n_fft = 1 << (max(1, n_fft - 1).bit_length())  # 向上取 2 的幂
    if n_fft > n:
        n_fft = 1 << (max(1, n).bit_length() - 1)
    window = [0.5 * (1.0 - math.cos(2.0 * math.pi * i / n_fft)) for i in range(n_fft)]
    freqs = [k * sr / n_fft for k in range(n_fft // 2 + 1)]
    band_bins: dict[str, list[int]] = {}
    for name, (lo, hi) in bands.items():
        band_bins[name] = [k for k, f in enumerate(freqs) if lo <= f <= hi]

    centers: list[int] = []
    out_db: dict[str, list[float]] = {name: [] for name in bands}
    eps = 1e-12
    for start in range(0, max(1, n - n_fft + 1), hop):
        frame = [complex(x[start + i] * window[i], 0.0) for i in range(n_fft)]
        spec = fft_radix2(frame)
        centers.append(start + n_fft // 2)
        for name, bins in band_bins.items():
            if not bins:
                out_db[name].append(-120.0)
                continue
            power_sum = 0.0
            for k in bins:
                power_sum += (spec[k].real ** 2 + spec[k].imag ** 2)
            mean_power = power_sum / len(bins)
            out_db[name].append(10.0 * math.log10(mean_power + eps))
    return centers, out_db, n_fft
