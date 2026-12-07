"""低频范围提取与控制网格。

纯标准库实现：
  * RBJ Cookbook 二阶 Biquad（低通/高通，Q=0.707 级联成带通）
  * 在源采样率上单遍滤波 + 滑动平方和，按固定更新率的锚点采样计算 RMS
  * 控制帧 -> 源音频采样号的网格映射

网格约定（所有输出共用）：
  第 k 个控制帧的名义时间 t_k = k / update_rate 秒；
  对应源采样锚点 s_k = round(k * sample_rate / update_rate)，且 s_k < n_samples。
  该帧的分析窗为以 s_k 为右端点的 trailing 窗 [max(0, s_k-W+1), s_k]。
"""

from __future__ import annotations

import math
from dataclasses import dataclass

from .wavio import WavInfo


class Biquad:
    """直接 I 型二阶滤波器：y = B0*x + B1*x1 + B2*x2 - A1*y1 - A2*y2。"""

    __slots__ = ("b0", "b1", "b2", "a1", "a2", "x1", "x2", "y1", "y2")

    def __init__(self, b0: float, b1: float, b2: float, a1: float, a2: float):
        self.b0 = b0
        self.b1 = b1
        self.b2 = b2
        self.a1 = a1
        self.a2 = a2
        self.x1 = self.x2 = 0.0
        self.y1 = self.y2 = 0.0

    def reset(self) -> None:
        self.x1 = self.x2 = self.y1 = self.y2 = 0.0

    def process(self, x: float) -> float:
        y = (
            self.b0 * x
            + self.b1 * self.x1
            + self.b2 * self.x2
            - self.a1 * self.y1
            - self.a2 * self.y2
        )
        self.x2 = self.x1
        self.x1 = x
        self.y2 = self.y1
        self.y1 = y
        return y


def _biquad_coeffs(kind: str, f0: float, sr: float, q: float = 0.7071067811865476):
    w0 = 2.0 * math.pi * f0 / sr
    cw = math.cos(w0)
    sw = math.sin(w0)
    alpha = sw / (2.0 * q)
    if kind == "lowpass":
        b0 = (1.0 - cw) / 2.0
        b1 = 1.0 - cw
        b2 = (1.0 - cw) / 2.0
    elif kind == "highpass":
        b0 = (1.0 + cw) / 2.0
        b1 = -(1.0 + cw)
        b2 = (1.0 + cw) / 2.0
    else:
        raise ValueError(f"未知滤波器类型: {kind}")
    a0 = 1.0 + alpha
    a1 = -2.0 * cw
    a2 = 1.0 - alpha
    return b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0


def make_lowpass(freq_hz: float, sr: float) -> Biquad:
    return Biquad(*_biquad_coeffs("lowpass", freq_hz, sr))


def make_highpass(freq_hz: float, sr: float) -> Biquad:
    return Biquad(*_biquad_coeffs("highpass", freq_hz, sr))


def make_bandpass(low_hz: float, high_hz: float, sr: float) -> list[Biquad]:
    """[low_hz, high_hz] 带通：高通(low) 串联 低通(high)，各取 Butterworth Q。"""
    if low_hz <= 0 or high_hz <= low_hz:
        raise ValueError(f"低频范围无效: low={low_hz}, high={high_hz}（需 0 < low < high）")
    if high_hz >= sr / 2.0:
        raise ValueError(
            f"高频截止 {high_hz} Hz 超过奈奎斯特频率 {sr / 2.0:.0f} Hz"
        )
    return [make_highpass(low_hz, sr), make_lowpass(high_hz, sr)]


@dataclass
class ControlGrid:
    rate: float            # 控制更新率 Hz
    sample_rate: int
    n_samples: int
    frames: int             # K
    anchors: list[int]      # 每帧源采样锚点 s_k
    times_ms: list[float]   # 每帧名义时间 k*1000/rate
    win_starts: list[int]   # 分析窗起点
    win_ends: list[int]     # 分析窗终点（= anchors）
    window_samples: int

    def frame_at_ms(self, t_ms: float) -> int:
        """名义时间 t_ms 对应的第一个帧下标（t_k >= t_ms），越界返回 K。"""
        # times_ms 等距，直接算更快；留二分作为通用兜底
        k = int(math.ceil(t_ms * self.rate / 1000.0 - 1e-9))
        if k < 0:
            return 0
        if k >= self.frames:
            return self.frames
        return k

    def sample_at_ms(self, t_ms: float) -> int:
        k = min(self.frame_at_ms(t_ms), self.frames - 1)
        return self.anchors[k]


def build_grid(info: WavInfo, update_rate: float, window_ms: float) -> ControlGrid:
    if update_rate <= 0:
        raise ValueError(f"更新率必须为正数: {update_rate}")
    if update_rate > info.sample_rate:
        raise ValueError(
            f"更新率 {update_rate} Hz 高于音频采样率 {info.sample_rate} Hz"
        )
    if window_ms <= 0:
        raise ValueError(f"分析窗时长必须为正数: {window_ms}")

    n = info.nframes
    sr = info.sample_rate
    anchors: list[int] = []
    k = 0
    while True:
        s = int(round(k * sr / update_rate))
        if s >= n:
            break
        anchors.append(s)
        k += 1
    if not anchors:
        raise ValueError("音频时长为 0，无法建立控制网格")

    times_ms = [k * 1000.0 / update_rate for k in range(len(anchors))]
    win = max(1, int(round(window_ms * sr / 1000.0)))
    win_starts = [max(0, s - win + 1) for s in anchors]
    win_ends = list(anchors)
    return ControlGrid(
        rate=float(update_rate),
        sample_rate=sr,
        n_samples=n,
        frames=len(anchors),
        anchors=anchors,
        times_ms=times_ms,
        win_starts=win_starts,
        win_ends=win_ends,
        window_samples=win,
    )


def extract_band_rms(channel, grid: ControlGrid, low_hz: float, high_hz: float) -> list[float]:
    """单遍滤波 + 滑动窗平方和，返回每个控制帧的带内 RMS（线性幅值）。"""
    filters = make_bandpass(low_hz, high_hz, grid.sample_rate)
    win = grid.window_samples
    ring = [0.0] * win          # 环形保存最近 win 个 y^2
    roll = 0.0                  # 当前窗内 y^2 之和
    rms = [0.0] * grid.frames
    ai = 0
    k_anchor = grid.anchors
    n = len(channel)

    for i in range(n):
        x = float(channel[i])
        y = x
        for f in filters:
            y = f.process(y)
        y2 = y * y
        slot = i % win
        roll += y2 - ring[slot]
        ring[slot] = y2
        count = win if i + 1 >= win else i + 1
        if ai < grid.frames and i == k_anchor[ai]:
            rms[ai] = math.sqrt(max(0.0, roll) / count)
            ai += 1
    return rms


def map_intensity(rms: float, gate: float, full: float, curve: float = 1.0) -> float:
    """RMS -> 归一化触发强度 [0,1]：gate 以下为 0，full 处为 1，再做 gamma。"""
    if full <= gate:
        raise ValueError(f"强度映射要求 full({full}) > gate({gate})")
    x = (rms - gate) / (full - gate)
    if x < 0.0:
        x = 0.0
    elif x > 1.0:
        x = 1.0
    if curve != 1.0:
        x = x ** curve
    return x
