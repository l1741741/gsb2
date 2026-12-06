"""纯标准库 radix-2 FFT / 频谱工具（无 numpy 依赖）。

只要求长度为 2 的幂；音频分析窗口统一取 2 的幂。
"""

from __future__ import annotations

import cmath
import math
from typing import Sequence


def fft_inplace(re: list[float], im: list[float], inverse: bool = False) -> None:
    """迭代式 Cooley-Tukey radix-2 FFT，原地变换。"""
    n = len(re)
    if n <= 1:
        return
    if n & (n - 1):
        raise ValueError(f"FFT 长度必须是 2 的幂，收到 {n}")

    # 位反转排列
    j = 0
    for i in range(1, n):
        bit = n >> 1
        while j & bit:
            j ^= bit
            bit >>= 1
        j ^= bit
        if i < j:
            re[i], re[j] = re[j], re[i]
            im[i], im[j] = im[j], im[i]

    length = 2
    sign = 1.0 if inverse else -1.0
    while length <= n:
        half = length >> 1
        ang = sign * 2.0 * math.pi / length
        wlr = math.cos(ang)
        wli = math.sin(ang)
        for start in range(0, n, length):
            wr, wi = 1.0, 0.0
            for j in range(start, start + half):
                ur, ui = re[j], im[j]
                vr = re[j + half] * wr - im[j + half] * wi
                vi = re[j + half] * wi + im[j + half] * wr
                re[j] = ur + vr
                im[j] = ui + vi
                re[j + half] = ur - vr
                im[j + half] = ui - vi
                nwr = wr * wlr - wi * wli
                nwi = wr * wli + wi * wlr
                wr, wi = nwr, nwi
        length <<= 1

    if inverse:
        inv = 1.0 / n
        for i in range(n):
            re[i] *= inv
            im[i] *= inv


def hann_window(n: int, periodic: bool = True) -> list[float]:
    """Hann 窗。periodic=True（STFT/FFT 常用）端点为 0 且周期连续。"""
    denom = n if periodic else max(1, n - 1)
    return [0.5 * (1.0 - math.cos(2.0 * math.pi * i / denom)) for i in range(n)]


def amplitude_spectrum(
    samples: Sequence[float],
    fs: int,
    nfft: int | None = None,
    window: str = "hann",
) -> tuple[list[float], list[float]]:
    """返回单边幅度谱估计 (freqs_hz, amplitudes_peak)。

    对 Hann 窗按相干增益 0.5 校正，正弦分量的幅值估计接近其峰值振幅。
    """
    n = len(samples)
    if nfft is None:
        nfft = 1
        while nfft < n:
            nfft <<= 1
    if nfft < n:
        raise ValueError("nfft 不能小于样本数")
    if nfft & (nfft - 1):
        raise ValueError("nfft 必须是 2 的幂")

    if window == "hann":
        w = hann_window(n, periodic=True)
    elif window in ("none", None):
        w = [1.0] * n
    else:
        raise ValueError(f"未知窗 {window}")

    re = [0.0] * nfft
    im = [0.0] * nfft
    wsum = 0.0
    for i in range(n):
        re[i] = float(samples[i]) * w[i]
        wsum += w[i]
    fft_inplace(re, im, inverse=False)

    half = nfft // 2 + 1
    freqs = [i * fs / nfft for i in range(half)]
    # 单边：直流/奈奎斯特不翻倍，其余 ×2；再按窗相干增益校正。
    scale = 2.0 / wsum if wsum > 0 else 1.0
    amps: list[float] = []
    for i in range(half):
        mag = math.hypot(re[i], im[i])
        if i == 0 or i == nfft // 2:
            amps.append(mag / wsum if wsum else mag)
        else:
            amps.append(mag * scale)
    return freqs, amps


def frame_magnitudes(
    samples: Sequence[float],
    fs: int,
    frame: int = 2048,
    hop: int = 512,
) -> tuple[list[float], list[list[float]]]:
    """STFT 幅度矩阵（Hann 窗），返回每帧起始绝对采样与幅度行。"""
    if frame & (frame - 1):
        # 退化为不超过 frame 的最大 2 次幂
        p = 1
        while p * 2 <= frame:
            p *= 2
        frame = p
    win = hann_window(frame, periodic=True)
    win_sum = sum(win)
    starts: list[float] = []
    rows: list[list[float]] = []
    n = len(samples)
    start = 0
    while start + frame <= n:
        re = [samples[start + i] * win[i] for i in range(frame)]
        im = [0.0] * frame
        fft_inplace(re, im)
        half = frame // 2 + 1
        row = [0.0] * half
        for i in range(half):
            mag = math.hypot(re[i], im[i])
            row[i] = mag * (2.0 / win_sum) if 0 < i < frame // 2 else mag / win_sum
        starts.append(float(start))
        rows.append(row)
        start += hop
    return starts, rows


def db(amplitude: float, floor: float = 1e-12) -> float:
    return 20.0 * math.log10(max(amplitude, floor))


def interpolate_peak(freqs: Sequence[float], amps: Sequence[float], idx: int) -> tuple[float, float]:
    """在 bin idx 附近做抛物线插值，返回 (频率, 幅度)。"""
    if idx <= 0 or idx >= len(amps) - 1:
        return freqs[idx], amps[idx]
    a, b, c = amps[idx - 1], amps[idx], amps[idx + 1]
    denom = a - 2.0 * b + c
    if abs(denom) < 1e-30:
        return freqs[idx], b
    delta = 0.5 * (a - c) / denom  # -0.5..0.5 左右
    bin_hz = freqs[1] - freqs[0]
    f = freqs[idx] + delta * bin_hz
    amp = b - 0.25 * (a - c) * delta
    return f, max(amp, 0.0)
