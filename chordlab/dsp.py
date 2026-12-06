"""逐帧声学特征：加窗 FFT、谱峰→音高匹配、多音基音追踪与音名证据。

核心思路（适合独奏键盘这类有明确键音的素材）：
1. 重叠短窗（默认约 190 ms、约 75% 重叠）做 Hann + FFT；
2. 在幅度谱上找局部峰并做抛物线插值，把谱峰频率映射到最近 MIDI 音高
   （容差约 0.5 半音），取该峰能量作为该键音的基频证据——
   不直接在每个 MIDI 频率处插值，以免相邻半音的窗瓣泄漏被当成新键音；
3. 按能量降序做贪心基音选择，并用「整数倍谐波关系 + 衰减幅度」
   否决把低音符的高次泛音误当成独立键音的候选
   （例如单音 C3 的第 2/3 泛音落在 C4/G4）；
4. 被确认的键音按音名累积证据，L1 归一化后供和弦模板评分；
5. 每帧给出最低有效音（bass）候选，连续性在分段阶段裁决。

静音判定用帧中心附近的短能量块（约 90 ms），避免长分析窗把
释放尾音/间隙的电平拖高。
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

from .chords import score_vector
from .fft import rfft_magnitude
from .notes import Tuning

MIDI_LO = 33   # A1 ≈ 55 Hz：低音键盘下限
MIDI_HI = 88   # E6 ≈ 1319 Hz：覆盖主要和弦音区，再高的泛音不参与键音判定
PITCH_MATCH_TOL = 0.5  # 谱峰映射到 MIDI 的容差（半音）

HARM_DECAY = 1.3   # 常见键盘泛音幅度约按 h^-1.3 衰减
HARM_VETO_K = 2.0  # 观测能量不超过「预期泛音能量」的 K 倍即视为泛音伪影
HARM_RATIO_TOL = 0.02


@dataclass
class FrameConfig:
    window_ms: float = 190.0
    hop_ms: float = 47.0          # 约 75% 重叠（窗长的 1/4）
    act_rel: float = 0.16         # 基频能量相对本帧最强基频的门限
    fund_floor_db: float = -52.0  # 基频谱峰绝对门限（对应幅度）
    harmonic_veto: bool = True


@dataclass
class Frame:
    index: int
    start_sample: int
    center_sample: int
    center_s: float
    rms: float
    db: float
    flux: float
    pc: List[float]                       # 12 维音名证据（帧内 L1 归一）
    pc_raw: List[float]                    # 未归一的基频能量（按音级累加）
    fund: Dict[int, float] = field(default_factory=dict)  # MIDI -> 基频谱峰幅度
    active: List[int] = field(default_factory=list)       # 确认的键音 MIDI
    bass: Optional[int] = None             # 本帧最低有效音
    scores: List[float] = field(default_factory=list)     # 24 和弦余弦分


def choose_fft_size(sample_rate: int, window_ms: float = 190.0) -> int:
    """按目标窗长选不小于目标的最小 2 的幂（夹在 2048..16384）。"""
    target = int(round(sample_rate * window_ms / 1000.0))
    n = 1 << max(1, (target - 1).bit_length())
    return max(2048, min(16384, n))


def hann_periodic(n: int) -> List[float]:
    return [0.5 * (1.0 - math.cos(2.0 * math.pi * k / n)) for k in range(n)]


def _spectral_peaks(mag: Sequence[float], sample_rate: int, n_fft: int,
                    tuning: Tuning) -> List[Tuple[float, float]]:
    """返回 [(midi_float, peak_magnitude), ...]，含抛物线插值的峰频率。"""
    peaks: List[Tuple[float, float]] = []
    n_bins = len(mag)
    for k in range(1, n_bins - 1):
        mk = mag[k]
        if mk <= 0:
            continue
        if mk < mag[k - 1] or mk < mag[k + 1]:
            continue
        # 抛物线插值（峰位置以 bin 为单位的偏移 p）
        denom = mag[k - 1] - 2.0 * mk + mag[k + 1]
        p = 0.5 * (mag[k - 1] - mag[k + 1]) / denom if denom < 0 else 0.0
        p = max(-1.0, min(1.0, p))
        peak_bin = k + p
        peak_mag = mk - 0.25 * (mag[k - 1] - mag[k + 1]) * p
        if peak_mag <= 0:
            peak_mag = mk
        freq = peak_bin * sample_rate / n_fft
        if freq <= 0:
            continue
        peaks.append((tuning.freq_to_midi(freq), peak_mag))
    return peaks


def _fundamentals_from_peaks(
    peaks: Sequence[Tuple[float, float]], tuning: Tuning
) -> Dict[int, float]:
    """把谱峰分配给容差内最近的 MIDI 音高；同一 MIDI 取最强峰。"""
    fund: Dict[int, float] = {m: 0.0 for m in range(MIDI_LO, MIDI_HI + 1)}
    for midi_float, mag_v in peaks:
        m = int(round(midi_float))
        if m < MIDI_LO or m > MIDI_HI:
            continue
        if abs(midi_float - m) > PITCH_MATCH_TOL:
            continue
        if mag_v > fund[m]:
            fund[m] = mag_v
    return fund


def _veto_as_harmonic(
    m: int,
    fv: float,
    accepted: Sequence[tuple],
    tuning: Tuning,
    decay: float = HARM_DECAY,
    veto_k: float = HARM_VETO_K,
) -> bool:
    """候选 m 的基频峰是否可由某个已接受的更低键音的整数次泛音解释。"""
    fm = tuning.midi_to_freq(m)
    for n_m, n_f in accepted:
        if n_m >= m:
            continue  # 泛音只可能出现在更低键音的上方
        ratio = fm / tuning.midi_to_freq(n_m)
        h = int(round(ratio))
        if h >= 2 and abs(ratio - h) <= HARM_RATIO_TOL:
            expected = n_f * (h ** (-decay))
            if fv <= veto_k * expected:
                return True
    return False


def _short_block_rms(samples: Sequence[float], center_sample: int,
                     block_len: int, n_samples: int) -> float:
    half = block_len // 2
    lo = max(0, center_sample - half)
    hi = min(n_samples, center_sample + half)
    if hi <= lo:
        return 0.0
    s = 0.0
    for i in range(lo, hi):
        x = samples[i]
        s += x * x
    return math.sqrt(s / (hi - lo))


def extract_frames(
    samples: Sequence[float],
    sample_rate: int,
    tuning: Tuning,
    cfg: Optional[FrameConfig] = None,
) -> List[Frame]:
    """对整条波形做重叠分帧并提取特征。"""
    cfg = cfg or FrameConfig()
    n_samples = len(samples)
    n_fft = choose_fft_size(sample_rate, cfg.window_ms)
    hop = max(1, int(round(sample_rate * cfg.hop_ms / 1000.0)))
    window = hann_periodic(n_fft)
    fund_abs = (10.0 ** (cfg.fund_floor_db / 20.0)) * n_fft * 0.5
    rms_block = min(n_fft, max(1024, hop * 2))

    frames: List[Frame] = []
    prev_mag: Optional[List[float]] = None

    starts = list(range(0, n_samples, hop))
    for idx, start in enumerate(starts):
        raw_end = min(n_samples, start + n_fft)
        raw = samples[start:raw_end]
        if not raw:
            continue

        center_sample = start + n_fft // 2
        rms = _short_block_rms(samples, center_sample, rms_block, n_samples)
        db = 20.0 * math.log10(max(rms, 1e-12))

        seg = list(raw)
        if len(seg) < n_fft:
            seg.extend([0.0] * (n_fft - len(seg)))
        windowed = [seg[k] * window[k] for k in range(n_fft)]
        mag = rfft_magnitude(windowed)

        # 谱通量（供边界/起奏参考）
        if prev_mag is not None and len(prev_mag) == len(mag):
            flux = 0.0
            for k in range(len(mag)):
                d = mag[k] - prev_mag[k]
                if d > 0.0:
                    flux += d
            flux /= len(mag)
        else:
            flux = 0.0
        prev_mag = mag

        peaks = _spectral_peaks(mag, sample_rate, n_fft, tuning)
        fund = _fundamentals_from_peaks(peaks, tuning)
        fmax = max(fund.values()) if fund else 0.0

        # 候选 -> 按能量贪心确认键音（含泛音否决）
        candidates = [
            (m, fund[m])
            for m in range(MIDI_LO, MIDI_HI + 1)
            if fund[m] >= fund_abs and fund[m] >= cfg.act_rel * fmax
        ]
        candidates.sort(key=lambda t: (-t[1], t[0]))
        accepted: List[tuple] = []
        for m, fv in candidates:
            if cfg.harmonic_veto and _veto_as_harmonic(m, fv, accepted, tuning):
                continue
            accepted.append((m, fv))
        accepted.sort(key=lambda t: t[0])
        active = [m for m, _ in accepted]
        bass = active[0] if active else None

        pc_raw = [0.0] * 12
        for m, fv in accepted:
            pc_raw[m % 12] += fv
        pc_sum = sum(pc_raw)
        pc = [p / pc_sum for p in pc_raw] if pc_sum > 1e-12 else [0.0] * 12

        scores = score_vector(pc)

        frames.append(
            Frame(
                index=idx,
                start_sample=start,
                center_sample=center_sample,
                center_s=center_sample / sample_rate,
                rms=rms,
                db=db,
                flux=flux,
                pc=pc,
                pc_raw=pc_raw,
                fund=fund,
                active=active,
                bass=bass,
                scores=scores,
            )
        )

    return frames
