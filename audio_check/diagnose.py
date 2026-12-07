"""窗口统计与残差诊断。

诊断只在证据充分时给出“可能原因”，每条都带可复核的时间、量化证据与候选轨；
证据不足的区段只报差异，绝不替编辑改交接表。

三类可判定问题及证据口径：

* ``gap``（缺段/少片尾）：某分轨在自身放置区间内出现数字零段，且残差能量
  集中在该零段内；或母带有声处没有任何分轨覆盖（片尾/片头缺失）。
* ``invert``（反相）：残差与某轨贡献在区段内 Pearson 相关 ≥ 阈值，且用该轨
  正向贡献能解释残差大部分能量——表中反相开关与实际相反时的典型形态。
* ``offset``（错位）：对残差与信号做有界整数滞后搜索，最佳滞后处相关性与
  能量解释率同时达标；多个区段给出同一滞后才称“固定错位”。
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

from .mix import RemixResult, StemContribution

EPS = 1.0e-12


def dbfs(value: float) -> float:
    if value <= EPS:
        return float("-inf")
    return 20.0 * math.log10(value)


def rms(values) -> float:
    total = 0.0
    for v in values:
        total += v * v
    return math.sqrt(total / len(values)) if values else 0.0


def peak_abs(values) -> float:
    p = 0.0
    for v in values:
        a = abs(v)
        if a > p:
            p = a
    return p


@dataclass
class Window:
    index: int
    start: int
    end: int
    master_rms: tuple[float, float]
    master_peak: tuple[float, float]
    diff_rms: tuple[float, float]
    diff_peak: tuple[float, float]
    active: tuple[bool, bool]
    """母带该声道是否有声（高于静音门限）。"""
    rel_db: tuple[float | None, float | None]
    """残差/母带 RMS 比的分贝值；母带静音时为 None，不给 0 分母误导。"""
    suspicious: tuple[bool, bool]


@dataclass
class Region:
    lo: int
    hi: int  # 排他窗口上界
    start: int
    end: int
    channels: set[int] = field(default_factory=set)


@dataclass
class Finding:
    kind: str  # gap | invert | offset | unexplained
    channel: int  # -1 表示双声道一致
    start: int
    end: int
    message: str
    candidates: list[str] = field(default_factory=list)
    evidence: dict = field(default_factory=dict)
    """机器可读证据，测试与报告共用。"""


# --------------------------------------------------------------------------- #
# 窗口统计
# --------------------------------------------------------------------------- #

def compute_windows(result: RemixResult, window_sec: float,
                    silence_db: float, abs_peak: float,
                    rel_db: float) -> list[Window]:
    sr = result.sample_rate
    w = max(1, round(window_sec * sr))
    silence = 10.0 ** (silence_db / 20.0)
    n = result.n_frames

    windows: list[Window] = []
    idx = 0
    for start in range(0, n, w):
        end = min(n, start + w)
        m_rms = [0.0, 0.0]
        m_peak = [0.0, 0.0]
        d_rms = [0.0, 0.0]
        d_peak = [0.0, 0.0]
        active = [False, False]
        rel: list[float | None] = [None, None]
        susp = [False, False]
        for ch in range(2):
            mseg = result.master[ch][start:end]
            dseg = result.diff[ch][start:end]
            m_rms[ch] = rms(mseg)
            m_peak[ch] = peak_abs(mseg)
            d_rms[ch] = rms(dseg)
            d_peak[ch] = peak_abs(dseg)
            active[ch] = m_rms[ch] > silence
            if active[ch]:
                rel[ch] = dbfs(d_rms[ch] / m_rms[ch]) if m_rms[ch] > EPS else None
                susp[ch] = d_peak[ch] >= abs_peak or (
                    rel[ch] is not None and rel[ch] >= rel_db
                )
            else:
                # 母带静音：只看绝对差，不给相对比例。
                susp[ch] = d_peak[ch] >= abs_peak
        windows.append(Window(
            index=idx, start=start, end=end,
            master_rms=tuple(m_rms), master_peak=tuple(m_peak),
            diff_rms=tuple(d_rms), diff_peak=tuple(d_peak),
            active=tuple(active), rel_db=tuple(rel),
            suspicious=tuple(susp),
        ))
        idx += 1
    return windows


def merge_regions(windows: list[Window], gap_windows: int = 1) -> list[Region]:
    """把相邻可疑窗口合并为区段，允许中间夹 ``gap_windows`` 个正常窗口。"""
    regions: list[Region] = []
    cur_lo: int | None = None
    cur_last = 0
    gap = 0
    for win in windows:
        if any(win.suspicious):
            if cur_lo is None:
                cur_lo = win.index
            elif win.index > cur_last + 1:
                gap += win.index - cur_last - 1
                if gap > gap_windows:
                    regions.append(_make_region(windows, cur_lo, cur_last))
                    cur_lo = win.index
            cur_last = win.index
            gap = 0
    if cur_lo is not None:
        regions.append(_make_region(windows, cur_lo, cur_last))

    for win in windows:
        for r in regions:
            if r.lo <= win.index < r.hi and any(win.suspicious):
                r.channels.update(
                    ch for ch in range(2) if win.suspicious[ch]
                )
    return regions


def _make_region(windows: list[Window], lo: int, hi: int) -> Region:
    return Region(
        lo=lo, hi=hi + 1,
        start=windows[lo].start,
        end=windows[hi].end,
    )


# --------------------------------------------------------------------------- #
# 相关性与滞后搜索
# --------------------------------------------------------------------------- #

def _slice_energy_peak(x, s0: int, s1: int) -> tuple[float, float]:
    """返回区间上的单位采样平均能量（均方值）与峰值。"""
    e = 0.0
    p = 0.0
    for i in range(s0, s1):
        v = x[i]
        e += v * v
        a = abs(v)
        if a > p:
            p = a
    n = max(1, s1 - s0)
    return e / n, p


def pearson(x, y, s0: int, s1: int) -> float:
    """两个等长下标区间上的 Pearson 相关系数；能量过低返回 0。"""
    n = s1 - s0
    if n <= 1:
        return 0.0
    sx = sy = sxx = syy = sxy = 0.0
    for i in range(s0, s1):
        a = x[i]
        b = y[i]
        sx += a
        sy += b
        sxx += a * a
        syy += b * b
        sxy += a * b
    cov = sxy - sx * sy / n
    den = math.sqrt(max(0.0, sxx - sx * sx / n)
                    * max(0.0, syy - sy * sy / n))
    return cov / den if den > EPS else 0.0


def _shift_error(x, y, s0: int, s1: int, lag: int) -> tuple[float, float, int]:
    """最小二乘幅度拟合后的单位采样残差能量、x 能量与有效重叠长度。

    对 ``x[i] ≈ k*y[i-lag]`` 求最优 ``k``（允许为负，错位时本就反号）。
    残差按重叠长度归一化——否则大滞后因重叠样本更少，残差总和天然更小，
    会产生“越偏越优”的假峰。
    """
    lo = max(s0, s0 + lag)
    hi = min(s1, s1 + lag)
    if hi <= lo:
        return float("inf"), 0.0, 0
    ex = ey = xy = 0.0
    for i in range(lo, hi):
        xv = x[i]
        yv = y[i - lag]
        ex += xv * xv
        ey += yv * yv
        xy += xv * yv
    n = hi - lo
    if ex <= EPS or ey <= EPS:
        return float("inf"), ex / n, n
    residual = ex - (xy * xy) / ey
    return max(0.0, residual) / n, ex / n, n


def best_lag(x, y, s0: int, s1: int, max_lag: int) -> tuple[int, float, float]:
    """有界整数滞后搜索（降采样粗定位 + 全速率细化）。

    匹配含义：``x[i] ≈ k*y[i-lag]``，lag 为正表示 y 相对 x 滞后。
    纯 Python 逐采样全量扫描成本过高，因此粗搜索在步进取样后的信号上
    进行（仅用于定位滞后区间），再在最优点附近以全速率逐采样细化，
    滞后精度仍是整数采样。选择指标是最小二乘单位采样残差能量。
    """
    span = s1 - s0
    if span < 16:
        return 0, 0.0, 0.0

    # 粗搜索目标：把单段评估点数压到 ~2000 以内。
    stride = max(1, math.ceil(span / 2000))
    # 所有粗下标原点对齐到 stride 整数倍，保证滞后映射不错位。
    cs0 = s0 // stride
    cs1 = (s1 + stride - 1) // stride
    cbase = (s0 - max_lag) // stride
    c_max = max_lag // stride
    cx = x[cs0 * stride:cs1 * stride:stride]
    cy = y[cbase * stride:(cs1 * stride + stride):stride]
    step = max(1, math.ceil((2 * c_max + 1) / 96))

    def coarse_ratio(clag: int) -> float:
        # 全速率约定 x[i] ≈ k*y[i-lag]，lag=clag*stride。
        # i=(cs0+t)*stride 时 y 的粗下标为 cs0+t-cbase-clag。
        shift = cs0 - cbase - clag
        lo = max(0, -shift)
        hi = min(len(cx), len(cy) - shift)
        if hi - lo < max(8, int(0.8 * len(cx))):
            return float("inf")
        ex = ey = xy = 0.0
        for t in range(lo, hi):
            a = cx[t]
            b = cy[t + shift]
            ex += a * a
            ey += b * b
            xy += a * b
        n = hi - lo
        if ex <= EPS or ey <= EPS:
            return float("inf")
        return max(0.0, (ex - xy * xy / ey) / n)

    rough_c = min(
        range(-c_max, c_max + 1, step),
        key=coarse_ratio,
        default=0,
    )
    # 全速率细化区间：粗最优点 ± 一个粗步（已含网格量化误差）。
    radius = (step + 1) * stride
    rough = rough_c * stride

    def eval_lag(lag: int) -> tuple[float, int, float]:
        residual, ex, overlap = _shift_error(x, y, s0, s1, lag)
        if not overlap or ex <= EPS or overlap < 0.8 * span:
            return float("inf"), lag, 0.0
        return residual, lag, 1.0 - residual / ex

    lo_lag = max(-max_lag, rough - radius)
    hi_lag = min(max_lag, rough + radius)
    fine = [eval_lag(lag) for lag in range(lo_lag, hi_lag + 1)]
    _, lag, explained = min(fine, key=lambda t: t[0])
    if lag == 0:
        return 0, 0.0, 0.0
    lo = max(s0, s0 + lag)
    hi = min(s1, s1 + lag)
    r = _pearson_shifted(x, y, lo, hi, lag) if hi > lo else 0.0
    return lag, r, explained


def _pearson_shifted(x, y, lo: int, hi: int, lag: int) -> float:
    n = hi - lo
    if n <= 1:
        return 0.0
    sx = sy = sxx = syy = sxy = 0.0
    for i in range(lo, hi):
        a = x[i]
        b = y[i - lag]
        sx += a
        sy += b
        sxx += a * a
        syy += b * b
        sxy += a * b
    cov = sxy - sx * sy / n
    den = math.sqrt(max(0.0, sxx - sx * sx / n)
                    * max(0.0, syy - sy * sy / n))
    return cov / den if den > EPS else 0.0


# --------------------------------------------------------------------------- #
# 区段诊断
# --------------------------------------------------------------------------- #

def _zero_runs(c, span_lo: int, span_hi: int, min_run: int):
    """产出 c 在 [span_lo, span_hi) 内的连续精确零段。"""
    run_start = None
    for i in range(span_lo, span_hi):
        if c[i] == 0.0:
            if run_start is None:
                run_start = i
        elif run_start is not None:
            if i - run_start >= min_run:
                yield run_start, i
            run_start = None
    if run_start is not None and span_hi - run_start >= min_run:
        yield run_start, span_hi


def _detect_gaps(result: RemixResult, region: Region,
                 min_gap_samples: int, silence: float,
                 r_thresh: float) -> list[Finding]:
    findings: list[Finding] = []
    s0, s1 = region.start, region.end

    # 1) 没有任何分轨覆盖的区段（片尾/片头缺失）。
    covered: list[tuple[int, int]] = []
    endings: list[tuple[str, int]] = []
    for c in result.contributions:
        start = c.spec.offset
        end = start + c.n_frames
        covered.append((start, end))
        endings.append((c.spec.name, end))
    uncovered_runs: list[tuple[int, int]] = []
    cursor = s0
    for start, end in sorted(covered):
        if start > cursor:
            uncovered_runs.append((cursor, min(start, s1)))
        if end > cursor:
            cursor = end
    if cursor < s1:
        uncovered_runs.append((max(cursor, s0), s1))

    for run_lo, run_hi in uncovered_runs:
        if run_hi - run_lo < min_gap_samples:
            continue
        m_peak = max(peak_abs(result.master[ch][run_lo:run_hi])
                     for ch in range(2))
        mix_peak = max(peak_abs(result.mix[ch][run_lo:run_hi])
                       for ch in range(2))
        if m_peak > silence and mix_peak < 0.1 * m_peak + EPS:
            last_stems = sorted(endings, key=lambda t: -t[1])[:2]
            findings.append(Finding(
                kind="gap", channel=-1, start=run_lo, end=run_hi,
                message=(
                    f"母带在 {fmt_time(run_lo, result.sample_rate)}–"
                    f"{fmt_time(run_hi, result.sample_rate)} 有声"
                    f"(峰值 {dbfs(m_peak):.1f} dBFS)，但没有任何分轨覆盖；"
                    f"重混近静音，疑似缺片尾/片头"
                ),
                candidates=[name for name, _ in last_stems],
                evidence={"type": "uncovered",
                          "master_peak": m_peak, "mix_peak": mix_peak},
            ))

    # 2) 分轨自身放置区间内的数字零段，且残差集中在该段。
    for contrib in result.contributions:
        spec = contrib.spec
        span_lo = max(s0, spec.offset)
        span_hi = min(s1, spec.offset + contrib.n_frames)
        if span_hi <= span_lo:
            continue
        for ch in (0, 1):
            c = contrib.channels[ch]
            for run_lo, run_hi in _zero_runs(c, span_lo, span_hi,
                                             min_gap_samples):
                m_peak = peak_abs(result.master[ch][run_lo:run_hi])
                if m_peak <= silence:
                    continue
                in_rms = rms(result.diff[ch][run_lo:run_hi])
                outside = (result.diff[ch][span_lo:run_lo]
                           + result.diff[ch][run_hi:span_hi])
                out_rms = rms(outside) if outside else 0.0
                if in_rms >= 3.0 * (out_rms + EPS):
                    findings.append(Finding(
                        kind="gap", channel=ch, start=run_lo, end=run_hi,
                        message=(
                            f"分轨 {spec.name} 在 "
                            f"{fmt_time(run_lo, result.sample_rate)}–"
                            f"{fmt_time(run_hi, result.sample_rate)} "
                            f"({'左右'[ch]}声道) 为数字零，残差 RMS "
                            f"{dbfs(in_rms):.1f} dBFS 且集中在该段"
                            f"（段外仅 {dbfs(out_rms):.1f} dBFS），疑似缺段"
                        ),
                        candidates=[spec.name],
                        evidence={
                            "type": "zero_run", "stem": spec.name,
                            "diff_rms_inside": in_rms,
                            "diff_rms_outside": out_rms,
                        },
                    ))

    # 3) 分轨有声、母带却缺了这一段（母带侧缺段，含“少一小段/少片尾”）。
    #    稳态床底即使在缺段内仍存在，整窗能量比常常不塌缩；可靠标记是
    #    残差能量相对区段外基线突然集中，且残差与该轨正向贡献高相关。
    win = max(1, round(0.02 * result.sample_rate))
    for contrib in result.contributions:
        spec = contrib.spec
        span_lo = max(s0, spec.offset)
        span_hi = min(s1, spec.offset + contrib.n_frames)
        if span_hi - span_lo < min_gap_samples:
            continue
        for ch in (0, 1):
            c = contrib.channels[ch]
            diff = result.diff[ch]
            # 基线：区段起点之前与终点之后的残差能量，没有邻域就退化为
            # 该分轨放置范围内的全段平均。
            neigh = diff[max(span_lo, s0 - win * 10):s0] \
                + diff[s1:min(span_hi, s1 + win * 10)]
            base_e = (
                sum(v * v for v in neigh) / len(neigh)
                if neigh else
                sum(v * v for v in diff[span_lo:span_hi])
                / max(1, span_hi - span_lo)
            )
            run_start = None
            pos = span_lo
            while pos < span_hi:
                w_lo, w_hi = pos, min(span_hi, pos + win)
                d_e, _ = _slice_energy_peak(diff, w_lo, w_hi)
                c_e, _ = _slice_energy_peak(c, w_lo, w_hi)
                # 残差显著高于基线（≥3 倍）且该轨在窗内确实有声。
                hot = c_e > silence ** 2 and d_e > 3.0 * (base_e + EPS)
                if hot:
                    if run_start is None:
                        run_start = w_lo
                elif run_start is not None:
                    if w_lo - run_start >= min_gap_samples:
                        f = _master_side_gap(
                            result, ch, c, diff, spec.name,
                            run_start, w_lo, r_thresh
                        )
                        if f is not None:
                            findings.append(f)
                    run_start = None
                pos = w_hi
            if run_start is not None and \
                    span_hi - run_start >= min_gap_samples:
                f = _master_side_gap(
                    result, ch, c, diff, spec.name,
                    run_start, span_hi, r_thresh
                )
                if f is not None:
                    findings.append(f)
    return findings


def _master_side_gap(result: RemixResult, ch: int, contrib, diff,
                     stem_name: str, run_lo: int, run_hi: int,
                     r_thresh: float) -> Finding | None:
    """母带侧缺段的相关性与能量解释率验证。"""
    r = pearson(diff, contrib, run_lo, run_hi)
    de = sum(diff[i] * diff[i] for i in range(run_lo, run_hi))
    if de <= EPS or r < r_thresh:
        return None
    err = 0.0
    for i in range(run_lo, run_hi):
        d = diff[i] - contrib[i]
        err += d * d
    explained = 1.0 - err / de
    if explained < 0.8:
        return None
    in_rms = rms(diff[run_lo:run_hi])
    return Finding(
        kind="gap", channel=ch, start=run_lo, end=run_hi,
        message=(
            f"母带在 {fmt_time(run_lo, result.sample_rate)}–"
            f"{fmt_time(run_hi, result.sample_rate)} ({'左右'[ch]}声道) "
            f"缺失分轨 {stem_name} 的有声内容，残差与该轨正向贡献相关 "
            f"{r:.3f}、解释 {explained * 100:.0f}% 残差能量（残差 RMS "
            f"{dbfs(in_rms):.1f} dBFS），疑似母带侧缺段/少片"
        ),
        candidates=[stem_name],
        evidence={"type": "master_side", "stem": stem_name,
                  "pearson": r, "explained": explained,
                  "diff_rms_inside": in_rms},
    )


def _detect_inverts(result: RemixResult, s0: int, s1: int,
                    channels: set[int], zero_spans: list[tuple[int, int]],
                    r_thresh: float) -> list[Finding]:
    """反相检测：残差与正向贡献高相关且能量可被解释。

    缺段（数字零段）造成的同向残差与反相形态相同，因此零段区间从相关性
    统计中剔除——缺段交给 :func:`_detect_gaps` 用专属证据判定。
    """
    def active(i: int) -> bool:
        return not any(a <= i < b for a, b in zero_spans)

    findings: list[Finding] = []
    for ch in sorted(channels):
        diff = result.diff[ch]
        de = sum(diff[i] * diff[i] for i in range(s0, s1) if active(i))
        if de <= EPS:
            continue
        signals = [("全部分轨(母带整体反相)", result.mix[ch])]
        signals.extend(
            (c.spec.name, c.channels[ch]) for c in result.contributions
        )
        for name, sig in signals:
            se = sum(sig[i] * sig[i] for i in range(s0, s1) if active(i))
            if se <= EPS:
                continue
            n = sx = sy = sxx = syy = sxy = 0
            err = 0.0
            for i in range(s0, s1):
                if not active(i):
                    continue
                a, b = diff[i], sig[i]
                n += 1
                sx += a
                sy += b
                sxx += a * a
                syy += b * b
                sxy += a * b
                d = a - b
                err += d * d
            if n <= 1:
                continue
            cov = sxy - sx * sy / n
            den = math.sqrt(max(0.0, sxx - sx * sx / n)
                            * max(0.0, syy - sy * sy / n))
            r = cov / den if den > EPS else 0.0
            explain = 1.0 - err / de
            if r >= r_thresh and explain >= 0.5:
                findings.append(Finding(
                    kind="invert", channel=ch, start=s0, end=s1,
                    message=(
                        f"{'左右'[ch]}声道残差与 {name} 的正向贡献相关系数 "
                        f"{r:.3f}、可解释 {explain * 100:.0f}% 残差能量，"
                        f"疑似反相开关与实际相反"
                    ),
                    candidates=[name],
                    evidence={"pearson": r, "explained": explain,
                              "stem": name},
                ))
    return findings


def _detect_offsets(result: RemixResult, s0: int, s1: int,
                    channels: set[int], max_lag: int,
                    r_thresh: float) -> list[Finding]:
    """单分段错位检测：逐分轨滞后匹配 + 零滞后能量裕度。

    持续纯音在任意滞后上归一化相关都可能很高，因此必须同时满足：

    1. 最佳滞后处 Pearson 达标（错位时相关为负属正常形态，取绝对值）；
    2. 单位采样残差比零滞后显著下降——只有真滞后把瞬态也对齐才会发生。

    不在单分段上做整条重混复核：未移位的其它分轨会污染重混相关性。
    跨分段的同一滞后一致性由 :func:`diagnose` 的投票机制保证。
    """
    findings: list[Finding] = []
    for ch in sorted(channels):
        diff = result.diff[ch]
        de, _ = _slice_energy_peak(diff, s0, s1)
        if de <= EPS:
            continue

        for c in result.contributions:
            se, _ = _slice_energy_peak(c.channels[ch], s0, s1)
            if se <= EPS:
                continue
            # 零滞后先验：若该轨在零滞后下已与残差几乎不相关，它不是
            # 错位候选（错位轨在零滞后处也应有明显结构），跳过昂贵搜索。
            r0 = pearson(diff, c.channels[ch], s0, s1)
            if abs(r0) < 0.3:
                continue
            lag, r, explained = best_lag(
                diff, c.channels[ch], s0, s1, max_lag
            )
            if not (lag and abs(r) >= r_thresh and explained >= 0.6):
                continue
            zero_res, _, _ = _shift_error(
                diff, c.channels[ch], s0, s1, 0
            )
            best_res = de * (1.0 - explained)
            if zero_res <= EPS or best_res > 0.8 * zero_res:
                continue
            findings.append(Finding(
                kind="offset", channel=ch, start=s0, end=s1,
                message=(
                    f"{'左右'[ch]}声道残差在错位 {lag} 采样 "
                    f"({lag / result.sample_rate * 1000:+.2f} ms) 处与分轨 "
                    f"{c.spec.name} 相关 {r:.3f}、解释 {explained * 100:.0f}%"
                    f" 残差能量，残差较零滞后下降 "
                    f"{(1.0 - best_res / zero_res) * 100:.0f}%"
                ),
                candidates=[c.spec.name],
                evidence={"lag": lag, "pearson": r,
                          "explained": explained,
                          "zero_lag_residual": zero_res,
                          "best_residual": best_res,
                          "stems": [c.spec.name]},
            ))
    return findings


def _subsegments(region: Region, max_len: int,
                 sample_rate: int) -> list[tuple[int, int]]:
    """把长区段切成分析分段（投票用）。

    分段步长优先取 250 ms（瞬态密集轨的常见节拍网格，且保证一个分段内含
    完整瞬态），再受 ``max_len`` 上限约束并对齐到 100 ms 网格。
    """
    grid = round(0.1 * sample_rate)
    preferred = round(0.25 * sample_rate)
    step = min(preferred, max_len)
    step = max(grid, (step // grid) * grid)
    out: list[tuple[int, int]] = []
    pos = region.start
    while pos < region.end:
        nxt = min(region.end, pos + step)
        out.append((pos, nxt))
        pos = nxt
    return out


def _collect_zero_spans(result: RemixResult, s0: int, s1: int,
                        min_gap: int) -> list[tuple[int, int]]:
    spans: list[tuple[int, int]] = []
    for contrib in result.contributions:
        spec = contrib.spec
        lo = max(s0, spec.offset)
        hi = min(s1, spec.offset + contrib.n_frames)
        if hi <= lo:
            continue
        for ch in (0, 1):
            spans.extend(_zero_runs(contrib.channels[ch], lo, hi, min_gap))
    return spans


def _merge_gap_findings(result: RemixResult, findings: list[Finding],
                        max_gap_samples: int) -> list[Finding]:
    """合并同声道、同候选轨、间隔很短的缺段条目（塌缩判据按短窗扫描会碎）。"""
    gaps = [f for f in findings if f.kind == "gap"]
    others = [f for f in findings if f.kind != "gap"]
    groups: list[Finding] = []
    for f in sorted(gaps, key=lambda x: (x.channel, x.start)):
        if groups:
            prev = groups[-1]
            same = (
                prev.channel == f.channel
                and prev.candidates == f.candidates
                and f.start - prev.end <= max_gap_samples
            )
            if same:
                prev.end = f.end
                prev.evidence["merged"] = prev.evidence.get("merged", 1) + 1
                continue
        groups.append(Finding(
            kind=f.kind, channel=f.channel, start=f.start, end=f.end,
            message=f.message, candidates=list(f.candidates),
            evidence=dict(f.evidence),
        ))

    # 用合并后的完整区间重写消息与相关性证据。
    out: list[Finding] = []
    for g in groups:
        if g.evidence.get("merged"):
            contrib = next(
                (c for c in result.contributions
                 if c.spec.name == g.candidates[0]), None
            )
            if contrib is not None and g.channel >= 0:
                sig = contrib.channels[g.channel]
                r = pearson(result.diff[g.channel], sig, g.start, g.end)
                de = sum(v * v for v in
                         result.diff[g.channel][g.start:g.end])
                err = sum((result.diff[g.channel][i] - sig[i]) ** 2
                          for i in range(g.start, g.end))
                explained = 1.0 - err / de if de > EPS else 0.0
                g.evidence.update({"pearson": r, "explained": explained})
                g.message = (
                    f"母带在 {fmt_time(g.start, result.sample_rate)}–"
                    f"{fmt_time(g.end, result.sample_rate)} "
                    f"({'左右'[g.channel]}声道) 缺失分轨 "
                    f"{g.candidates[0]} 的有声内容（合并 "
                    f"{g.evidence.get('merged', 1) + 1} 个残差热点窗），"
                    f"残差与该轨正向贡献相关 {r:.3f}、解释 "
                    f"{explained * 100:.0f}% 残差能量，疑似母带侧缺段/少片"
                )
        out.append(g)
    return out + others


def diagnose(result: RemixResult, windows: list[Window],
             regions: list[Region], *,
             max_lag_samples: int, silence_db: float = -60.0,
             min_gap_sec: float = 0.02,
             r_thresh: float = 0.9, corr_cap: int = 20000) -> list[Finding]:
    """对每个可疑区段给出证据化判断；无证据的区段只报差异。

    流程（按证据形态排他）：

    1. 缺段/少片尾：数字零段 + 残差能量集中，或母带有声但无分轨覆盖。
       命中后跳过该声道的反相/错位检测，避免同向残差被误判反相。
    2. 反相：残差与正向贡献高相关（零段区间不参与统计）。
    3. 错位：长区段切成分段分别做滞后搜索，同滞后分段 ≥2 才称固定错位，
       否则只称局部错位；候选轨按相同滞后回查。
    """
    min_gap = max(1, round(min_gap_sec * result.sample_rate))
    silence = 10.0 ** (silence_db / 20.0)
    findings: list[Finding] = []

    for region in regions:
        gap_findings = _detect_gaps(result, region, min_gap, silence,
                                    r_thresh)
        gap_findings = _merge_gap_findings(
            result, gap_findings,
            max_gap_samples=round(0.5 * result.sample_rate)
        )
        findings.extend(gap_findings)
        gap_channels = {f.channel for f in gap_findings if f.channel >= 0}
        remaining = region.channels - gap_channels
        if not remaining:
            continue

        zero_spans = _collect_zero_spans(
            result, region.start, region.end, min_gap
        )
        findings.extend(_detect_inverts(
            result, region.start, region.end, remaining,
            zero_spans, r_thresh
        ))

        # 错位：分段投票。
        votes: dict[tuple[int, int], list[Finding]] = {}
        for s0, s1 in _subsegments(region, corr_cap, result.sample_rate):
            for f in _detect_offsets(result, s0, s1, remaining,
                                     max_lag_samples, r_thresh):
                votes.setdefault((f.channel, f.evidence["lag"]), []).append(f)
        for (ch, lag), group in votes.items():
            base = group[0]
            count = len(group)
            fixed = count >= 2
            base.message += (
                f"；{count} 个分析分段给出同一滞后，"
                + ("判定为固定错位" if fixed else "仅单分段命中，按局部错位处理")
            )
            base.start = group[0].start
            base.end = group[-1].end
            base.evidence["segments"] = count
            base.evidence["fixed"] = fixed
            merged_candidates = sorted({
                cand for f in group for cand in f.candidates
            })
            base.candidates = merged_candidates
            base.evidence["stems"] = merged_candidates
            findings.append(base)

        kinds = {f.kind for f in findings
                 if region.start <= f.start < region.end}
        if not (kinds & {"gap", "invert", "offset"}):
            chs = "/".join("左右"[c] for c in sorted(region.channels))
            peaks = [
                dbfs(max(w.diff_peak[c] for w in
                         windows[region.lo:region.hi]))
                for c in sorted(region.channels)
            ]
            findings.append(Finding(
                kind="unexplained",
                channel=-1 if len(region.channels) == 2 else
                next(iter(region.channels)),
                start=region.start, end=region.end,
                message=(
                    f"{chs}声道在 "
                    f"{fmt_time(region.start, result.sample_rate)}–"
                    f"{fmt_time(region.end, result.sample_rate)} 存在差异"
                    f"（残差峰值 {', '.join(f'{p:.1f} dBFS' for p in peaks)}），"
                    "未达到错位/反相/缺段的证据门限，只报告差异，不修改交接表"
                ),
            ))
    return findings


def fmt_time(sample: int, sample_rate: int) -> str:
    sec = sample / sample_rate
    m = int(sec // 60)
    return f"{m}:{sec - m * 60:06.3f}"
