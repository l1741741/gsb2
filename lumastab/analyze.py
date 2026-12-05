"""逐帧取样统计与稳健亮度增益估计。

设计要点
--------
1. 每个取样框每帧记录 RGB 均值、亮度（由通道均值合成，避免逐像素 Python 循环）、
   饱和像素比例。
2. 各框在同一屏障段（shot/step 切分）内取自身亮度中位数；人或色块经过的帧表现为
   离群，用 MAD 稳健尺度先剔除一轮。
3. 帧增益候选 = 各框当前亮度 / 自身中位数。多框再做一轮跨框一致性投票，
   分歧过大的候选丢弃；最终增益取加权中位数，上下四分位作为可信调整范围。
4. 有效框数不足的帧不做估计，保留原亮度并在报告中逐帧提示。
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .config import Box, RangeSpec, barrier_frames, ramp_specs

_SAT_TABLE = bytes(255 if i >= 255 else 0 for i in range(256))
_EPS = 1e-6


def _sq_sum(plane: bytes) -> int:
    """字节平面平方和，用 256 值直方图在 C 层计数（count），避免逐元素循环。"""
    total = 0
    for value in range(1, 256):
        c = plane.count(value)
        if c:
            total += c * value * value
    return total


# ---------------------------------------------------------------- 小工具

def median(values: list[float]) -> float:
    if not values:
        raise ValueError("median 需要非空列表")
    s = sorted(values)
    m = len(s) // 2
    if len(s) % 2:
        return float(s[m])
    return (s[m - 1] + s[m]) / 2.0


def mad(values: list[float], med: float | None = None) -> float:
    if not values:
        return 0.0
    if med is None:
        med = median(values)
    return median([abs(v - med) for v in values])


def weighted_quantile(pairs: list[tuple[float, float]], q: float) -> float:
    """pairs: (值, 权重)，q∈[0,1]。"""
    if not pairs:
        raise ValueError("weighted_quantile 需要非空列表")
    order = sorted(pairs, key=lambda p: p[0])
    total = sum(w for _, w in order)
    target = q * total
    acc = 0.0
    for value, w in order:
        acc += w
        if acc >= target:
            return float(value)
    return float(order[-1][0])


def weighted_median(pairs: list[tuple[float, float]]) -> float:
    return weighted_quantile(pairs, 0.5)


# ---------------------------------------------------------------- 数据结构

@dataclass
class BoxStat:
    luma: float
    mean_r: float
    mean_g: float
    mean_b: float
    sat_frac: float          # 任一通道达到 255 的像素占比
    std_luma: float = 0.0    # 框内亮度空间标准差（遮挡物会使其骤增）
    color_dist: float = 0.0  # 相对段内基准颜色（归一化 RGB）的漂移距离


@dataclass
class BoxRow:
    frame: int
    box: str
    luma: float
    mean_r: float
    mean_g: float
    mean_b: float
    sat_frac: float
    valid: bool
    reason: str
    candidate: float | None  # 相对自身中位数的增益候选


@dataclass
class FrameResult:
    frame: int
    gain: float | None       # 估计出的帧整体亮度增益（相对段内基准 1.0）
    lo: float | None         # 可信调整范围（增益口径）
    hi: float | None
    n_valid: int
    baseline: float | None   # 慢趋势基线
    factor: float            # 实际施加的修正因子
    kept: bool               # 是否原样保留
    barrier: bool
    reason: str


@dataclass
class AnalysisParams:
    min_boxes: int = 2
    strict_min: bool = False
    z_threshold: float = 5.0
    texture_ratio: float = 3.0
    color_dist_tol: float = 0.15
    consensus_tol: float = 0.12
    slow_window: int = 17
    lowpass_window: int = 9
    trust_expand: float = 0.02
    factor_cap: float = 1.5


@dataclass
class Analysis:
    results: list[FrameResult]
    box_rows: list[BoxRow]
    warnings: list[str] = field(default_factory=list)
    low_confidence_frames: list[int] = field(default_factory=list)
    disagreement_frames: list[int] = field(default_factory=list)


# ---------------------------------------------------------------- 第一遍：取样

def measure_frame(buf: bytes, width: int, boxes: list[Box]) -> list[BoxStat]:
    out: list[BoxStat] = []
    for box in boxes:
        n = box.w * box.h
        sr = sg = sb = 0
        sat = 0
        x_end = box.x + box.w
        pw = x_end - box.x
        # 空间方差按各通道方差加权（权重为亮度系数），与逐像素亮度方差等价：
        # Var(Y)=Σ c_k² Var(ch_k)+2Σ c_k c_l Cov，协方差项在均匀面板上
        # 接近 0，遮挡检测只需要一个对“混入异物”敏感的稳健量
        var_sum = 0.0
        cw2 = (0.2126 ** 2, 0.7152 ** 2, 0.0722 ** 2)
        for y in range(box.y, box.y + box.h):
            base = (y * width + box.x) * 3
            r = buf[base:base + pw * 3:3]
            g = buf[base + 1:base + pw * 3:3]
            b = buf[base + 2:base + pw * 3:3]
            sr += sum(r)
            sg += sum(g)
            sb += sum(b)
            sat += (
                r.translate(_SAT_TABLE).count(255)
                + g.translate(_SAT_TABLE).count(255)
                + b.translate(_SAT_TABLE).count(255)
            )
        # 平方和按整框平面一次性算（C 层），再用 E[X²]-E[X]² 求方差
        planes = []
        for ch in range(3):
            planes.append(b"".join(
                buf[(y * width + box.x) * 3 + ch:
                    (y * width + box.x) * 3 + ch + pw * 3:3]
                for y in range(box.y, box.y + box.h)
            ))
        means = (sr / n, sg / n, sb / n)
        for ch, plane in enumerate(planes):
            var_sum += cw2[ch] * max(_sq_sum(plane) / n - means[ch] ** 2, 0.0)
        mr, mg, mb = means
        luma = 0.2126 * mr + 0.7152 * mg + 0.0722 * mb
        out.append(
            BoxStat(luma, mr, mg, mb, sat / (3.0 * n), var_sum ** 0.5)
        )
    return out


# ---------------------------------------------------------------- 第二遍：估计

def _segments(n_frames: int, barrier: set[int]) -> list[tuple[int, int]]:
    """被屏障帧切开的连续段（不含屏障帧本身）。"""
    segs: list[tuple[int, int]] = []
    start = 0
    for f in range(n_frames):
        if f in barrier:
            if start < f:
                segs.append((start, f - 1))
            start = f + 1
    if start < n_frames:
        segs.append((start, n_frames - 1))
    return segs


def estimate(
    stats: list[list[BoxStat]],
    boxes: list[Box],
    specs: list[RangeSpec],
    params: AnalysisParams,
) -> Analysis:
    n_frames = len(stats)
    n_boxes = len(boxes)
    barrier = barrier_frames(specs)
    ramps = ramp_specs(specs)
    ramp_frames = {f for s in ramps for f in s.frames}
    warnings: list[str] = []

    # 严格模式：框总数低于 min_boxes 时整帧保留；宽松模式降级到单框估计
    strict_gate = params.strict_min and n_boxes < params.min_boxes
    eff_min = params.min_boxes if params.strict_min else min(
        params.min_boxes, n_boxes
    )
    if n_boxes < params.min_boxes:
        warnings.append(
            f"只有 {n_boxes} 个取样框，低于 min_boxes={params.min_boxes}；"
            + (
                "strict_min 已开启，全程保留原亮度。"
                if params.strict_min
                else "将按单框低可信运行，请人工复核曲线后再交片。"
            )
        )

    segs = _segments(n_frames, barrier)
    seg_of = [0] * n_frames
    for si, (a, b) in enumerate(segs):
        for f in range(a, b + 1):
            seg_of[f] = si

    # 每框每段的稳健中心与尺度（基于亮度，不含屏障帧）
    med = [[0.0] * n_boxes for _ in range(n_frames)]
    scale = [[0.0] * n_boxes for _ in range(n_frames)]
    # 段内基准颜色（归一化 RGB 的中位数）与基准纹理（空间标准差中位数），
    # 用于识别“亮度没变但变色/混入异物”的遮挡
    base_rgb = [
        [(0.0, 0.0, 0.0)] * n_boxes for _ in range(len(segs))
    ]
    base_tex = [[0.0] * n_boxes for _ in range(len(segs))]
    for si, (a, b) in enumerate(segs):
        for bi in range(n_boxes):
            vals = [stats[f][bi].luma for f in range(a, b + 1)]
            m = median(vals)
            sd = 1.4826 * mad(vals, m)
            for f in range(a, b + 1):
                med[f][bi] = m
                scale[f][bi] = max(sd, _EPS)
            base_rgb[si][bi] = (
                median([stats[f][bi].mean_r for f in range(a, b + 1)]),
                median([stats[f][bi].mean_g for f in range(a, b + 1)]),
                median([stats[f][bi].mean_b for f in range(a, b + 1)]),
            )
            base_tex[si][bi] = median(
                [stats[f][bi].std_luma for f in range(a, b + 1)]
            )

    box_rows: list[BoxRow] = []
    results: list[FrameResult] = [None] * n_frames  # type: ignore[list-item]

    for f in range(n_frames):
        rows_here: list[BoxRow] = []
        candidates: list[tuple[float, float, int]] = []  # (增益, 权重, 框号)

        for bi, box in enumerate(boxes):
            st = stats[f][bi]
            valid = True
            reason = ""
            cand: float | None = None

            if f in barrier:
                valid, reason = False, "屏障帧（镜头/阶跃）"
            elif st.sat_frac > 0.25:
                valid, reason = False, f"亮部饱和占比 {st.sat_frac:.0%} 过高"
            elif med[f][bi] <= _EPS:
                valid, reason = False, "取样框亮度接近 0，无法估计"
            else:
                z = abs(st.luma - med[f][bi]) / scale[f][bi]
                tex_base = max(base_tex[seg_of[f]][bi], 0.5)
                tex_ratio = st.std_luma / tex_base
                if z > params.z_threshold:
                    valid, reason = False, f"相对自身中位数离群 z={z:.1f}（疑似遮挡）"
                elif tex_ratio > params.texture_ratio and st.std_luma > 2.0:
                    valid = False
                    reason = (
                        f"框内纹理骤增 {tex_ratio:.1f} 倍（疑似物体经过）"
                    )
                else:
                    # 归一化 RGB 漂移：捕捉“亮度接近但颜色变了”的移动色块
                    br, bg, bb = base_rgb[seg_of[f]][bi]
                    cur_sum = max(st.mean_r + st.mean_g + st.mean_b, _EPS)
                    base_sum = max(br + bg + bb, _EPS)
                    cur_n = (st.mean_r / cur_sum, st.mean_g / cur_sum,
                             st.mean_b / cur_sum)
                    ref_n = (br / base_sum, bg / base_sum, bb / base_sum)
                    color_dist = (
                        abs(cur_n[0] - ref_n[0])
                        + abs(cur_n[1] - ref_n[1])
                        + abs(cur_n[2] - ref_n[2])
                    ) / 3.0
                    if color_dist > params.color_dist_tol:
                        valid = False
                        reason = (f"颜色漂移 d={color_dist:.2f}（疑似遮挡物）")
                    else:
                        cand = st.luma / med[f][bi]

            row = BoxRow(f, box.name, st.luma, st.mean_r, st.mean_g, st.mean_b,
                         st.sat_frac, valid, reason, cand)
            rows_here.append(row)
            if valid and cand is not None:
                w = 1.0 / (scale[f][bi] / med[f][bi] + 0.01)
                candidates.append((cand, w, bi))

        # 跨框一致性投票：与候选加权中位数相差超过容差的丢弃，迭代到稳定
        dropped: set[int] = set()
        if len(candidates) >= 2:
            for _ in range(3):
                alive = [c for c in candidates if c[2] not in dropped]
                if len(alive) < eff_min:
                    break
                center = weighted_median([(c, w) for c, w, _ in alive])
                new_drop = {
                    bi for c, _, bi in alive
                    if abs(c / center - 1.0) > params.consensus_tol
                }
                if not new_drop:
                    break
                dropped |= new_drop
            for row in rows_here:
                bi = next((i for i, b in enumerate(boxes) if b.name == row.box), -1)
                if bi in dropped and row.valid:
                    row.valid = False
                    row.reason = "与多数取样框分歧过大（疑似局部遮挡）"
                    row.candidate = None
            candidates = [c for c in candidates if c[2] not in dropped]

        n_valid = len(candidates)
        if strict_gate:
            results[f] = FrameResult(
                f, None, None, None, n_valid, None, 1.0,
                kept=True, barrier=f in barrier,
                reason=f"取样框总数 {n_boxes} 低于 min_boxes，保留原亮度",
            )
        elif n_valid >= eff_min and n_valid > 0:
            pairs = [(c, w) for c, w, _ in candidates]
            g = weighted_median(pairs)
            lo = weighted_quantile(pairs, 0.25)
            hi = weighted_quantile(pairs, 0.75)
            if n_valid == 1:
                lo = hi = g
            reason = (
                "ok"
                if (params.strict_min and n_valid >= params.min_boxes)
                or (not params.strict_min and n_boxes >= params.min_boxes)
                else "低可信（有效框数低于 min_boxes）"
            )
            results[f] = FrameResult(
                f, g, lo, hi, n_valid, None, 1.0,
                kept=False, barrier=f in barrier, reason=reason,
            )
        else:
            if f in barrier:
                # 屏障帧按设计不参与估计，属于“声明保留”，不计入有效框不足告警
                results[f] = FrameResult(
                    f, None, None, None, 0, None, 1.0,
                    kept=True, barrier=True,
                    reason="屏障帧（镜头边界/阶跃），按声明保留原亮度",
                )
            else:
                why = "；".join(sorted({
                    r.reason for r in rows_here if not r.valid
                }))
                results[f] = FrameResult(
                    f, None, None, None, 0, None, 1.0,
                    kept=True, barrier=False,
                    reason=f"有效取样框不足（{n_valid}/{n_boxes}），保留原亮度；{why}",
                )
        box_rows.extend(rows_here)

    _build_baselines(results, segs, ramp_frames, barrier, params)
    _apply_trust_clamp(results, params)

    # 屏障帧是用户声明的保留，不属于“取样失败”，不计入低可信告警
    low_conf = [
        r.frame for r in results
        if not r.barrier and (r.gain is None or "低可信" in r.reason)
    ]
    disagree = [
        r.frame for r in results
        if r.hi is not None and r.lo is not None and r.lo > _EPS
        and r.hi / r.lo - 1.0 > 0.10
    ]
    if low_conf:
        warnings.append(
            f"{len(low_conf)} 帧有效取样框不足或为单框低可信，已保留原亮度，"
            f"详见 adjustments.csv 的 reason 列。"
        )
    if disagree:
        warnings.append(
            f"{len(disagree)} 帧各取样框分歧 >10%，可信调整范围已在曲线与 CSV 中标出，"
            "请对照 box_samples.csv 复核。"
        )
    return Analysis(results, box_rows, warnings, low_conf, disagree)


# ---------------------------------------------------------------- 基线与修正

def _running_median(values: list[tuple[int, float]], window: int,
                    n_frames: int) -> list[float | None]:
    """在带洞的帧序列上做居中滚动中位数。"""
    idx = {f: i for i, (f, _) in enumerate(values)}
    out: list[float | None] = [None] * n_frames
    half = max(window // 2, 1)
    for i, (f, _) in enumerate(values):
        lo_i, hi_i = max(0, i - half), min(len(values), i + half + 1)
        out[f] = median([v for _, v in values[lo_i:hi_i]])
    return out


def _running_mean(values: list[tuple[int, float]], window: int,
                  n_frames: int) -> list[float | None]:
    """在带洞帧序列上做居中滑动均值（低通，压制周期性闪变）。"""
    out: list[float | None] = [None] * n_frames
    half = max(window // 2, 1)
    for i, (f, _) in enumerate(values):
        lo_i, hi_i = max(0, i - half), min(len(values), i + half + 1)
        seg = [v for _, v in values[lo_i:hi_i]]
        out[f] = sum(seg) / len(seg)
    return out


def _interpolate_holes(base: list[float | None], segs: list[tuple[int, int]]
                       ) -> None:
    """段内线性插值填补 None；跨屏障段不补。"""
    for a, b in segs:
        known = [f for f in range(a, b + 1) if base[f] is not None]
        if not known:
            continue
        for f in range(a, b + 1):
            if base[f] is not None:
                continue
            left = [k for k in known if k < f]
            right = [k for k in known if k > f]
            if left and right:
                l, r = left[-1], right[0]
                base[f] = base[l] + (base[r] - base[l]) * (f - l) / (r - l)
            # 单侧无邻居时保持 None，调用方按“保留原亮度”处理
    """段内线性插值填补 None；跨屏障段不补。"""
    for a, b in segs:
        known = [f for f in range(a, b + 1) if base[f] is not None]
        if not known:
            continue
        for f in range(a, b + 1):
            if base[f] is not None:
                continue
            left = [k for k in known if k < f]
            right = [k for k in known if k > f]
            if left and right:
                l, r = left[-1], right[0]
                base[f] = base[l] + (base[r] - base[l]) * (f - l) / (r - l)
            # 单侧无邻居时保持 None，调用方按“保留原亮度”处理


def _build_baselines(results: list[FrameResult], segs: list[tuple[int, int]],
                     ramp_frames: set[int], barrier: set[int],
                     params: AnalysisParams) -> None:
    n = len(results)
    keep = set(ramp_frames) | {f for f in barrier if results[f].gain is not None}

    for a, b in segs:
        # 1) 渐变区间锚点：用区间两侧最近的有效帧做线性参考，区间内整体保留
        for f in range(a, b + 1):
            if f in ramp_frames and results[f].gain is not None:
                results[f].kept = True
                results[f].reason = "ramp 保留区间" if results[f].reason == "ok" \
                    else results[f].reason
                results[f].baseline = results[f].gain

        # 2) 非保留帧上做滚动中位数，得到慢趋势
        vals = [
            (f, results[f].gain)
            for f in range(a, b + 1)
            if f not in keep and results[f].gain is not None
        ]
        base_seg: list[float | None] = [None] * n
        if vals:
            # 两级基线：滚动中位数先去局部毛刺，再滑动均值做低通，
            # 把周期短于 lowpass_window 的灯具闪变压平、留下慢趋势
            med_line = _running_median(vals, params.slow_window, n)
            med_pairs = [(f, med_line[f]) for f, _ in vals
                         if med_line[f] is not None]
            smooth = _running_mean(
                med_pairs, params.lowpass_window, n
            )
            for f in range(a, b + 1):
                base_seg[f] = smooth[f]
            _interpolate_holes(base_seg, [(a, b)])

        for f in range(a, b + 1):
            r = results[f]
            if f in keep:
                continue
            if r.gain is None:
                # 无效帧：段内插值尝试补基线；补不出就保留原亮度
                r.baseline = base_seg[f]
                if r.baseline is None:
                    r.kept = True
                continue
            if base_seg[f] is None:
                r.kept = True
                r.reason = (r.reason + "；段内无有效邻居，保留原亮度").strip("；")
                r.baseline = r.gain
            else:
                r.baseline = base_seg[f]

    for f in barrier:
        r = results[f]
        r.kept = True
        if r.gain is not None:
            r.baseline = r.gain
            if "屏障" not in r.reason and r.reason == "ok":
                r.reason = "屏障帧（镜头/阶跃），保留原亮度"


def _apply_trust_clamp(results: list[FrameResult],
                       params: AnalysisParams) -> None:
    cap = params.factor_cap
    expand = params.trust_expand
    for r in results:
        if r.kept or r.gain is None or r.baseline is None or r.baseline <= _EPS:
            r.factor = 1.0
            continue
        factor = r.gain / r.baseline
        # 可信区间描述的是“当前帧增益估计”本身的不确定度（框间四分位），
        # 不是对修正量的限制；修正目标是慢趋势基线。这里只用它做保守回退：
        # 若基线落在可信区间外超过 expand，说明慢趋势与本帧共识冲突，
        # 修正幅度按冲突比例收缩，避免在分歧帧上过度修正。
        if r.lo is not None and r.hi is not None and r.lo > _EPS:
            lo_e = r.lo / (1.0 + expand)
            hi_e = r.hi * (1.0 + expand)
            if r.baseline < lo_e:
                factor = 1.0 + (factor - 1.0) * max(
                    0.0, r.baseline / lo_e
                )
            elif r.baseline > hi_e:
                factor = 1.0 + (factor - 1.0) * max(
                    0.0, hi_e / r.baseline
                )
        factor = min(max(factor, 1.0 / cap), cap)
        r.factor = factor
