"""齿声检测：相邻频带相对变化 + 慢基线，区分短促齿声 / 宽带瞬态 / 持续高频底声。

流程：
  1. 四个频带（低频监控、下相邻、目标齿声带、上相邻）经滤波器后做移动 RMS/dB；
  2. 每条 dB 包络取滚动中位数作为“慢基线”（窗长 baseline_ms），
     持续存在的高频底声会进入基线，其相对升高量很小；
  3. 对比评分 score = 目标带升高 - 0.5*(下相邻升高 + 上相邻升高)。
     集中在目标带的短齿声 score 高；宽带脉冲让相邻带一起升高，score 低；
  4. 对“目标带明显升高”的所有段做事件盘点，逐段分类为候选或带理由的拒绝；
  5. 合格候选按 merge_gap_ms 合并很近的两段。
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any

from . import dsp
from .config import Config


REASON_ZH = {
    "duration_too_short": "时长低于最小候选时长，按短瞬态噪点忽略",
    "duration_too_long": "时长超过最大候选时长，更像持续声而非齿声",
    "contrast_below_threshold": "目标带相对相邻带的突出量未达灵敏度阈值",
    "broadband_co_rise": "相邻频带同步升高，属于宽带瞬态而非频带集中的齿声",
    "persistent_bed": "持续存在的高频底声，已被慢基线吸收",
    "none": "未形成事件段",
}


@dataclass
class RawEvent:
    eid: str
    start_sample: int
    end_sample: int
    peak_frame: int
    peak_score_db: float
    peak_exc_sib_db: float
    peak_exc_adj_low_db: float
    peak_exc_adj_high_db: float
    loc_db: float
    duration_ms: float
    decision: str  # "candidate" | "rejected"
    reason: str
    reason_detail: str = ""

    def to_dict(self) -> dict[str, Any]:
        return dict(self.__dict__)


@dataclass
class PersistentRegion:
    start_sample: int
    end_sample: int
    start_ms: float
    end_ms: float
    median_target_dbfs: float
    median_abs_exc_db: float
    reason: str = "persistent_bed"
    reason_zh: str = REASON_ZH["persistent_bed"]

    def to_dict(self) -> dict[str, Any]:
        return dict(self.__dict__)


@dataclass
class Detection:
    sr: int
    n_samples: int
    bands: dict[str, tuple[float, float]]
    centers: list[int]
    win: int
    hop: int
    db: dict[str, list[float]]
    baseline: dict[str, list[float]]
    excursion: dict[str, list[float]]
    score: list[float]
    raw_events: list[RawEvent] = field(default_factory=list)
    persistent_regions: list[PersistentRegion] = field(default_factory=list)
    config: dict[str, Any] = field(default_factory=dict)

    def frame_time_ms(self, k: int) -> float:
        return self.centers[k] / self.sr * 1000.0


def _runs(mask: list[bool]) -> list[tuple[int, int]]:
    runs: list[tuple[int, int]] = []
    i = 0
    n = len(mask)
    while i < n:
        if not mask[i]:
            i += 1
            continue
        j = i
        while j + 1 < n and mask[j + 1]:
            j += 1
        runs.append((i, j))
        i = j + 1
    return runs


def analyze(x: list[float], sr: int, cfg: Config) -> Detection:
    n = len(x)
    bands = cfg.bands(sr)

    # ---- 频带 dB 包络：Hann STFT 频带积分（频带隔离远好于级联 biquad）----
    hop = max(1, int(round(cfg.hop_ms / 1000.0 * sr)))
    centers, band_db, win = dsp.stft_band_db(
        x, sr, bands, n_fft=cfg.fft_size, hop=hop
    )
    smooth_radius = max(0, (max(1, cfg.smooth_frames) - 1) // 2)
    db_smooth: dict[str, list[float]] = {
        name: dsp.moving_average(dbs, radius=smooth_radius)
        for name, dbs in band_db.items()
    }

    nframes = len(centers)
    base_half = max(1, int(round(cfg.baseline_ms / (2.0 * cfg.hop_ms))))
    baseline = {
        name: dsp.rolling_median(db_smooth[name], base_half) for name in bands
    }
    exc = {
        name: [db_smooth[name][k] - baseline[name][k] for k in range(nframes)]
        for name in bands
    }
    # 核心判别：把 dB 包络换回线性功率，减去慢基线功率得到“新增能量”，
    # 再看新增能量有多少集中在目标带（相对两个相邻带的均值）。
    # 这样即使某相邻带自身基线很低、滤波器/窗有少量过渡泄漏，
    # 也不会把泄漏的 dB 升高误判成与目标带同等的变化。
    power = {name: [10.0 ** (v / 10.0) for v in db_smooth[name]] for name in bands}
    base_power = {name: [10.0 ** (v / 10.0) for v in baseline[name]] for name in bands}
    excess = {
        name: [max(0.0, power[name][k] - base_power[name][k]) for k in range(nframes)]
        for name in bands
    }
    p_eps = 1e-10
    score = [
        10.0 * math.log10(
            (excess["sib"][k] + p_eps)
            / (0.5 * (excess["adj_low"][k] + excess["adj_high"][k]) + p_eps)
        )
        for k in range(nframes)
    ]

    det = Detection(
        sr=sr, n_samples=n, bands=bands, centers=centers, win=win, hop=hop,
        db=db_smooth, baseline=baseline, excursion=exc, score=score,
        config=cfg.to_dict(),
    )

    # ---- 事件盘点：目标带相对慢基线明显升高的所有段 ----
    gate = cfg.event_gate_db
    mask = [exc["sib"][k] >= gate for k in range(nframes)]
    raw_events: list[RawEvent] = []
    for idx, (i, j) in enumerate(_runs(mask)):
        # 段样本边界 = 覆盖帧窗的并集 [i*H, j*H+W]
        start_smp = max(0, i * hop)
        end_smp = min(n, j * hop + win)
        dur_ms = (end_smp - start_smp) / sr * 1000.0

        pk = max(range(i, j + 1), key=lambda k: score[k])
        peak_score = score[pk]
        peak_exc_t = max(exc["sib"][i:j + 1])
        e_al = exc["adj_low"][pk]
        e_au = exc["adj_high"][pk]
        # 峰点目标带的绝对电平优势（dB）：事件当下目标带是否真的压过相邻带
        loc = db_smooth["sib"][pk] - max(db_smooth["adj_low"][pk], db_smooth["adj_high"][pk])

        eid = f"E{idx + 1:02d}"
        ev = RawEvent(
            eid=eid,
            start_sample=start_smp,
            end_sample=end_smp,
            peak_frame=pk,
            peak_score_db=peak_score,
            peak_exc_sib_db=peak_exc_t,
            peak_exc_adj_low_db=e_al,
            peak_exc_adj_high_db=e_au,
            loc_db=loc,
            duration_ms=dur_ms,
            decision="candidate",
            reason="",
        )

        # ---- 分类（含未处理理由）----
        neighbor_rise = max(e_al, e_au)
        co_rise = neighbor_rise >= cfg.min_excursion_db
        localized = (
            peak_score >= cfg.sensitivity_db
            and exc["sib"][pk] >= cfg.min_excursion_db
            and loc >= cfg.loc_min_db
        )
        if dur_ms < cfg.min_candidate_ms:
            ev.decision = "rejected"
            ev.reason = "duration_too_short"
            ev.reason_detail = (
                f"段长 {dur_ms:.0f}ms < 最小 {cfg.min_candidate_ms:.0f}ms；"
                f"集中比评分 {peak_score:.1f}dB"
            )
        elif dur_ms > cfg.max_candidate_ms:
            ev.decision = "rejected"
            ev.reason = "duration_too_long"
            ev.reason_detail = (
                f"段长 {dur_ms:.0f}ms > 最大 {cfg.max_candidate_ms:.0f}ms；"
                f"集中比评分 {peak_score:.1f}dB，更像持续声"
            )
        elif localized:
            ev.decision = "candidate"
            ev.reason = "sibilance_candidate"
            ev.reason_detail = (
                f"新增能量集中比 {peak_score:.1f}dB ≥ 灵敏度 {cfg.sensitivity_db:.1f}dB；"
                f"峰点目标带绝对优势 {loc:.1f}dB ≥ {cfg.loc_min_db:.1f}dB；"
                f"目标带升高 {exc['sib'][pk]:.1f}dB，相邻最大升高 {neighbor_rise:.1f}dB；"
                f"段长 {dur_ms:.0f}ms"
            )
        elif co_rise:
            # 集中比不足，但相邻带也同步明显升高 → 宽带瞬态（需求中的诱饵）
            ev.decision = "rejected"
            ev.reason = "broadband_co_rise"
            ev.reason_detail = (
                f"目标带升高 {exc['sib'][pk]:.1f}dB，但下相邻升高 {e_al:.1f}dB、"
                f"上相邻升高 {e_au:.1f}dB（均 ≥ {cfg.min_excursion_db:.1f}dB）；"
                f"新增能量集中比仅 {peak_score:.1f}dB < 灵敏度 {cfg.sensitivity_db:.1f}dB，"
                f"峰点目标带优势 {loc:.1f}dB，相邻频带同步起伏，判为宽带瞬态"
            )
        else:
            ev.decision = "rejected"
            ev.reason = "contrast_below_threshold"
            ev.reason_detail = (
                f"新增能量集中比 {peak_score:.1f}dB < 灵敏度阈值 {cfg.sensitivity_db:.1f}dB；"
                f"目标带升高 {exc['sib'][pk]:.1f}dB，相邻最大升高 {neighbor_rise:.1f}dB，"
                f"峰点目标带优势 {loc:.1f}dB"
            )
        raw_events.append(ev)

    det.raw_events = raw_events
    det.persistent_regions = _find_persistent_regions(det, cfg)
    return det


def _find_persistent_regions(det: Detection, cfg: Config,
                             floor_db: float = -80.0,
                             steady_exc_db: float = 4.0,
                             min_ms: float = 500.0) -> list[PersistentRegion]:
    """找“目标高频带电平持续存在且相对慢基线稳定”的长区域（始终存在的底声）。

    STFT 频带 dB 与 dBFS 有固定窗增益差，因此用很宽的绝对下限（-80，
    数字静音为 -120）排除纯静音；事件把连续区域打断时，按 persist_bridge_ms
    把短间隙桥接起来（合成录音里底声被两个事件切成三段，应还原成一段）。
    """
    nframes = len(det.centers)
    mask = [
        det.db["sib"][k] >= floor_db and abs(det.excursion["sib"][k]) < steady_exc_db
        for k in range(nframes)
    ]
    frame_runs = _runs(mask)

    # 先转样本区间，再桥接被事件打断的短间隙
    intervals: list[tuple[int, int, int, int]] = []  # (smp_a, smp_b, frame_i, frame_j)
    for i, j in frame_runs:
        sa = max(0, i * det.hop)
        eb = min(det.n_samples, j * det.hop + det.win)
        intervals.append((sa, eb, i, j))
    bridge = int(round(cfg.persist_bridge_ms / 1000.0 * det.sr))
    merged_iv: list[list[int]] = []  # [sa, eb, fi, fj]
    for sa, eb, i, j in intervals:
        if merged_iv and sa - merged_iv[-1][1] <= bridge:
            merged_iv[-1][1] = max(merged_iv[-1][1], eb)
            merged_iv[-1][3] = max(merged_iv[-1][3], j)
        else:
            merged_iv.append([sa, eb, i, j])

    regions: list[PersistentRegion] = []
    for sa, eb, i, j in merged_iv:
        dur_ms = (eb - sa) / det.sr * 1000.0
        if dur_ms < min_ms:
            continue
        levels = sorted(det.db["sib"][i:j + 1])
        med_level = levels[len(levels) // 2]
        excs = sorted(abs(det.excursion["sib"][k]) for k in range(i, j + 1))
        med_exc = excs[len(excs) // 2]
        regions.append(
            PersistentRegion(
                start_sample=sa,
                end_sample=eb,
                start_ms=sa / det.sr * 1000.0,
                end_ms=eb / det.sr * 1000.0,
                median_target_dbfs=med_level,
                median_abs_exc_db=med_exc,
            )
        )
    return regions


def merge_candidates(events: list[RawEvent], sr: int, cfg: Config) -> list[dict[str, Any]]:
    """把合格候选中样本间隔 <= merge_gap_ms 的相邻段合并。

    返回合并候选字典列表（含 merged_from 原始事件 eid）。
    """
    cands = [e for e in events if e.decision == "candidate"]
    cands.sort(key=lambda e: e.start_sample)
    gap_samples = int(round(cfg.merge_gap_ms / 1000.0 * sr))
    merged: list[dict[str, Any]] = []
    for ev in cands:
        if merged and ev.start_sample - merged[-1]["end_sample"] <= gap_samples:
            m = merged[-1]
            m["end_sample"] = max(m["end_sample"], ev.end_sample)
            m["duration_ms"] = (m["end_sample"] - m["start_sample"]) / sr * 1000.0
            m["peak_score_db"] = max(m["peak_score_db"], ev.peak_score_db)
            m["loc_db"] = max(m["loc_db"], ev.loc_db)
            m["peak_exc_sib_db"] = max(m["peak_exc_sib_db"], ev.peak_exc_sib_db)
            m["merged_from"].append(ev.eid)
            m["raw_events"].append(ev.to_dict())
        else:
            merged.append(
                {
                    "cid": f"C{len(merged) + 1:02d}",
                    "start_sample": ev.start_sample,
                    "end_sample": ev.end_sample,
                    "duration_ms": ev.duration_ms,
                    "peak_score_db": ev.peak_score_db,
                    "loc_db": ev.loc_db,
                    "peak_exc_sib_db": ev.peak_exc_sib_db,
                    "merged_from": [ev.eid],
                    "raw_events": [ev.to_dict()],
                }
            )
    return merged
