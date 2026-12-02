# -*- coding: utf-8 -*-
"""脉冲响应分析：前置静音、直达声、反射峰、频段能量与双路对比。

时间刻度约定（报告中重复声明）：

- ``leading_silence``：用户给定扫频段起点到扫频实际起始点（帧 RMS
  门限）的时间，是“录音里的前置静音”；
- ``latency_vs_ref``：扫频起始点到直达声到达的纯传播/链路延迟，
  由反卷积峰移位扣除现场/参考扫频起始位置得到，与前置静音解耦，
  两个量分别独立计量、互不替代；
- ``file_*`` 时间为原 WAV 文件绝对秒数；反射峰给出相对各自直达峰
  的延迟以及换算后的文件绝对秒。
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import List, Sequence

from . import dsp, quality, sweep

# 反射检测窗（直达峰之后）与峰间最小间距
REFLECTION_WINDOW_S = 0.12
REFLECTION_MIN_GAP_S = 0.008
# 直达峰拾取：相对全段最大峰值的门限（合理性回溯用）
DIRECT_GATE_DB = -20.0
# 反射峰相对直达峰的最低电平，以及相对邻域的显著性（突出度）
REFLECTION_LEVEL_LIMIT_DB = -25.0
REFLECTION_PROMINENCE_DB = 6.0
# 起始点检测：相对前置噪声底的门限与绝对地板
ONSET_NOISE_GATE_DB = 6.0
ONSET_FLOOR_DBFS = -65.0
ONSET_HOLD_MS = 5.0
ONSET_NOISE_FRAMES = 4      # 用段首若干 20ms 帧估计噪声底


@dataclass
class Peak:
    """一个时间峰（直达或反射）。"""

    index: int
    time_segment_s: float        # 相对扫频段起点
    time_file_s: float           # 原文件绝对秒
    delay_after_direct_ms: float # 相对直达峰（直达自身为 0）
    level_db: float              # 相对直达峰的 dB


@dataclass
class BandEnergy:
    """一个倍频程频带的能量（相对直达峰的 dB）。"""

    f_low: float
    f_center: float
    f_high: float
    level_db: float
    in_sweep_band: bool


@dataclass
class ChannelResult:
    """单声道完整分析结果。"""

    source_path: str
    channel_index: int
    sample_rate: int

    # 时间基准
    segment_start_s: float
    ref_len_samples: int
    ref_peak_index: int          # 零延迟时直达峰应在的下标
    ref_onset_samples: int       # 参考扫频自身起始点（样本）

    # 检测结果
    onset_index: int
    leading_silence_s: float     # 段起点 -> 扫频实际起始
    direct_index: int
    direct_file_s: float
    latency_vs_ref_s: float
    ir_peak_dbfs: float
    ir_snr_db: float
    pre_noise_db: float

    peaks: List[Peak] = field(default_factory=list)
    bands: List[BandEnergy] = field(default_factory=list)
    qc: quality.SegmentQc | None = None
    ir_qc: quality.QcFlag | None = None
    length_mismatch: int = 0     # 现场段与参考长度差（样本）

    # 截断后的分析用 IR（供导出与画图），按直达峰对齐
    ir_aligned: List[float] = field(default_factory=list)
    ir_sample_rate: int = 0

    @property
    def all_flags(self) -> List[quality.QcFlag]:
        flags = list(self.qc.flags) if self.qc else []
        if self.ir_qc:
            flags.append(self.ir_qc)
        return flags

    @property
    def trustworthy(self) -> bool:
        return self.qc is not None and self.qc.trustworthy and (
            self.ir_qc is None or self.ir_qc.level != "error"
        )


# --------------------------------------------------------------------------- #
# 起始点与峰值
# --------------------------------------------------------------------------- #
def find_onset(samples: Sequence[float], sample_rate: int) -> int:
    """基于帧 RMS 的起始点检测，区分“前置静音”与“信号到达”。

    逐样本比较会被前置噪声的瞬时峰值频繁触发，因此采用两级帧 RMS：

    1. 用段首 4 个 20 ms 粗帧估计前置噪声 RMS（统计更稳）；
    2. 取 ``噪声 RMS + 6 dB`` 与 ``-65 dBFS`` 中的较大者为门限；
    3. 在 5 ms 细帧网格上找首个连续 2 帧越门限的帧起点，
       细网格把起始点/延迟的量化误差控制在约 5 ms。

    对数扫频第一样本即满幅，信号帧 RMS 与噪声帧有数量级差异，
    因而帧级判据稳健。返回样本下标（细帧边界）。
    """
    if not samples:
        return 0
    coarse = max(1, int(0.02 * sample_rate))
    fine = max(1, int(0.005 * sample_rate))
    if len(samples) <= coarse * ONSET_NOISE_FRAMES:
        return 0

    coarse_rms = [
        dsp.rms(samples[k * coarse:(k + 1) * coarse])
        for k in range(ONSET_NOISE_FRAMES)
    ]
    head_rms = sum(coarse_rms) / ONSET_NOISE_FRAMES
    floor = 10.0 ** (ONSET_FLOOR_DBFS / 20.0)
    gate = max(head_rms * (10.0 ** (ONSET_NOISE_GATE_DB / 20.0)), floor)

    n_fine = len(samples) // fine
    consecutive = 0
    for k in range(n_fine):
        r = dsp.rms(samples[k * fine:(k + 1) * fine])
        if r >= gate:
            consecutive += 1
            if consecutive >= 2:
                return max(0, (k - 1) * fine)
        else:
            consecutive = 0
    return 0


def find_direct_arrival(ir: Sequence[float], sample_rate: int) -> int:
    """在 IR 中拾取直达声峰顶。

    直达声通常是全段能量最大的峰，故直接取全局绝对值最大样本。
    另用 -20 dB 门限从峰向前回溯作合理性检查：若峰顶之前已存在
    越限能量（可能是更强的伪峰/串音），取首个越限样本作为起始点，
    并由调用方结合 QC 标注人工复核。
    """
    if not ir:
        return 0
    global_peak = dsp.peak_index(ir)
    peak_amp = abs(ir[global_peak])
    if peak_amp <= 0.0:
        return global_peak
    gate = peak_amp * (10.0 ** (DIRECT_GATE_DB / 20.0))
    for i in range(global_peak, -1, -1):
        if abs(ir[i]) < gate:
            # 回溯仅在起点与峰顶间隔异常大（>5 ms）时才覆盖峰顶结果
            if global_peak - (i + 1) > int(0.005 * sample_rate):
                return i + 1
            break
    return global_peak


def find_reflections(
    ir: Sequence[float],
    direct_index: int,
    sample_rate: int,
    window_s: float = REFLECTION_WINDOW_S,
) -> List[Peak]:
    """在直达峰后 ``window_s`` 内找局部极大反射峰。

    判据（同时满足）：

    - 比左右邻居都大（局部极大）；
    - 相对直达峰不弱于 ``REFLECTION_LEVEL_LIMIT_DB``；
    - 相对两侧各 ``min_gap`` 邻域的最小包络高出至少
      ``REFLECTION_PROMINENCE_DB``（突出度），用于排除指数衰减
      包络上的旁瓣/纹波，只保留真正的到达声；
    - 非极大抑制，峰间距至少 ``min_gap``，再按时间顺序输出。
    """
    n = len(ir)
    end = min(n, direct_index + int(window_s * sample_rate))
    min_gap = max(1, int(REFLECTION_MIN_GAP_S * sample_rate))
    direct_amp = abs(ir[direct_index]) if direct_index < n else 0.0
    if direct_amp <= 0.0:
        return []

    candidates: List[tuple[int, float]] = []
    for i in range(direct_index + min_gap, end - 1):
        v = abs(ir[i])
        if not (v >= abs(ir[i - 1]) and v > abs(ir[i + 1])):
            continue
        rel_db = dsp.db(v / direct_amp)
        if rel_db < REFLECTION_LEVEL_LIMIT_DB:
            continue
        lo = max(0, i - min_gap)
        hi = min(n, i + min_gap + 1)
        local_floor = min(abs(ir[k]) for k in range(lo, hi)) or 1.0e-12
        if dsp.db(v / local_floor) < REFLECTION_PROMINENCE_DB:
            continue
        candidates.append((i, v))

    candidates.sort(key=lambda item: item[1], reverse=True)
    kept: List[int] = []
    for idx, _amp in candidates:
        if all(abs(idx - k) >= min_gap for k in kept):
            kept.append(idx)
    kept.sort()

    seg_start_time = 0.0  # 由调用方补齐文件时间，这里先构造再修正
    peaks: List[Peak] = []
    for idx in kept:
        peaks.append(
            Peak(
                index=idx,
                time_segment_s=idx / sample_rate,
                time_file_s=0.0,
                delay_after_direct_ms=(idx - direct_index) * 1000.0 / sample_rate,
                level_db=dsp.db(abs(ir[idx]) / direct_amp),
            )
        )
    return peaks


# --------------------------------------------------------------------------- #
# 频段能量
# --------------------------------------------------------------------------- #
def band_energy_levels(
    ir_aligned: Sequence[float],
    sample_rate: int,
    sweep_f0: float,
    sweep_f1: float,
    fractions: int = 1,
) -> List[BandEnergy]:
    """用单边谱 + Parseval 求和计算各倍频程带 RMS（dB，相对直达峰）。

    带外频带也列出但 ``in_sweep_band=False``，报告必须标注为不可比。
    """
    n = len(ir_aligned)
    if n == 0:
        return []
    spec_energy = dsp.rfft_energy_spectrum(ir_aligned)
    nfft = (len(spec_energy) - 1) * 2
    bin_hz = sample_rate / nfft

    # 时域参考：直达峰（对齐后位于样本 0）
    ref_amp = abs(ir_aligned[0]) or 1.0e-12
    edges = dsp.octave_band_edges(fractions)

    out: List[BandEnergy] = []
    for lo, hi in zip(edges[:-1], edges[1:]):
        if lo >= sample_rate / 2.0:
            continue
        k0 = max(1, int(math.ceil(lo / bin_hz)))
        k1 = min(len(spec_energy) - 1, int(math.floor(hi / bin_hz)))
        energy = sum(spec_energy[k0:k1 + 1]) if k1 >= k0 else 0.0
        # Parseval: 时域能量 = (2/nfft)*单边能量（直流/奈奎斯特除外，量级影响极小）
        time_energy = 2.0 * energy / (nfft * nfft)
        band_rms = math.sqrt(time_energy * nfft / max(1, n))
        out.append(
            BandEnergy(
                f_low=lo,
                f_center=math.sqrt(lo * hi),
                f_high=min(hi, sample_rate / 2.0),
                level_db=dsp.db(band_rms / ref_amp),
                in_sweep_band=(lo >= sweep_f0 and hi <= sweep_f1),
            )
        )
    return out


# --------------------------------------------------------------------------- #
# 单声道分析流水线
# --------------------------------------------------------------------------- #
def analyze_channel(
    samples: Sequence[float],
    sample_rate: int,
    ref_sweep: Sequence[float],
    ref_filter: Sequence[float],
    ref_onset_samples: int,
    segment_start_s: float,
    source_path: str,
    channel_index: int,
    is_float: bool,
    full_scale: float,
    sweep_f0: float,
    sweep_f1: float,
    ir_duration_s: float = 1.0,
) -> ChannelResult:
    """完整单声道流水线：QC → 反卷积 → 直达/反射 → 频段。"""
    n = len(samples)
    ref_n = len(ref_sweep)

    # 1) 起始点（前置静音）先算，缺段检测据此跳过前置静音区
    onset = find_onset(samples, sample_rate)
    leading_silence = onset / sample_rate

    # 2) 段落级可信性（时间戳锚定原文件）
    seg_qc = quality.check_segment(
        samples, sample_rate, is_float, full_scale,
        base_time=segment_start_s, onset_samples=onset,
    )
    mismatch = n - ref_n
    if abs(mismatch) > int(0.01 * sample_rate):
        seg_qc.flags.append(
            quality.QcFlag(
                "warning",
                "length_mismatch",
                f"现场段长度与参考扫频相差 {mismatch} 样本"
                f"（{mismatch / sample_rate * 1000:.1f} ms），"
                "延迟与反射时间仍可用，幅度对比需谨慎",
            )
        )

    # 3) 反卷积（完整线性卷积，保留下标线性映射）
    ir = sweep.deconvolve(samples, ref_filter)
    ref_peak = sweep.reference_peak_index(ref_sweep)
    direct = find_direct_arrival(ir, sample_rate)

    latency_vs_ref = (
        (direct - ref_peak) - (onset - ref_onset_samples)
    ) / sample_rate
    # 反卷积峰移位 = 扫频在段内位置 + 起始点之后的传播延迟；
    # 扣除现场/参考的扫频起始位置后，latency_vs_ref 才是纯传播/链路
    # 延迟，与前置静音彻底解耦。直达声物理时刻 = 段起点 + 起始点 + 延迟。
    direct_segment_s = leading_silence + latency_vs_ref
    direct_file_s = segment_start_s + direct_segment_s

    # 4) IR 信噪比
    ir_qc, snr, pre_db = quality.check_ir_snr(ir, direct, sample_rate)

    # 5) 对齐并截断 IR（直达峰置于样本 0），供反射、频段与导出
    keep = min(len(ir) - direct, int(ir_duration_s * sample_rate))
    keep = max(0, keep)
    ir_aligned = ir[direct:direct + keep]

    peaks = find_reflections(ir, direct, sample_rate)
    # 峰时间换算回原文件坐标：反射相对直达峰的延迟是直接可读量，
    # 文件绝对时间 = 直达声文件时间 + 相对延迟
    for p in peaks:
        p.time_segment_s = direct_segment_s + p.delay_after_direct_ms / 1000.0
        p.time_file_s = segment_start_s + p.time_segment_s

    # 直达峰本身作为第 0 号峰
    direct_peak = Peak(
        index=direct,
        time_segment_s=direct_segment_s,
        time_file_s=direct_file_s,
        delay_after_direct_ms=0.0,
        level_db=0.0,
    )
    peaks = [direct_peak] + peaks

    bands = band_energy_levels(
        ir_aligned, sample_rate, sweep_f0, sweep_f1
    )

    ir_peak = max((abs(v) for v in ir_aligned), default=0.0)
    return ChannelResult(
        source_path=source_path,
        channel_index=channel_index,
        sample_rate=sample_rate,
        segment_start_s=segment_start_s,
        ref_len_samples=ref_n,
        ref_peak_index=ref_peak,
        ref_onset_samples=ref_onset_samples,
        onset_index=onset,
        leading_silence_s=leading_silence,
        direct_index=direct,
        direct_file_s=direct_file_s,
        latency_vs_ref_s=latency_vs_ref,
        ir_peak_dbfs=dsp.db(ir_peak),
        ir_snr_db=snr,
        pre_noise_db=pre_db,
        peaks=peaks,
        bands=bands,
        qc=seg_qc,
        ir_qc=ir_qc,
        length_mismatch=mismatch,
        ir_aligned=ir_aligned,
        ir_sample_rate=sample_rate,
    )


# --------------------------------------------------------------------------- #
# 双路对比
# --------------------------------------------------------------------------- #
@dataclass
class ChannelComparison:
    """两路同一声道的对比项；不可信时结论字段为 None。"""

    channel_index: int
    a_label: str
    b_label: str
    both_trustworthy: bool
    direct_delay_diff_ms: float | None = None
    reflection_delay_diffs_ms: List[tuple[float, float, float]] = field(default_factory=list)
    band_level_diffs_db: List[tuple[float, float, float, bool]] = field(default_factory=list)
    snr_diff_db: float | None = None
    notes: List[str] = field(default_factory=list)


def compare_channels(
    a: ChannelResult, b: ChannelResult
) -> ChannelComparison:
    """对比两路结果。

    只有在两路均无 error 级标注时才输出数值结论；否则保留原始量，
    但在 ``notes`` 中写明哪些对比被抑制，报告不得把抑制项写成确定结论。
    """
    cmp = ChannelComparison(
        channel_index=a.channel_index,
        a_label=_label(a),
        b_label=_label(b),
        both_trustworthy=a.trustworthy and b.trustworthy,
    )
    cmp.snr_diff_db = a.ir_snr_db - b.ir_snr_db

    if not cmp.both_trustworthy:
        bad = [
            f"{_label(r)}: {f.code}"
            for r in (a, b)
            for f in r.all_flags
            if f.level == "error"
        ]
        cmp.notes.append(
            "存在不可信区间（" + "、".join(bad) +
            "），以下差值仅作存档，不作为话筒/房间差异的确定结论"
        )

    cmp.direct_delay_diff_ms = (
        (a.latency_vs_ref_s - b.latency_vs_ref_s) * 1000.0
    )

    # 反射按“相对直达的延迟”配对，容差 2 ms
    a_refs = [p for p in a.peaks if p.delay_after_direct_ms > 0]
    b_refs = [p for p in b.peaks if p.delay_after_direct_ms > 0]
    used_b: set[int] = set()
    for pa in a_refs:
        best_j = -1
        best_gap = 2.0
        for j, pb in enumerate(b_refs):
            if j in used_b:
                continue
            gap = abs(pa.delay_after_direct_ms - pb.delay_after_direct_ms)
            if gap <= best_gap:
                best_gap = gap
                best_j = j
        if best_j >= 0:
            used_b.add(best_j)
            pb = b_refs[best_j]
            cmp.reflection_delay_diffs_ms.append(
                (
                    pa.delay_after_direct_ms,
                    pb.delay_after_direct_ms,
                    pa.level_db - pb.level_db,
                )
            )

    # 频段差值（仅扫频带内）
    for ba, bb in zip(a.bands, b.bands):
        if abs(ba.f_center - bb.f_center) < 0.01:
            cmp.band_level_diffs_db.append(
                (ba.f_center, ba.level_db, bb.level_db, ba.in_sweep_band)
            )
    return cmp


def _label(r: ChannelResult) -> str:
    return f"{r.source_path}#ch{r.channel_index}"
