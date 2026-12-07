"""单声道单音基频跟踪。

检测方法：McLeod Pitch Method（归一化平方差函数 NSDF + 峰点抛物线插值），
对纯人声/单音乐器的稳定长音比较稳健，并自带 [0,1] 的清晰度置信度。

输出三态（区间外另有“排除”态）：
- SILENCE 无声：帧 RMS 低于噪声门限
- UNVOICED 无可靠音高：有声但清晰度不足，或频率落在用户给定范围之外
- VOICED 可修正：置信度与频率范围都通过

倍频误判保护（需求：单次倍频误判不要把长音推高一个八度）：
1. 时间中值滤波先抹掉孤立跳变；
2. 以段内局部中值为基准，对恰好落在 2 倍/1/2 倍附近的单帧做八度纠正；
3. 纠正后仍远离基准（非八度关系）的帧降级为 UNVOICED，不参与修正。
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum

import numpy as np


class FrameState(str, Enum):
    SILENCE = "silence"        # 无声
    UNVOICED = "unvoiced"      # 有声但无可靠音高
    VOICED = "voiced"          # 可修正
    EXCLUDED = "excluded"      # 标注区间之外，不分析


@dataclass
class PitchFrame:
    index: int
    center: int                 # 帧中心采样号
    time: float                 # 秒
    f0: float                   # Hz；不可靠时为 0.0
    clarity: float              # [0,1]
    rms: float
    state: FrameState
    in_segment: bool
    octave_fixed: bool = False  # 该帧是否经过八度纠正


@dataclass
class PitchTrack:
    frames: list[PitchFrame]
    sample_rate: int
    frame_size: int
    hop: int
    f_min: float
    f_max: float
    silence_rms: float
    clarity_threshold: float

    @property
    def centers(self) -> np.ndarray:
        return np.array([f.center for f in self.frames], dtype=np.int64)

    def f0_array(self) -> np.ndarray:
        return np.array([f.f0 for f in self.frames], dtype=np.float64)

    def state_array(self) -> np.ndarray:
        return np.array([f.state.value for f in self.frames])


def _autocorrelation(x: np.ndarray) -> np.ndarray:
    """有偏自相关 r(tau)=sum_j x_j x_{j+tau}（不除以 N）。

    与 NSDF 的能量窗项 m(tau)=sum(x_j^2+x_{j+tau}^2) 保持同一量纲，
    tau=0 时二者相等，d(0)=0。
    """
    n = x.size
    fft_size = 1 << (2 * n - 2).bit_length()
    spec = np.fft.rfft(x, fft_size)
    ac = np.fft.irfft(spec * np.conj(spec), fft_size)[:n]
    return ac


def _nsdf(x: np.ndarray) -> np.ndarray:
    """McLeod 归一化平方差函数（NSDF），取值 [-1,1]，tau=0 时为 1。

    r(tau)=sum_j x_j x_{j+tau}，m(tau)=sum_j (x_j^2 + x_{j+tau}^2)，
    d(tau)=2 r(tau) / m(tau)。
    差值函数 n(tau)=m(tau)-2r(tau) 非负，故 |d|<=1；
    周期信号在基频周期处出现接近 1 的主峰。
    """
    n = x.size
    r = _autocorrelation(x)
    sq = x * x
    c = np.concatenate(([0.0], np.cumsum(sq)))
    total = c[n]
    # m(tau) = 前 n-tau 项平方和 + 后 n-tau 项平方和
    #        = (total - c[tau]) + (c[n] - c[tau])
    m = 2.0 * total - 2.0 * c[:n]
    with np.errstate(divide="ignore", invalid="ignore"):
        d = np.where(m > 1e-12, 2.0 * r / np.maximum(m, 1e-12), 0.0)
    return d


def _parabolic_peak(d: np.ndarray, k: int) -> tuple[float, float]:
    """峰点抛物线插值，返回（亚采样 lag, 插值峰值）。"""
    if k <= 0 or k >= d.size - 1:
        return float(k), float(d[k])
    a, b, c = d[k - 1], d[k], d[k + 1]
    denom = a + c - 2.0 * b
    if abs(denom) < 1e-12:
        return float(k), b
    shift = 0.5 * (a - c) / denom
    shift = float(np.clip(shift, -1.0, 1.0))
    peak = b - 0.25 * (a - c) * shift
    return k + shift, peak


def mpm_pitch(
    frame: np.ndarray,
    sample_rate: int,
    f_min: float,
    f_max: float,
) -> tuple[float, float]:
    """单帧 MPM 检测，返回 (f0_hz, clarity)；不可靠时 f0=0。

    选峰规则：取超过“最高峰值 × 阈值”的最早非负过零后峰点，
    优先低基频，天然抑制高八度误判。
    """
    d = _nsdf(frame)
    n = frame.size
    # 向内取整，保证整个搜索窗口（含抛物线插值 ±1 采样）都在频率范围内
    lag_min = max(2, int(np.ceil(sample_rate / f_max)) + 1)
    lag_max = min(n - 3, int(np.floor(sample_rate / f_min)) - 1)
    if lag_max <= lag_min + 2:
        return 0.0, 0.0

    search = d[lag_min:lag_max]
    # 非负过零点之后再开始找峰，避免主瓣附近的假峰
    positive = np.where(search > 0.0)[0]
    if positive.size == 0:
        return 0.0, 0.0
    start = positive[0]
    sub = search[start:]
    if sub.size < 3:
        return 0.0, 0.0

    peak_idx, peak_val = [], []
    for i in range(1, sub.size - 1):
        if sub[i] > sub[i - 1] and sub[i] >= sub[i + 1] and sub[i] > 0.0:
            peak_idx.append(i + start + lag_min)
            peak_val.append(sub[i])
    if not peak_idx:
        return 0.0, 0.0

    peak_val_arr = np.array(peak_val)
    highest = float(peak_val_arr.max())
    cutoff = highest * 0.8  # MPM 经验阈值
    chosen = None
    for k, v in zip(peak_idx, peak_val):
        if v >= cutoff:
            chosen = k
            break
    if chosen is None:
        return 0.0, float(highest)

    lag_fine, clarity = _parabolic_peak(d, chosen)
    f0 = sample_rate / lag_fine
    if not (f_min <= f0 <= f_max):
        return 0.0, float(np.clip(clarity, 0.0, 1.0))
    return float(f0), float(np.clip(clarity, 0.0, 1.0))


def track_pitch(
    samples: np.ndarray,
    sample_rate: int,
    segments: list[tuple[int, int]],
    f_min: float = 60.0,
    f_max: float = 1200.0,
    frame_ms: float = 40.0,
    hop_ms: float = 10.0,
    clarity_threshold: float = 0.6,
    silence_db: float = -55.0,
    median_frames: int = 5,
) -> PitchTrack:
    """对各标注区间做逐帧基频跟踪，区间外标记为 EXCLUDED。

    segments: [(start, end), ...]，半开区间，互不重叠。
    帧中心按统一 hop 网格对齐，保证后续变调采样比率平滑插值。
    """
    n = samples.size
    frame_size = int(round(sample_rate * frame_ms / 1000.0))
    hop = max(1, int(round(sample_rate * hop_ms / 1000.0)))
    half = frame_size // 2
    silence_rms = 10.0 ** (silence_db / 20.0)

    in_seg = np.zeros(n, dtype=bool)
    for s, e in segments:
        in_seg[s:e] = True

    frames: list[PitchFrame] = []
    # 统一网格的帧中心，覆盖全文件，区间外的帧直接排除
    centers = np.arange(half, n - half, hop, dtype=np.int64)
    window = np.hanning(frame_size).astype(np.float64)

    for idx, c in enumerate(centers):
        frame = samples[c - half:c + half] * window
        rms = float(np.sqrt(np.mean(frame * frame)))
        base = PitchFrame(
            index=idx,
            center=int(c),
            time=float(c) / sample_rate,
            f0=0.0,
            clarity=0.0,
            rms=rms,
            state=FrameState.EXCLUDED,
            in_segment=bool(in_seg[c]),
        )
        if not in_seg[c]:
            frames.append(base)
            continue
        if rms < silence_rms:
            base.state = FrameState.SILENCE
            frames.append(base)
            continue
        f0, clarity = mpm_pitch(frame, sample_rate, f_min, f_max)
        base.clarity = clarity
        if f0 <= 0.0 or clarity < clarity_threshold:
            base.state = FrameState.UNVOICED
            frames.append(base)
            continue
        base.f0 = f0
        base.state = FrameState.VOICED
        frames.append(base)

    track = PitchTrack(
        frames=frames,
        sample_rate=sample_rate,
        frame_size=frame_size,
        hop=hop,
        f_min=f_min,
        f_max=f_max,
        silence_rms=silence_rms,
        clarity_threshold=clarity_threshold,
    )
    _temporal_smoothing(track, segments, median_frames)
    return track


def _temporal_smoothing(
    track: PitchTrack,
    segments: list[tuple[int, int]],
    median_frames: int,
) -> None:
    """每段独立处理：中值滤波 → 八度保护 → 远偏离降级。"""
    radius = max(1, median_frames // 2)
    centers = track.centers
    frames = track.frames

    for seg_start, seg_end in segments:
        idx = np.where((centers >= seg_start) & (centers < seg_end))[0]
        if idx.size == 0:
            continue
        seg_frames = [frames[i] for i in idx]
        voiced = [f for f in seg_frames if f.state == FrameState.VOICED]
        if len(voiced) < 3:
            continue

        # 1) 时间中值（仅在浊音帧之间做，无声/无音高帧不参与）
        raw = [f.f0 if f.state == FrameState.VOICED else np.nan for f in seg_frames]
        valid_vals = [v for v in raw if not np.isnan(v)]
        global_med = float(np.median(valid_vals))

        smoothed: list[float] = []
        for j, v in enumerate(raw):
            if np.isnan(v):
                smoothed.append(np.nan)
                continue
            window_vals = [
                raw[k]
                for k in range(max(0, j - radius), min(len(raw), j + radius + 1))
                if not np.isnan(raw[k])
            ]
            smoothed.append(float(np.median(window_vals)) if window_vals else v)

        # 2a) 全局中值锚定的八度保护。
        # 稳定长音的全局中值是可靠参照；短簇（2~3 帧）的高/低八度误判
        # 会把局部中值一起带走，只有全局锚点能识别“整簇相对长音是倍频”。
        # 要求该频率在全段只占少数（<25%），避免把真正的八度跳音误纠正。
        n_valid = len(valid_vals)
        for j, f in enumerate(seg_frames):
            if f.state != FrameState.VOICED:
                continue
            ratio_g = f.f0 / global_med
            if 1.94 <= ratio_g <= 2.06:
                share = sum(
                    1 for v in valid_vals
                    if 1.94 <= v / global_med <= 2.06
                ) / n_valid
                if share < 0.25:
                    f.f0 = f.f0 * 0.5
                    f.octave_fixed = True
            elif 0.47 <= ratio_g <= 0.53:
                share = sum(
                    1 for v in valid_vals
                    if 0.47 <= v / global_med <= 0.53
                ) / n_valid
                if share < 0.25:
                    f.f0 = f.f0 * 2.0
                    f.octave_fixed = True

        # 2b) 局部中值的单帧八度保护（针对未被全局规则覆盖的孤立跳变）
        for j, f in enumerate(seg_frames):
            if f.state != FrameState.VOICED:
                continue
            local = smoothed[j] if not np.isnan(smoothed[j]) else global_med
            ratio = f.f0 / local
            if not f.octave_fixed and 0.47 <= ratio <= 0.53:
                f.f0 = f.f0 * 2.0
                f.octave_fixed = True
            elif not f.octave_fixed and 1.94 <= ratio <= 2.06:
                f.f0 = f.f0 * 0.5
                f.octave_fixed = True
            # 3) 非八度关系且偏离局部中值超过 50%，认为不可靠
            if not f.octave_fixed and (f.f0 < local / 1.5 or f.f0 > local * 1.5):
                f.state = FrameState.UNVOICED
                f.f0 = 0.0
