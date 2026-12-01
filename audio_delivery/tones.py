"""自生成标识音(ID tone)的合成与离线检测。

交付自检用“每个 (片段, 输出轨) 一对唯一频率 + 已知起播时刻”的正弦标识音,
从而可以在最终 MP4 上回答三个问题:

1. 顺序: 某条输出轨在第 k 个槽位里出现的, 是不是第 k 段应有的那条源轨?
2. 切点: 标识音起播时刻与累计槽位样本算出的切点是否一致、是否逐段漂移?
3. 缺轨/错轨: 补静音段是否真的没有声音? 显式选择的备选轨频率是否被采用、
   被排除的同语言轨频率是否没有混入?

检测只用标准库: WAV 读取 + 10ms RMS 包络做 burst 切分 + Goertzel 频点能量。
真实交付的常规读回验证不依赖本模块(那是 verify.py 的元数据/时长检查)。
"""

from __future__ import annotations

import math
import wave
from array import array
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable, Sequence

# ---------------------------------------------------------------------------
# 合成
# ---------------------------------------------------------------------------


def render_id_track_wav(
    path: str | Path,
    tones: Sequence[tuple[float, float, float]],
    *,
    sample_rate: int = 48000,
    channels: int = 2,
    duration: float | None = None,
    amplitude: float = 0.5,
) -> Path:
    """把若干 ``(起始秒, 时长秒, 频率Hz)`` 正弦音渲染成 s16 PCM WAV。

    每个音头尾带 8ms 余弦淡入淡出, 避免爆音影响 onset 检测。
    """
    if channels not in (1, 2):
        raise ValueError("channels 仅支持 1 或 2")
    end = max((t[0] + t[1] for t in tones), default=0.0)
    total_sec = max(duration or 0.0, end)
    n_samples = max(1, int(math.ceil(total_sec * sample_rate)))
    buf = [0.0] * n_samples
    fade = max(1, int(0.008 * sample_rate))
    for start, dur, freq in tones:
        i0 = int(round(start * sample_rate))
        n = int(round(dur * sample_rate))
        for i in range(n):
            idx = i0 + i
            if idx >= n_samples:
                break
            env = 1.0
            if i < fade:
                env = 0.5 * (1.0 - math.cos(math.pi * i / fade))
            elif i > n - fade:
                env = 0.5 * (1.0 - math.cos(math.pi * (n - i) / fade))
            buf[idx] += amplitude * env * math.sin(2.0 * math.pi * freq * i / sample_rate)
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(p), "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        frames = bytearray()
        for v in buf:
            s = int(max(-1.0, min(1.0, v)) * 32767)
            if channels == 2:
                frames += struct_pack_hh(s, s)
            else:
                frames += struct_pack_h(s)
        w.writeframes(bytes(frames))
    return p


def struct_pack_h(v: int) -> bytes:
    return int(v).to_bytes(2, byteorder="little", signed=True)


def struct_pack_hh(a: int, b: int) -> bytes:
    return struct_pack_h(a) + struct_pack_h(b)


def write_silence_wav(path: str | Path, n_samples: int, *,
                      sample_rate: int = 48000, channels: int = 2) -> Path:
    """写恰好 ``n_samples`` 帧的 s16 静音 WAV(缺轨补静音用, 样本数精确)。"""
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(p), "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(b"\x00\x00" * channels * max(0, n_samples))
    return p


# ---------------------------------------------------------------------------
# 读取与能量
# ---------------------------------------------------------------------------


def load_mono_int16(path: str | Path) -> tuple[int, array[int]]:
    """读取 s16 WAV 为单声道 int16 样本(多声道取平均)。"""
    with wave.open(str(path), "rb") as w:
        sr = w.getframerate()
        ch = w.getnchannels()
        width = w.getsampwidth()
        n = w.getnframes()
        raw = w.readframes(n)
    if width != 2:
        raise ValueError(f"仅支持 16-bit PCM WAV, 收到 sampwidth={width}: {path}")
    if ch == 1:
        return sr, array("h", raw)
    if ch == 2:
        interleaved = array("h", raw)
        mono = array("h", (0 for _ in range(len(interleaved) // 2)))
        # 逐对平均(避免溢出: 用 int 中转)
        for i in range(len(mono)):
            mono[i] = (int(interleaved[2 * i]) + int(interleaved[2 * i + 1])) // 2
        return sr, mono
    raise ValueError(f"不支持的声道数 {ch}: {path}")


def rms_window(path: str | Path, t0: float, t1: float) -> float:
    """返回 ``[t0, t1)`` 区间的 RMS(归一化到 1.0 满幅)。"""
    sr, samples = load_mono_int16(path)
    i0 = max(0, int(round(t0 * sr)))
    i1 = min(len(samples), int(round(t1 * sr)))
    if i1 <= i0:
        return 0.0
    acc = 0
    for i in range(i0, i1):
        v = int(samples[i])
        acc += v * v
    return math.sqrt(acc / (i1 - i0)) / 32768.0


# ---------------------------------------------------------------------------
# Burst 切分与频率识别
# ---------------------------------------------------------------------------


@dataclass
class Burst:
    onset: float  # 秒(首个超阈帧的起点)
    offset: float
    peak_rms: float
    freq: float | None = None
    scores: dict[float, float] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "onset": round(self.onset, 4),
            "offset": round(self.offset, 4),
            "duration": round(self.offset - self.onset, 4),
            "peak_rms": round(self.peak_rms, 5),
            "freq": None if self.freq is None else round(self.freq, 2),
            "scores": {str(round(k, 2)): round(v, 5) for k, v in self.scores.items()},
        }


def _frame_rms(samples: array[int], i0: int, i1: int) -> float:
    acc = 0
    for i in range(i0, i1):
        v = int(samples[i])
        acc += v * v
    return math.sqrt(acc / max(1, i1 - i0)) / 32768.0


def find_bursts(
    path: str | Path,
    *,
    frame_ms: float = 10.0,
    rms_thresh: float = 0.05,
    min_duration: float = 0.12,
    merge_gap: float = 0.08,
) -> list[Burst]:
    """按 RMS 包络切出有声段(合并小间隙)。"""
    sr, samples = load_mono_int16(path)
    hop = max(1, int(round(sr * frame_ms / 1000.0)))
    n_frames = len(samples) // hop
    active: list[bool] = []
    rms_vals: list[float] = []
    for f in range(n_frames):
        r = _frame_rms(samples, f * hop, min(len(samples), (f + 1) * hop))
        rms_vals.append(r)
        active.append(r >= rms_thresh)

    # 合并间隙
    bursts_idx: list[tuple[int, int]] = []
    f = 0
    while f < n_frames:
        if not active[f]:
            f += 1
            continue
        start = f
        end = f + 1
        while end < n_frames:
            if active[end]:
                end += 1
                continue
            # 向后看 merge_gap 内是否还有活跃帧
            gap_frames = int(round(merge_gap * 1000.0 / frame_ms))
            look = min(n_frames, end + gap_frames)
            if any(active[end:look]):
                end += 1
            else:
                break
        bursts_idx.append((start, end))
        f = end

    out: list[Burst] = []
    for a, b in bursts_idx:
        dur = (b - a) * frame_ms / 1000.0
        if dur < min_duration:
            continue
        peak = max(rms_vals[a:b], default=0.0)
        out.append(Burst(
            onset=a * frame_ms / 1000.0,
            offset=b * frame_ms / 1000.0,
            peak_rms=peak,
        ))
    return out


def goertzel_amplitude(samples: Sequence[int], sr: int, freq: float) -> float:
    """Goertzel 算法估计某频率的归一化幅度(约等于正弦振幅)。"""
    n = len(samples)
    if n < 16:
        return 0.0
    k = round(freq * n / sr)
    omega = 2.0 * math.pi * k / n
    coeff = 2.0 * math.cos(omega)
    s_prev = 0.0
    s_prev2 = 0.0
    for v in samples:
        s = int(v) + coeff * s_prev - s_prev2
        s_prev2 = s_prev
        s_prev = s
    power = s_prev2 * s_prev2 + s_prev * s_prev - coeff * s_prev * s_prev2
    mag = math.sqrt(max(0.0, power))
    return mag / 32768.0 / n


def identify_burst(burst: Burst, samples: array[int], sr: int,
                   codebook: Iterable[float]) -> Burst:
    """用码本频率识别 burst 的主音频率(取稳定中段)。"""
    i0 = int(round(burst.onset * sr))
    i1 = int(round(burst.offset * sr))
    # 取中段 60%, 避开淡入淡出与帧边界
    seg_len = i1 - i0
    m0 = i0 + int(seg_len * 0.2)
    m1 = i0 + int(seg_len * 0.8)
    seg = samples[m0:m1] if m1 > m0 else samples[i0:i1]
    scores = {float(f): goertzel_amplitude(seg, sr, float(f)) for f in codebook}
    best = max(scores, key=scores.get)  # type: ignore[arg-type]
    burst.scores = scores
    burst.freq = best
    return burst


def analyze_bursts(
    path: str | Path,
    codebook: Iterable[float],
    *,
    rms_thresh: float = 0.05,
    tol_freq_ratio: float = 0.04,
) -> list[Burst]:
    """切分并识别文件中全部标识音 burst。"""
    codebook = sorted({float(f) for f in codebook})
    sr, samples = load_mono_int16(path)
    bursts = find_bursts(path, rms_thresh=rms_thresh)
    for b in bursts:
        identify_burst(b, samples, sr, codebook)
    return bursts


# ---------------------------------------------------------------------------
# 事件级时间线核对
# ---------------------------------------------------------------------------


@dataclass
class ToneEvent:
    """一条期望出现的标识音。"""

    id: str          # 例如 "s2/zh"
    freq: float      # 该标识音频率
    expected: float  # 期望起播时刻(秒, 相对于被分析 WAV 时间轴)


@dataclass
class EventMatch:
    event: ToneEvent
    ok: bool
    reason: str
    detected_onset: float | None = None
    drift: float | None = None
    detected_freq: float | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.event.id,
            "freq": self.event.freq,
            "expected": round(self.event.expected, 4),
            "ok": self.ok,
            "reason": self.reason,
            "detected_onset": None if self.detected_onset is None else round(self.detected_onset, 4),
            "drift": None if self.drift is None else round(self.drift, 4),
            "detected_freq": None if self.detected_freq is None else round(self.detected_freq, 2),
        }


def verify_timeline(
    wav_path: str | Path,
    events: Sequence[ToneEvent],
    *,
    time_tol: float = 0.15,
    rms_thresh: float = 0.05,
    freq_tol_ratio: float = 0.04,
) -> dict[str, Any]:
    """把期望事件与实测 burst 配对, 返回完整核对结果。

    配对采用按时间就近的贪心分配; 频率必须落在事件频率的
    ``freq_tol_ratio`` 相对范围内(且 Goertzel 码本 argmax 一致)。
    """
    codebook = [e.freq for e in events]
    bursts = analyze_bursts(wav_path, codebook, rms_thresh=rms_thresh)
    used: set[int] = set()
    matches: list[EventMatch] = []

    # 按期望时间排序后逐个匹配最近的未用 burst
    for ev in sorted(events, key=lambda e: e.expected):
        best_idx = -1
        best_cost = float("inf")
        for bi, b in enumerate(bursts):
            if bi in used:
                continue
            dt = abs(b.onset - ev.expected)
            if dt > time_tol:
                continue
            freq_penalty = 0.0
            if b.freq is not None and abs(b.freq - ev.freq) > max(1.0, ev.freq * freq_tol_ratio):
                freq_penalty = 10.0  # 频率不符优先排除
            cost = dt + freq_penalty
            if cost < best_cost:
                best_cost = cost
                best_idx = bi
        if best_idx < 0:
            matches.append(EventMatch(
                event=ev, ok=False,
                reason=f"在期望时刻 {ev.expected:.3f}s ±{time_tol}s 内未检测到标识音 {ev.freq:.1f}Hz",
            ))
            continue
        used.add(best_idx)
        b = bursts[best_idx]
        drift = b.onset - ev.expected
        freq_ok = b.freq is not None and abs(b.freq - ev.freq) <= max(1.0, ev.freq * freq_tol_ratio)
        if not freq_ok:
            matches.append(EventMatch(
                event=ev, ok=False, drift=drift, detected_onset=b.onset, detected_freq=b.freq,
                reason=f"频率不符: 期望 {ev.freq:.1f}Hz, 实测 {b.freq}Hz",
            ))
        else:
            matches.append(EventMatch(
                event=ev, ok=True, reason="ok", drift=drift,
                detected_onset=b.onset, detected_freq=b.freq,
            ))

    unmatched = [
        {"onset": round(b.onset, 4), "freq": None if b.freq is None else round(b.freq, 2),
         "peak_rms": round(b.peak_rms, 4)}
        for bi, b in enumerate(bursts) if bi not in used
    ]
    all_ok = all(m.ok for m in matches) and not unmatched
    return {
        "wav": str(wav_path),
        "all_ok": all_ok,
        "time_tol": time_tol,
        "matches": [m.to_dict() for m in matches],
        "unmatched_bursts": unmatched,
        "bursts": [b.to_dict() for b in bursts],
    }


def bursts_with_freq(
    wav_path: str | Path,
    freq: float,
    codebook: Sequence[float],
    *,
    window: tuple[float, float] | None = None,
    freq_tol_ratio: float = 0.04,
) -> list[Burst]:
    """找出频率匹配某码点的 burst(可限定时间窗), 用于“禁用音不应出现”断言。"""
    bursts = analyze_bursts(wav_path, codebook)
    out: list[Burst] = []
    for b in bursts:
        if window is not None and not (window[0] <= b.onset <= window[1]):
            continue
        if b.freq is not None and abs(b.freq - freq) <= max(1.0, freq * freq_tol_ratio):
            out.append(b)
    return out
