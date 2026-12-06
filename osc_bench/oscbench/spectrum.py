"""带内频谱核对：预期谐波位置、采样折叠位置、实测峰匹配与混叠对比。"""

from __future__ import annotations

import math
from dataclasses import dataclass, asdict
from typing import Sequence

from .controls import Spec
from .fft import amplitude_spectrum, db, interpolate_peak


def fold_frequency(f_hz: float, fs: int) -> float:
    """采样折叠：把任意频率折回 [-fs/2, fs/2]（有符号）。"""
    x = f_hz % fs
    if x > fs / 2.0:
        x -= fs
    return x


@dataclass
class HarmonicExpectation:
    h: int
    harmonic_hz: float          # 连续意义下第 h 次谐波频率 h*f0
    coefficient: float         # 该谐波峰值幅度系数（相对单位波形）
    folded_signed_hz: float   # 折叠到基带后的有符号频率
    folded_hz: float           # 折叠后绝对频率（人耳看到的位置）
    in_band_true: bool         # h*f0 <= Nyquist（真正保留的谐波）
    fold_relation: str         # 折叠等式说明
    audible: bool              # 折叠/真实位置是否落在约 20Hz..20kHz


def expected_harmonics(
    f0: float,
    fs: int,
    waveform: str,
    duty: float = 0.5,
    max_h: int | None = None,
    min_coeff: float = 0.004,
) -> list[HarmonicExpectation]:
    """生成谐波理论表。

    锯齿（约定 y=2p-1）：系数 2/(π h)，相位为 -sin 系列。
    方波（占空比 d，y=+1 on [0,d)）：直流 2d-1；第 h 次谐波峰值
    系数 4|sin(π h d)|/(π h)（d=0.5 时只剩奇次、系数 4/(π h)）。
    """
    nyq = fs / 2.0
    if max_h is None:
        # 至少算到系数衰减到 min_coeff 以下或 h 到 512
        max_h = min(512, max(64, int(math.ceil(2.0 / (math.pi * min_coeff)))))
    out: list[HarmonicExpectation] = []
    for h in range(1, max_h + 1):
        fh = h * f0
        if waveform == "saw":
            coeff = 2.0 / (math.pi * h)
        else:
            coeff = 4.0 * abs(math.sin(math.pi * h * duty)) / (math.pi * h)
        if coeff < min_coeff:
            # 方波偶次在 d=0.5 时恒为 0；其他 duty 下系数随 h 衰减，
            # 但 sin 项会反复回升，所以不能提前 break，只跳过过小项。
            if waveform == "square" and abs(duty - 0.5) < 1e-12 and h % 2 == 0:
                continue
            if coeff < min_coeff * 0.25 and h > 64:
                continue
        folded_signed = fold_frequency(fh, fs)
        folded = abs(folded_signed)
        k_round = int(round(fh / fs))
        if k_round == 0:
            relation = f"{h}×{f0:g}={fh:g} Hz ≤ Nyquist {nyq:g}，真谐波"
        else:
            relation = (
                f"{h}×{f0:g}={fh:g} − {k_round}×{fs} = {folded_signed:+.1f} Hz"
            )
        out.append(
            HarmonicExpectation(
                h=h,
                harmonic_hz=fh,
                coefficient=coeff,
                folded_signed_hz=folded_signed,
                folded_hz=folded,
                in_band_true=fh <= nyq + 1e-9,
                fold_relation=relation,
                audible=20.0 <= folded <= 20000.0,
            )
        )
    return out


@dataclass
class Peak:
    freq_hz: float
    amplitude: float
    dbfs: float
    bin_index: int


def find_peaks(
    freqs: Sequence[float],
    amps: Sequence[float],
    min_db: float = -62.0,
    max_peaks: int = 60,
) -> list[Peak]:
    """局部极大峰 + 抛物线插值，按幅度排序返回（再按频率排序）。"""
    peaks: list[Peak] = []
    for i in range(1, len(amps) - 1):
        if amps[i] >= amps[i - 1] and amps[i] > amps[i + 1] and amps[i] > 0:
            f, a = interpolate_peak(freqs, amps, i)
            if db(a) >= min_db:
                peaks.append(Peak(freq_hz=f, amplitude=a, dbfs=db(a), bin_index=i))
    peaks.sort(key=lambda p: p.amplitude, reverse=True)
    peaks = peaks[:max_peaks]
    peaks.sort(key=lambda p: p.freq_hz)
    return peaks


def amplitude_at_freq(
    freqs: Sequence[float], amps: Sequence[float], target_hz: float, radius_bins: int = 3
) -> float:
    """在目标频率附近取最大幅度（用于按预期位置直接核对，不依赖峰拾取）。"""
    bin_hz = freqs[1] - freqs[0] if len(freqs) > 1 else 1.0
    center = int(round(target_hz / bin_hz))
    lo = max(0, center - radius_bins)
    hi = min(len(amps), center + radius_bins + 1)
    return max(amps[lo:hi]) if hi > lo else 0.0


@dataclass
class MatchedPeak:
    expected_h: int
    kind: str                 # 'true' | 'alias'
    expected_freq_hz: float   # 核对所用频率（真谐波用 h*f0，折叠用 folded）
    measured_freq_hz: float | None
    measured_amplitude: float
    measured_db: float
    freq_error_hz: float | None
    coefficient: float
    matched: bool


def analyze_stable_window(
    samples: Sequence[float],
    spec: Spec,
    window_samples: int = 32768,
    center: int | None = None,
) -> dict:
    """取信号中部一段稳定区间做高分辨率 FFT 并峰拾取。

    若给定 center（绝对采样），窗口以其为中心；否则取整段中部。
    """
    n = len(samples)
    wlen = min(window_samples, n - (n % 2 if n < window_samples else 0))
    # 取不超过信号长度的最大 2 次幂
    wlen = 1
    while wlen * 2 <= min(window_samples, n):
        wlen *= 2
    if center is None:
        c = n // 2
    else:
        c = int(center)
    start = max(0, min(c - wlen // 2, n - wlen))
    seg = samples[start:start + wlen]
    freqs, amps = amplitude_spectrum(seg, spec.fs, nfft=wlen, window="hann")
    peaks = find_peaks(freqs, amps)
    return {
        "window_start_sample": start,
        "window_length": wlen,
        "window_center_sample": start + wlen // 2,
        "bin_hz": spec.fs / wlen,
        "freqs": freqs,
        "amps": amps,
        "peaks": peaks,
    }


def match_expectations(
    analysis: dict,
    expectations: list[HarmonicExpectation],
    tolerance_hz: float | None = None,
) -> list[MatchedPeak]:
    freqs = analysis["freqs"]
    amps = analysis["amps"]
    bin_hz = analysis["bin_hz"]
    if tolerance_hz is None:
        tolerance_hz = max(6.0, 4.0 * bin_hz)
    used: set[int] = set()
    matches: list[MatchedPeak] = []
    # 先按理论幅度从强到弱匹配，避免强峰抢占
    for exp in sorted(expectations, key=lambda e: -e.coefficient):
        target = exp.harmonic_hz if exp.in_band_true else exp.folded_hz
        # 直接在目标附近找最大 bin，再在峰列表里找最近的已插值峰
        best_peak: Peak | None = None
        best_err = tolerance_hz
        for pk in analysis["peaks"]:
            if id(pk) in used:
                continue
            err = abs(pk.freq_hz - target)
            if err <= best_err:
                best_err = err
                best_peak = pk
        if best_peak is not None:
            used.add(id(best_peak))
            matches.append(
                MatchedPeak(
                    expected_h=exp.h,
                    kind="true" if exp.in_band_true else "alias",
                    expected_freq_hz=target,
                    measured_freq_hz=best_peak.freq_hz,
                    measured_amplitude=best_peak.amplitude,
                    measured_db=best_peak.dbfs,
                    freq_error_hz=best_err,
                    coefficient=exp.coefficient,
                    matched=True,
                )
            )
        else:
            direct_a = amplitude_at_freq(freqs, amps, target)
            matches.append(
                MatchedPeak(
                    expected_h=exp.h,
                    kind="true" if exp.in_band_true else "alias",
                    expected_freq_hz=target,
                    measured_freq_hz=None,
                    measured_amplitude=direct_a,
                    measured_db=db(direct_a),
                    freq_error_hz=None,
                    coefficient=exp.coefficient,
                    matched=False,
                )
            )
    matches.sort(key=lambda m: (m.kind != "true", m.expected_freq_hz))
    return matches


def compare_alias_watchlist(
    naive_an: dict,
    blep_an: dict,
    expectations: list[HarmonicExpectation],
    amp_gain: float = 1.0,
) -> list[dict]:
    """对“折叠回带内且可闻”的预期非预期分量，逐点比较两路幅度与衰减。"""
    rows = []
    for exp in expectations:
        if exp.in_band_true or not exp.audible or exp.coefficient < 0.01:
            continue
        target = exp.folded_hz
        a_n = amplitude_at_freq(naive_an["freqs"], naive_an["amps"], target)
        a_b = amplitude_at_freq(blep_an["freqs"], blep_an["amps"], target)
        atten = (db(a_n) - db(a_b)) if a_n > 0 else 0.0
        rows.append(
            {
                "h": exp.h,
                "harmonic_hz": round(exp.harmonic_hz, 2),
                "folded_hz": round(target, 2),
                "relation": exp.fold_relation,
                "theory_coeff": round(exp.coefficient * amp_gain, 5),
                "naive_db": round(db(a_n), 2),
                "blep_db": round(db(a_b), 2),
                "attenuation_db": round(atten, 1),
                "naive_present": db(a_n) > -58,
                "blep_present": db(a_b) > -58,
            }
        )
    rows.sort(key=lambda r: -r["naive_db"])
    return rows


def boundary_crossings(spec: Spec, max_h: int = 12) -> list[dict]:
    """扫频中“第 h 谐波刚好到达奈奎斯特”的基频边界及绝对采样穿越位置。

    边界基频 f_b(h) = fs/(2h)。在频率控制轨上反解每个边界的采样位置
    （线性段精确反解；恒定段若恰好等于边界则给出整段区间）。
    """
    nyq = spec.fs / 2.0
    freq_tr = spec.frequency
    pts = freq_tr.points
    crossings: list[dict] = []
    for h in range(1, max_h + 1):
        fb = nyq / h
        hit = _invert_frequency(freq_tr, fb)
        if hit is None:
            continue
        crossings.append(
            {
                "h": h,
                "boundary_f0_hz": fb,
                "cross_sample": hit["sample"],
                "cross_time_s": hit["sample"] / spec.fs,
                "segment": hit["segment"],
                "note": f"第 {h} 次谐波 {h}×f0 在此越过 Nyquist {nyq:g} Hz",
            }
        )
    crossings.sort(key=lambda c: c["cross_sample"])
    return crossings


def _invert_frequency(tr, target: float) -> dict | None:
    """在频率轨上求 f(k)=target 的绝对采样；返回最近/穿越点信息。"""
    pts = tr.points
    # 末端恒定延伸
    last = pts[-1]
    if target > last.v + 1e-9:
        return None
    if target >= last.v - 1e-9:
        return {"sample": last.t, "segment": f"末端值 {last.v:g} Hz"}
    for i in range(len(pts) - 1):
        p, q = pts[i], pts[i + 1]
        lo_v, hi_v = min(p.v, q.v), max(p.v, q.v)
        if target < lo_v - 1e-9 or target > hi_v + 1e-9:
            continue
        if p.shape == "hold" or abs(q.v - p.v) < 1e-12:
            if abs(p.v - target) <= 1e-9:
                return {"sample": p.t, "segment": f"恒定段 t={p.t}..{q.t} 保持 {p.v:g}"}
            continue
        frac = (target - p.v) / (q.v - p.v)
        k = p.t + frac * (q.t - p.t)
        return {
            "sample": int(round(k)),
            "segment": f"线性段 t={p.t}({p.v:g}) -> t={q.t}({q.v:g})",
            "exact_sample_float": round(k, 3),
        }
    # 恒定延伸段（最后一点之后）
    if abs(last.v - target) <= 1e-9 and last.t < tr.n:
        return {"sample": last.t, "segment": f"末端保持 {last.v:g}"}
    return None
