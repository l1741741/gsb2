# -*- coding: utf-8 -*-
"""对数扫频（log-sweep / ESS）生成与频域反卷积。

采用 Farina 方法的频域形式：先把参考扫频 ``s`` 零填充到
``M >= 2N-1``（N 为扫频长度）再求 DFT 得 ``S``，构造共轭反滤波器
``H = conj(S) / (|S|^2 + eps)``，逆变换后截断回 N 点。**必须在
填充后的 M 点频域求逆**，否则 N 点循环逆滤波器的时域会在样本 0
与 N 处各产生一个对称相关峰，前置静音较长时会误选，表现为负延迟
与信噪比崩塌。现场段 ``x`` 与该反滤波器做完整线性卷积即得脉冲响应。

时间基准约定（详见 report 输出）：以参考扫频内部时间为零点。
线性逆滤波器长度为 M（不小于 2N-1 的最小 2 的幂，N 为扫频长度），
零延迟直达峰位于反卷积结果下标 ``M``；现场扫频相对参考每延迟
``d`` 个样本，峰右移 ``d``，下标到时间的映射保持严格线性。
"""

from __future__ import annotations

import math
from typing import List, Sequence

from . import dsp

TWO_PI = 2.0 * math.pi


def make_log_sweep(
    sample_rate: int,
    duration: float,
    f0: float = 20.0,
    f1: float | None = None,
    amplitude: float = 0.8,
) -> List[float]:
    """生成指数对数扫频。

    相位公式::

        phi(t) = 2*pi*f0*T/ln(f1/f0) * (exp(t/T*ln(f1/f0)) - 1)
    """
    if f1 is None:
        f1 = sample_rate / 2.0 * 0.95
    if not (0.0 < f0 < f1 <= sample_rate / 2.0):
        raise ValueError(f"扫频频率边界非法: f0={f0}, f1={f1}")

    n = int(round(duration * sample_rate))
    if n < 16:
        raise ValueError("扫频过短（样本数 < 16）")

    ratio = f1 / f0
    ln_ratio = math.log(ratio)
    t_scale = TWO_PI * f0 * n / ln_ratio

    out: List[float] = []
    for i in range(n):
        t_norm = i / n
        phase = t_scale * (math.exp(t_norm * ln_ratio) - 1.0)
        out.append(amplitude * math.sin(phase))
    return out


def inverse_filter(
    sweep_sig: Sequence[float], reg: float = 1.0e-6
) -> List[float]:
    """频域共轭反滤波器（实序列，返回长度 M 的时域实信号）。

    扫频先零填充到 ``M = 2^ceil(log2(2N-1))`` 再求逆，得到线性
    （非循环）逆滤波器并**保留完整 M 点**：截断回 N 会引入时域
    混叠，在相关峰之外制造强伪峰。零延迟相关峰唯一位于下标
    ``M-1``，长前置静音下也不会出现别名峰。
    ``reg`` 相对 ``max(|S|^2)`` 给出正则地板，避免扫频带外的
    频点被过度放大。
    """
    n = len(sweep_sig)
    m = dsp.next_pow2(2 * n - 1)
    padded = [complex(v, 0.0) for v in sweep_sig] + [0j] * (m - n)
    spec = dsp.fft(padded)
    power = [abs(v) ** 2 for v in spec]
    floor = reg * max(power)
    inv_spec = [spec[k].conjugate() / (power[k] + floor) for k in range(m)]
    ir = dsp.ifft(inv_spec)
    return [v.real for v in ir]


def deconvolve(
    field: Sequence[float], ref_filter: Sequence[float]
) -> List[float]:
    """用预计算的反滤波器对现场段做线性卷积反卷积。

    返回长度 ``len(field)+len(ref_filter)-1`` 的完整线性卷积，
    不做循环截断，保证延迟下标可线性映射回原文件时间。
    """
    return dsp.fft_convolve(field, ref_filter)


def reference_peak_index(ref_sweep: Sequence[float]) -> int:
    """零延迟直达峰下标（线性逆滤波器下为 ``M``）。

    M 为 ``inverse_filter`` 使用的零填充长度，即不小于
    ``2N-1`` 的最小 2 的幂（N 为扫频长度）。相关峰在两信号最后
    一个样本对齐（零滞后）时取得，对应卷积下标 M；延迟 d 样本
    则峰移到 M+d，映射严格线性。
    """
    return dsp.next_pow2(2 * len(ref_sweep) - 1)


def sweep_bandwidth_edges(
    f0: float, f1: float, sample_rate: int, fractions: int = 1
) -> List[tuple[float, float, float]]:
    """落在扫频带宽内的标称倍频程频带列表 ``(f_low, f_center, f_high)``。

    完全落在 [f0, f1] 内的频带才保留；边界频带由调用方在报告中标注。
    """
    edges = dsp.octave_band_edges(fractions)
    nyq = sample_rate / 2.0
    bands: List[tuple[float, float, float]] = []
    for lo, hi in zip(edges[:-1], edges[1:]):
        if hi <= nyq and lo >= f0 and hi <= f1:
            center = math.sqrt(lo * hi)
            bands.append((lo, center, hi))
    return bands
