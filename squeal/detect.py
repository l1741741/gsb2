"""窄带持续声纹检出。

处理流水线(每个声道独立运行,不互相借用起止点):

1. :func:`stft` 逐窗求幅度谱;
2. 每窗做局部极大值峰拾取,门限有二: 绝对电平 (dBFS) 与相对邻近频带
   的强度 (dB,峰 / 邻域中位数);
3. :class:`TrackBuilder` 按频率邻近度把跨窗的同一条峰合并成声纹,
   允许中间有不超过 ``max_gap`` 的间断;频率明显偏离或停顿过长就另起一条;
4. 后处理标注: 参考区间重叠、稳定多谐波、单窗尖峰、漂频;
5. 双声道结果由 :func:`merge_stereo` 按时间与频率邻近配对,
   配对后仍保留两个声道各自的起止采样与峰值位置。
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field, asdict
from typing import Optional

from . import dsp

# ---- 固定的峰拾取几何(经验值,不常调;门限类参数走 DetectConfig) ----
LOCAL_MAX_RADIUS = 3          # 峰需高于左右各 3 个 bin
NEIGHBOR_INNER = 6            # 邻域从 ±6 bin 起,避开主峰泄漏
NEIGHBOR_OUTER = 40           # 到 ±40 bin 止
NEIGHBOR_MIN_BINS = 8         # 邻域有效 bin 太少则不评强度
SIDELOBE_RADIUS = 20          # 强峰 ±20 bin 内的弱候选视为窗旁瓣,抑制
SIDELOBE_RATIO_DB = 20.0      # 弱于邻近强峰 20 dB 即判为旁瓣
HARMONIC_RATIOS = (2.0, 3.0, 4.0)
HARMONIC_RATIO_TOL = 0.03     # 整数倍频率吻合 ±3%
HARMONIC_FRAME_RATIO = 0.6    # 60% 以上活动帧存在谐波伴线
DRIFT_RATIO = 0.08            # 频率跨度超过中位数 8% 视为漂频
SPIKE_MAX_SECONDS = 0.15


@dataclass
class DetectConfig:
    nfft: int = 4096
    hop: int = 1024
    min_freq: float = 200.0
    max_freq: Optional[float] = None      # None => 奈奎斯特
    strength_db: float = 14.0             # 相对邻近频带的强度门限
    abs_dbfs: float = -60.0               # 绝对电平门限
    max_gap: float = 0.12                 # 允许合并的最长间断(秒)
    min_duration: float = 0.2             # 最短持续时间(秒)
    freq_tol: float = 0.05                # 续接频率容差(相对值,5%)
    freq_tol_min_hz: float = 25.0
    keep_submin: bool = False             # True 时保留不达最短时长的段

    def validate(self) -> None:
        if self.nfft < 256 or (self.nfft & (self.nfft - 1)):
            raise ValueError("nfft 必须是 >=256 的 2 的幂")
        if self.hop <= 0 or self.hop > self.nfft:
            raise ValueError("hop 需满足 0 < hop <= nfft")
        if self.strength_db <= 0:
            raise ValueError("strength_db 应为正数(dB)")
        if self.max_gap < 0 or self.min_duration < 0:
            raise ValueError("max_gap / min_duration 不能为负")
        if not 0.0 < self.freq_tol < 1.0:
            raise ValueError("freq_tol 应在 (0, 1) 之间")


@dataclass
class FramePeak:
    frame: int
    start_sample: int
    valid_samples: int
    freq: float
    dbfs: float
    strength_db: float


@dataclass
class Track:
    """单声道上的一条声纹。所有位置都是源文件采样下标。"""

    track_id: str
    channel: int
    peaks: list[FramePeak] = field(default_factory=list)
    labels: list[str] = field(default_factory=list)
    verdict: str = ""
    ref_notes: list[str] = field(default_factory=list)
    harmonic_count: int = 0

    # ---- 派生统计(由 finalize 填充) ----
    start_sample: int = 0
    end_sample: int = 0
    active_seconds: float = 0.0
    span_seconds: float = 0.0
    freq_min: float = 0.0
    freq_max: float = 0.0
    freq_median: float = 0.0
    peak_dbfs: float = 0.0
    peak_sample: int = 0
    peak_frame: int = 0
    max_strength_db: float = 0.0
    median_strength_db: float = 0.0
    n_active_frames: int = 0
    n_gaps: int = 0
    # 由 finalize_tracks 注入,供标注阶段换算时间;不参与数据类比较。
    sample_rate: int = 1

    def time_at(self, sample: int) -> float:
        return sample / self.sample_rate

    @property
    def start_time(self) -> float:
        return self.time_at(self.start_sample)

    @property
    def end_time(self) -> float:
        return self.time_at(self.end_sample)

    @property
    def peak_time(self) -> float:
        return self.time_at(self.peak_sample)

    def to_dict(self) -> dict:
        d = asdict(self)
        d["start_time"] = self.start_time
        d["end_time"] = self.end_time
        d["peak_time"] = self.peak_time
        d.pop("peaks", None)  # 逐帧明细不进汇总 JSON
        return d


def _median(values: list[float]) -> float:
    if not values:
        return 0.0
    s = sorted(values)
    mid = len(s) // 2
    if len(s) % 2:
        return s[mid]
    return 0.5 * (s[mid - 1] + s[mid])


def pick_frame_peaks(
    mags: list[float],
    frame_idx: int,
    start_sample: int,
    valid_samples: int,
    cfg: DetectConfig,
    sample_rate: int,
) -> list[FramePeak]:
    """单窗峰拾取: 局部极大 + 双门限(绝对 dBFS、相对邻域强度)。"""
    n_bins = len(mags)
    max_bin = n_bins - 1
    if cfg.max_freq is not None:
        max_bin = min(max_bin, int(cfg.max_freq * cfg.nfft / sample_rate))
    min_bin = max(1, int(cfg.min_freq * cfg.nfft / sample_rate))
    candidates: list[tuple[int, float, float]] = []

    for b in range(min_bin, max_bin):
        window = mags[max(0, b - LOCAL_MAX_RADIUS) : b + LOCAL_MAX_RADIUS + 1]
        if mags[b] < max(window) or mags[b] <= 0.0:
            continue
        dbfs = dsp.magnitude_to_dbfs(mags[b], cfg.nfft)
        if dbfs < cfg.abs_dbfs:
            continue

        left = mags[max(0, b - NEIGHBOR_OUTER) : max(0, b - NEIGHBOR_INNER + 1)]
        right = mags[min(n_bins, b + NEIGHBOR_INNER) : min(n_bins, b + NEIGHBOR_OUTER + 1)]
        neighbors = left + right
        if len(neighbors) < NEIGHBOR_MIN_BINS:
            continue
        floor = _median(neighbors)
        if floor <= 0.0:
            continue
        strength = 20.0 * math.log10(mags[b] / floor)
        if strength < cfg.strength_db:
            continue
        candidates.append((b, dbfs, strength))

    # 旁瓣抑制: 强峰邻近 bin 内的弱候选是 Hann 窗泄漏,不是独立声纹。
    # 以本窗最强候选为参照全局判定,覆盖主瓣外较远但仍同属一条谱线的旁瓣。
    if not candidates:
        return []
    accepted: list[FramePeak] = []
    strongest_bin, strongest_db, _ = max(candidates, key=lambda c: c[1])
    for b, dbfs, strength in candidates:
        if (
            b != strongest_bin
            and abs(b - strongest_bin) <= SIDELOBE_RADIUS
            and strongest_db - dbfs > SIDELOBE_RATIO_DB
        ):
            continue
        refined = dsp.parabolic_peak(mags, b)
        freq = refined * sample_rate / cfg.nfft
        accepted.append(
            FramePeak(frame_idx, start_sample, valid_samples, freq, dbfs, strength)
        )
    return accepted


class _RawTrack:
    def __init__(self, channel: int, index: int, peak: FramePeak):
        self.channel = channel
        self.index = index
        self.peaks: list[FramePeak] = [peak]
        self.last_frame = peak.frame
        self.closed = False

    def freq_distance(self, freq: float) -> float:
        last = self.peaks[-1].freq
        return abs(freq - last) / max(last, 1e-9)


def detect_channel(
    signal: list[float],
    channel: int,
    sample_rate: int,
    cfg: DetectConfig,
) -> list[_RawTrack]:
    """对一个声道跑完整 STFT + 峰拾取 + 跨窗合并,返回未标注的原始声纹。"""
    cfg.validate()
    hop_time = cfg.hop / sample_rate
    gap_frames = max(1, round(cfg.max_gap / hop_time))
    tol_abs = cfg.freq_tol_min_hz

    active: list[_RawTrack] = []
    finished: list[_RawTrack] = []
    next_index = 0

    for frame_idx, start, valid, mags in dsp.stft(signal, cfg.nfft, cfg.hop):
        peaks = pick_frame_peaks(mags, frame_idx, start, valid, cfg, sample_rate)

        # 超时未续上的声纹先封口。
        still_active: list[_RawTrack] = []
        for tr in active:
            if frame_idx - tr.last_frame > gap_frames:
                tr.closed = True
                finished.append(tr)
            else:
                still_active.append(tr)
        active = still_active

        # 代价矩阵贪心配对: 频率最接近的优先,保证两条并行声纹不会串线。
        candidates = list(peaks)
        pairs: list[tuple[float, int, int]] = []
        for ti, tr in enumerate(active):
            for pi, pk in enumerate(candidates):
                rel = tr.freq_distance(pk.freq)
                abs_diff = abs(pk.freq - tr.peaks[-1].freq)
                if rel <= cfg.freq_tol or abs_diff <= tol_abs:
                    pairs.append((rel, ti, pi))
        pairs.sort(key=lambda item: item[0])
        taken_tracks: set[int] = set()
        taken_peaks: set[int] = set()
        for _cost, ti, pi in pairs:
            if ti in taken_tracks or pi in taken_peaks:
                continue
            taken_tracks.add(ti)
            taken_peaks.add(pi)
            tr = active[ti]
            pk = candidates[pi]
            if pk.frame - tr.last_frame > 1:
                tr.gap_count = getattr(tr, "gap_count", 0) + 1
            tr.peaks.append(pk)
            tr.last_frame = pk.frame

        for pi, pk in enumerate(candidates):
            if pi not in taken_peaks:
                active.append(_RawTrack(channel, next_index, pk))
                next_index += 1

    finished.extend(active)
    return finished


def _union_seconds(peaks: list[FramePeak], sample_rate: int) -> float:
    """活动帧覆盖区间的并集长度(帧重叠不重复计,间断自然被扣除)。"""
    intervals = sorted((p.start_sample, p.start_sample + p.valid_samples) for p in peaks)
    total = 0
    cur_start, cur_end = intervals[0]
    for lo, hi in intervals[1:]:
        if lo <= cur_end:
            cur_end = max(cur_end, hi)
        else:
            total += cur_end - cur_start
            cur_start, cur_end = lo, hi
    total += cur_end - cur_start
    return total / sample_rate


def finalize_tracks(
    raw_tracks: list[_RawTrack],
    sample_rate: int,
    cfg: DetectConfig,
) -> list[Track]:
    """把原始声纹换算成带统计量的 :class:`Track`,并执行最短时长过滤。"""
    hop_time = cfg.hop / sample_rate
    spike_frames = max(3, math.ceil(SPIKE_MAX_SECONDS / hop_time))
    tracks: list[Track] = []

    for raw in raw_tracks:
        peaks = raw.peaks
        start_sample = peaks[0].start_sample
        end_sample = max(p.start_sample + p.valid_samples for p in peaks)
        freqs = [p.freq for p in peaks]
        strengths = [p.strength_db for p in peaks]
        peak = max(peaks, key=lambda p: p.dbfs)
        n_gaps = getattr(raw, "gap_count", 0)

        tr = Track(
            track_id=f"ch{raw.channel + 1}-{raw.index:03d}",
            channel=raw.channel,
            peaks=list(peaks),
            start_sample=start_sample,
            end_sample=end_sample,
            active_seconds=_union_seconds(peaks, sample_rate),
            span_seconds=(end_sample - start_sample) / sample_rate,
            freq_min=min(freqs),
            freq_max=max(freqs),
            freq_median=_median(freqs),
            peak_dbfs=peak.dbfs,
            peak_sample=peak.start_sample,
            peak_frame=peak.frame,
            max_strength_db=max(strengths),
            median_strength_db=_median(strengths),
            n_active_frames=len(peaks),
            n_gaps=n_gaps,
            sample_rate=sample_rate,
        )
        if tr.freq_max - tr.freq_min > DRIFT_RATIO * tr.freq_median:
            tr.labels.append("drifting")
        else:
            tr.labels.append("steady")
        if len(peaks) <= spike_frames and n_gaps == 0:
            tr.labels.append("spike")
        if tr.active_seconds >= cfg.min_duration or cfg.keep_submin or "spike" in tr.labels:
            tracks.append(tr)
    return tracks


def annotate_harmonics(tracks: list[Track]) -> None:
    """谐波标注: 活动帧里存在 2/3/4 倍频伴线的帧占比达标即判为多谐波乐音。

    伴线必须本身也是一条通过门限的声纹,避免把噪声起伏当谐波。
    基频达标后,与之同家族(互为整数倍关系)的声纹一起标 ``harmonic``,
    剪辑师看到的是「这一段含多条稳定谐波」而非只标基频一条。
    """
    by_channel: dict[int, list[Track]] = {}
    for tr in tracks:
        by_channel.setdefault(tr.channel, []).append(tr)

    for ch_tracks in by_channel.values():
        # 先收集所有「基频 -> 倍频伴线」关系及逐帧命中数。
        relation: dict[int, set[int]] = {}
        hit_counts: dict[tuple[int, int], int] = {}
        for base in ch_tracks:
            other_by_frame = {
                id(other): {p.frame: p.freq for p in other.peaks}
                for other in ch_tracks
                if other is not base
            }
            for other in ch_tracks:
                if other is base:
                    continue
                hits = 0
                frame_freq = other_by_frame[id(other)]
                for p in base.peaks:
                    f_other = frame_freq.get(p.frame)
                    if f_other is None:
                        continue
                    ratio = f_other / p.freq
                    if any(abs(ratio - r) <= HARMONIC_RATIO_TOL for r in HARMONIC_RATIOS):
                        hits += 1
                needed = max(2, math.ceil(HARMONIC_FRAME_RATIO * len(base.peaks)))
                if hits >= needed:
                    relation.setdefault(id(base), set()).add(id(other))
                    hit_counts[(id(base), id(other))] = hits

        # 家族闭包: A 的倍频是 B,再经 B 可达的整数倍声纹同属一个家族。
        families: list[set[int]] = []
        by_id = {id(t): t for t in ch_tracks}
        for base_id, partners in relation.items():
            members = {base_id} | set(partners)
            changed = True
            while changed:
                changed = False
                for member in list(members):
                    extra = relation.get(member, set())
                    if not extra <= members:
                        members |= extra
                        changed = True
            if not any(members <= fam for fam in families):
                families = [fam for fam in families if not fam <= members]
                families.append(members)

        for family in families:
            if len(family) < 2:
                continue
            for tid in family:
                tr = by_id[tid]
                if "harmonic" not in tr.labels:
                    tr.labels.append("harmonic")
                tr.harmonic_count = max(tr.harmonic_count, len(family))


def annotate_references(tracks: list[Track], references: list) -> None:
    """参考区间标注: 时间与频段同时重叠才算「参考重叠」。"""
    for tr in tracks:
        for ref in references:
            time_hit = ref.overlaps_time(tr.start_time, tr.end_time)
            freq_hit = ref.overlaps_freq(tr.freq_min, tr.freq_max)
            if time_hit and freq_hit:
                if "ref-overlap" not in tr.labels:
                    tr.labels.append("ref-overlap")
                if ref.note and ref.note not in tr.ref_notes:
                    tr.ref_notes.append(ref.note)


def assign_verdicts(tracks: list[Track]) -> None:
    """三级判定: 参考重叠 / 谐波乐音 / 单窗尖峰归为歧义,其余建议优先回听。"""
    for tr in tracks:
        if "ref-overlap" in tr.labels:
            tr.verdict = "ambiguous:参考频段重叠"
        elif "harmonic" in tr.labels:
            tr.verdict = "ambiguous:多谐波乐音"
        elif "spike" in tr.labels:
            tr.verdict = "ambiguous:孤立尖峰"
        else:
            tr.verdict = "priority:疑似持续啸叫"


@dataclass
class StereoEvent:
    """双声道合并后的一个事件;两个声道各自保留起止与峰值。"""

    event_id: str
    left: Optional[Track] = None
    right: Optional[Track] = None
    labels: list[str] = field(default_factory=list)
    verdict: str = ""

    def channels(self) -> list[Track]:
        return [t for t in (self.left, self.right) if t is not None]

    @property
    def start_sample(self) -> int:
        return min(t.start_sample for t in self.channels())

    @property
    def end_sample(self) -> int:
        return max(t.end_sample for t in self.channels())

    def to_dict(self, sample_rate: int) -> dict:
        return {
            "event_id": self.event_id,
            "start_sample": self.start_sample,
            "end_sample": self.end_sample,
            "start_time": self.start_sample / sample_rate,
            "end_time": self.end_sample / sample_rate,
            "labels": list(self.labels),
            "verdict": self.verdict,
            "left": self.left.to_dict() if self.left else None,
            "right": self.right.to_dict() if self.right else None,
        }


def _time_overlap_ratio(a: Track, b: Track) -> float:
    lo = max(a.start_sample, b.start_sample)
    hi = min(a.end_sample, b.end_sample)
    if hi <= lo:
        return 0.0
    return (hi - lo) / min(a.end_sample - a.start_sample, b.end_sample - b.start_sample)


def _freq_compatible(a: Track, b: Track, cfg: DetectConfig) -> bool:
    # 频段相交,或中位数彼此在续接容差内(漂频声纹的范围可能错开)。
    if a.freq_min < b.freq_max and b.freq_min < a.freq_max:
        return True
    rel = abs(a.freq_median - b.freq_median) / max(a.freq_median, 1e-9)
    return rel <= cfg.freq_tol


def merge_stereo(
    tracks: list[Track], n_channels: int, cfg: DetectConfig
) -> list[StereoEvent]:
    """合并双声道声纹。单声道输入则一条声纹一个事件。

    配对依据时间重叠占比与频率兼容性,贪心取最强重叠;配不上的声纹
    单独成事件,另一侧留空——绝不把左声道端点套到右声道上。
    """
    if n_channels == 1:
        return [StereoEvent(f"E{i + 1:03d}", left=tr) for i, tr in enumerate(tracks)]

    lefts = [t for t in tracks if t.channel == 0]
    rights = [t for t in tracks if t.channel == 1]
    candidates = []
    for li, ltr in enumerate(lefts):
        for ri, rtr in enumerate(rights):
            ratio = _time_overlap_ratio(ltr, rtr)
            if ratio >= 0.3 and _freq_compatible(ltr, rtr, cfg):
                candidates.append((ratio, li, ri))
    candidates.sort(key=lambda item: -item[0])

    used_l: set[int] = set()
    used_r: set[int] = set()
    events: list[StereoEvent] = []
    for _ratio, li, ri in candidates:
        if li in used_l or ri in used_r:
            continue
        used_l.add(li)
        used_r.add(ri)
        events.append(StereoEvent("", left=lefts[li], right=rights[ri]))

    for li, ltr in enumerate(lefts):
        if li not in used_l:
            events.append(StereoEvent("", left=ltr))
    for ri, rtr in enumerate(rights):
        if ri not in used_r:
            events.append(StereoEvent("", right=rtr))

    events.sort(key=lambda ev: ev.start_sample)
    for i, ev in enumerate(events):
        ev.event_id = f"E{i + 1:03d}"
        member_labels = sorted({lab for tr in ev.channels() for lab in tr.labels})
        ev.labels = member_labels
        verdicts = {tr.verdict for tr in ev.channels()}
        ev.verdict = "priority:疑似持续啸叫" if any(v.startswith("priority") for v in verdicts) else sorted(verdicts)[0]
    return events


def run_detection(
    signals: list[list[float]],
    sample_rate: int,
    cfg: DetectConfig,
    references: list | None = None,
) -> tuple[list[Track], list[StereoEvent]]:
    """端到端检测: 逐声道检出 -> 统计 -> 三类标注 -> 双声道合并。"""
    cfg.validate()
    all_tracks: list[Track] = []
    for ch, signal in enumerate(signals):
        raw = detect_channel(signal, ch, sample_rate, cfg)
        all_tracks.extend(finalize_tracks(raw, sample_rate, cfg))

    annotate_harmonics(all_tracks)
    annotate_references(all_tracks, references or [])
    assign_verdicts(all_tracks)
    events = merge_stereo(all_tracks, len(signals), cfg)
    return all_tracks, events
