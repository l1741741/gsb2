"""从 ESF 导出清晰度曲线 SFR (即 MTF)。

流程与 ISO 12233 斜边法一致:
  ESF (居中/补零到固定长度) -> 四阶有限差分得 LSF -> Hamming 加窗
  -> FFT -> 取幅值并按直流归一 -> 两项 sinc 校正:
     1. 有限差分引入的 sinc(pi f/q) 响应;
     2. 采样箱平均 (像素孔径) 引入的 sinc(pi f) 响应 (f 单位为每像素周期数)。
频率轴以每输入像素周期数 (cycles/pixel) 表示, 奈奎斯特为 0.5。
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .config import MeasurementConfig
from .esf import ESF


@dataclass(frozen=True)
class MTFResult:
    frequency_cpp: np.ndarray       # 0..0.5 cycles/pixel
    mtf: np.ndarray                 # 归一化 MTF (直流=1)
    mtf_raw: np.ndarray             # 未做 sinc 校正的原始 FFT 幅值
    usable_frequency_cpp: float     # 噪声门限内可用的最高频率
    mtf50_cpp: float | None         # 首次降到 0.5 的频率 (线性插值)
    mtf50_status: str               # "ok" / "not_reached_in_usable_range"
    mtf_at_nyquist: float
    n_padded_bins: int
    polarity: str                   # "dark_to_light" / "light_to_dark" (沿距离增大方向)


def _center_and_pad(esf: ESF, target: int = 64) -> tuple[np.ndarray, int]:
    """把 ESF 归一化并搬到以边 (距离 0) 为中心的 target 长数组, 两端补零。

    先减去暗平台并按对比度归一 (暗侧 -> 0, 亮侧 -> 1), 再减去 0.5 使信号
    关于零居中。这样 FFT 补零不会在两端制造非零平台的人为跳变,
    且正反极性走完全对称的路径, 消除极性相关的频谱污染。

    要求 target 为 4 的倍数 (四阶差分需要), 且不短于 ESF 箱数。
    """
    n = esf.n_valid_bins
    size = max(target, int(np.ceil(n / 4) * 4))
    # 用两端各 5% 的箱中位数估计平台, 抗噪且无需依赖外部质量统计。
    k = max(2, n // 20)
    dark = float(np.median(esf.mean[:k]))
    light = float(np.median(esf.mean[-k:]))
    if light <= dark:
        # 反向 ESF (沿距离增大方向由亮到暗): 交换两端平台定义。
        dark, light = light, dark
    contrast = light - dark
    if contrast <= 0.0:
        raise ValueError("ESF 两端平台无差异, 无法归一化")
    normalized = (esf.mean - dark) / contrast - 0.5

    out = np.zeros(size, dtype=np.float64)
    centers = esf.bin_centers
    q_step = float(centers[1] - centers[0])
    # 距离 0 对应的箱下标 (浮点), 居中放到 size/2。
    zero_idx = (0.0 - centers[0]) / q_step
    shift = size / 2.0 - zero_idx
    src = np.arange(n)
    dst = np.rint(src + shift).astype(np.int64)
    keep = (dst >= 0) & (dst < size)
    out[dst[keep]] = normalized[keep]
    return out, size


def compute_mtf(esf: ESF, cfg: MeasurementConfig) -> MTFResult:
    q = cfg.bins_per_pixel
    padded, n = _center_and_pad(esf)

    # 四阶中心差分 (Burns/ISO 常用系数 1,1,-1,-1)。
    diff = np.zeros(n)
    diff[: n - 2] = padded[2:] - padded[:-2]
    diff[: n - 3] += padded[3:] - padded[:-3]
    lsf = diff

    window = np.hamming(n)
    spectrum = np.fft.rfft(lsf * window)
    raw = np.abs(spectrum)
    if raw[0] <= 0.0:
        raise ValueError("LSF 直流分量为 0, 无法归一化 MTF")
    raw = raw / raw[0]

    freqs_q = np.fft.rfftfreq(n, d=1.0)          # 单位: 每采样箱周期数
    # 每像素有 q 个箱 -> 每像素周期数 = 每箱周期数 * q
    # (箱间距 1/q px, 周期 1/f_bin 个箱 = 1/(q*f_bin) px)。
    freqs = freqs_q * q                           # 单位: 每输入像素周期数
    with np.errstate(divide="ignore", invalid="ignore"):
        corr_diff = np.sinc(freqs_q)              # np.sinc 是归一化 sinc: sin(pi x)/(pi x)
        corr_pixel = np.sinc(freqs)
    corr = corr_diff * corr_pixel
    corr[corr <= 1e-9] = np.nan
    mtf = raw / corr
    mtf = np.nan_to_num(mtf, nan=0.0, posinf=0.0, neginf=0.0)
    # 归一化点重新锚定到直流, 消除数值漂移。
    mtf = mtf / mtf[0]

    in_report = freqs <= cfg.max_frequency_cpp + 1e-12
    freqs_rep = freqs[in_report]
    mtf_rep = mtf[in_report]
    raw_rep = raw[in_report]

    # 可用频率: 首次低于噪声门限处截断; 全程在门限之上则用到报告上限。
    below = np.where(mtf_rep < cfg.mtf_noise_floor)[0]
    if below.size > 0:
        usable_idx = int(below[0])
        usable_f = float(freqs_rep[usable_idx])
    else:
        usable_idx = freqs_rep.size - 1
        usable_f = float(freqs_rep[-1])

    mtf50, status = _interpolate_crossing(freqs_rep[: usable_idx + 1],
                                          mtf_rep[: usable_idx + 1], 0.5)
    nyq = float(mtf_rep[np.argmin(np.abs(freqs_rep - 0.5))])
    polarity = ("dark_to_light"
                if esf.mean[-1] >= esf.mean[0] else "light_to_dark")

    return MTFResult(
        frequency_cpp=freqs_rep,
        mtf=mtf_rep,
        mtf_raw=raw_rep,
        usable_frequency_cpp=usable_f,
        mtf50_cpp=mtf50,
        mtf50_status=status,
        mtf_at_nyquist=nyq,
        n_padded_bins=n,
        polarity=polarity,
    )


def _interpolate_crossing(freqs: np.ndarray, mtf: np.ndarray,
                          level: float) -> tuple[float | None, str]:
    """找 MTF 首次降到 level 的频率, 在相邻频率点之间做线性插值。"""
    for i in range(1, mtf.size):
        if mtf[i - 1] >= level > mtf[i]:
            f0, f1 = freqs[i - 1], freqs[i]
            m0, m1 = mtf[i - 1], mtf[i]
            if m0 == m1:
                return float(f0), "ok"
            frac = (m0 - level) / (m0 - m1)
            return float(f0 + frac * (f1 - f0)), "ok"
    return None, "not_reached_in_usable_range"
