# -*- coding: utf-8 -*-
"""纯标准库 DSP 基础：FFT、线性卷积与通用数学。

FFFT 对 2 的幂使用迭代 radix-2 Cooley–Tukey，其余长度用 Bluestein
重采样到 2 的幂，因此任意长度都可处理（本项目的卷积长度本身取 2 的幂，
Bluestein 主要供测试与非标准长度使用）。
"""

from __future__ import annotations

import cmath
import math
from typing import Iterable, List, Sequence

TWO_PI = 2.0 * math.pi


# --------------------------------------------------------------------------- #
# FFT
# --------------------------------------------------------------------------- #
def _fft_radix2(x: Sequence[complex], inverse: bool) -> List[complex]:
    """长度必须为 2 的幂。就地位序重排 + 蝶形运算。"""
    n = len(x)
    a: List[complex] = list(x)

    # 位反转置换
    j = 0
    for i in range(1, n):
        bit = n >> 1
        while j & bit:
            j ^= bit
            bit >>= 1
        j ^= bit
        if i < j:
            a[i], a[j] = a[j], a[i]

    sign = 1.0 if inverse else -1.0
    length = 2
    while length <= n:
        half = length >> 1
        wlen = cmath.exp(complex(0.0, sign * TWO_PI / length))
        for start in range(0, n, length):
            w = complex(1.0, 0.0)
            for k in range(half):
                u = a[start + k]
                v = a[start + k + half] * w
                a[start + k] = u + v
                a[start + k + half] = u - v
                w *= wlen
        length <<= 1

    if inverse:
        inv_n = 1.0 / n
        a = [v * inv_n for v in a]
    return a


def _bluestein(x: Sequence[complex], inverse: bool) -> List[complex]:
    """Bluestein 算法：把任意 n 点 DFT 变为循环卷积。"""
    n = len(x)
    m = next_pow2(2 * n - 1)
    sign = 1.0 if inverse else -1.0

    # a[k] = x[k] * exp(sign * i*pi*k^2/n)
    a = [0j] * m
    for k in range(n):
        phase = sign * math.pi * (k * k) / n
        a[k] = x[k] * cmath.exp(complex(0.0, phase))

    # b[k] = exp(-sign * i*pi*k^2/n)，并按循环卷积需要做周期延拓
    b = [0j] * m
    for k in range(n):
        phase = -sign * math.pi * (k * k) / n
        b[k] = cmath.exp(complex(0.0, phase))
    for k in range(1, n):
        phase = -sign * math.pi * (k * k) / n
        b[m - k] = cmath.exp(complex(0.0, phase))

    fa = _fft_radix2(a, False)
    fb = _fft_radix2(b, False)
    fc = [fa[i] * fb[i] for i in range(m)]
    c = _fft_radix2(fc, True)

    out: List[complex] = []
    for k in range(n):
        phase = sign * math.pi * (k * k) / n
        v = c[k] * cmath.exp(complex(0.0, phase))
        if inverse:
            v /= n
        out.append(v)
    return out


def fft(x: Sequence[complex]) -> List[complex]:
    """正变换 DFT（任意长度）。"""
    n = len(x)
    if n == 0:
        return []
    if n & (n - 1) == 0:
        return _fft_radix2(x, False)
    return _bluestein(x, False)


def ifft(x: Sequence[complex]) -> List[complex]:
    """逆变换 IDFT（任意长度）。"""
    n = len(x)
    if n == 0:
        return []
    if n & (n - 1) == 0:
        return _fft_radix2(x, True)
    return _bluestein(x, True)


def next_pow2(n: int) -> int:
    """不小于 n 的最小 2 的幂。"""
    if n <= 1:
        return 1
    return 1 << (n - 1).bit_length()


# --------------------------------------------------------------------------- #
# 卷积与窗口
# --------------------------------------------------------------------------- #
def fft_convolve(a: Sequence[float], b: Sequence[float]) -> List[float]:
    """线性卷积，结果长度为 ``len(a)+len(b)-1``。"""
    if not a or not b:
        return []
    n = next_pow2(len(a) + len(b) - 1)
    fa = fft([complex(v, 0.0) for v in a] + [0j] * (n - len(a)))
    fb = fft([complex(v, 0.0) for v in b] + [0j] * (n - len(b)))
    fc = [fa[i] * fb[i] for i in range(n)]
    c = ifft(fc)
    full = len(a) + len(b) - 1
    return [v.real for v in c[:full]]


def rfft_energy_spectrum(x: Sequence[float]) -> List[float]:
    """返回单边幅度平方谱 ``|X[k]|^2``，长度为 n//2+1。

    用于 Parseval 能量求和，避免再做一次逆 FFT。
    """
    n = next_pow2(len(x))
    fx = fft([complex(v, 0.0) for v in x] + [0j] * (n - len(x)))
    half = n // 2 + 1
    return [abs(fx[k]) ** 2 for k in range(half)]


def hanning(n: int) -> List[float]:
    """周期 Hanning 窗（n 点）。"""
    if n <= 1:
        return [1.0] * n
    return [0.5 - 0.5 * math.cos(TWO_PI * i / n) for i in range(n)]


# --------------------------------------------------------------------------- #
# 标量与统计
# --------------------------------------------------------------------------- #
def rms(x: Iterable[float]) -> float:
    """均方根；空序列返回 0。"""
    total = 0.0
    count = 0
    for v in x:
        total += v * v
        count += 1
    return math.sqrt(total / count) if count else 0.0


def db(amplitude_ratio: float, floor: float = 1.0e-12) -> float:
    """幅度比转 dB（20log10），对极小值夹取到 ``floor``。"""
    if amplitude_ratio < floor:
        amplitude_ratio = floor
    return 20.0 * math.log10(amplitude_ratio)


def db_energy(energy_ratio: float, floor: float = 1.0e-24) -> float:
    """能量/功率比转 dB（10log10）。"""
    if energy_ratio < floor:
        energy_ratio = floor
    return 10.0 * math.log10(energy_ratio)


def moving_max(x: Sequence[float], half_win: int) -> List[float]:
    """滑动最大值包络（端点缩短窗口），用于峰值检测与可视化。"""
    if half_win <= 0:
        return list(x)
    n = len(x)
    out = [0.0] * n
    for i in range(n):
        lo = max(0, i - half_win)
        hi = min(n, i + half_win + 1)
        peak = 0.0
        for k in range(lo, hi):
            if abs(x[k]) > peak:
                peak = abs(x[k])
        out[i] = peak
    return out


def peak_index(x: Sequence[float], start: int = 0, end: int | None = None) -> int:
    """返回区间内绝对值最大样本的下标。"""
    if end is None:
        end = len(x)
    start = max(0, start)
    end = min(len(x), end)
    best = start
    best_v = -1.0
    for i in range(start, end):
        v = abs(x[i])
        if v > best_v:
            best_v = v
            best = i
    return best


def octave_band_edges(fractions: int = 1) -> List[float]:
    """标称倍频程（默认 1/1）边带频率，Hz。

    基频取 1000 Hz，按 G = 10^(3/10) 向两侧扩展，
    覆盖约 20 Hz–20 kHz。返回升序边带，调用方再按有效频带裁剪。
    """
    g = 10.0 ** (3.0 / (10.0 * fractions))
    centers: List[float] = []
    f = 1000.0
    while f >= 19.0:
        centers.append(f)
        f /= g
    centers.reverse()
    f = 1000.0 * g
    while f <= 21000.0:
        centers.append(f)
        f *= g
    edges = [c / math.sqrt(g) for c in centers]
    edges.append(centers[-1] * math.sqrt(g))
    return edges
