"""纯标准库的场序运动分析与判定。

核心观察（与场序候选的对应关系）：

设源帧 n 的顶场为 T[n]、底场为 B[n]。同帧两场的拍摄时刻相差半个帧周期，
因此无论真实场序如何，``A[n] = diff(T[n], B[n])`` 都是“半帧间隔”的运动差。

- 若真实顺序为 TFF（顶场更早），时间轴上的跨帧相邻对是
  ``C[n] = diff(B[n], T[n+1])``（同样是半帧间隔），而
  ``D[n] = diff(T[n], B[n+1])`` 跨了 1.5 个帧周期，运动差更大；
  候选 ``tff`` 的逐步序列为 T0,B0,T1,B1,...，其代价由 A+C 构成。
- 若真实顺序为 BFF，则平滑的跨帧对是 ``D[n]``，候选 ``bff`` 代价由 A+D 构成。

错误候选还会让运动方块的方向在逐步序列里正负交替（“前进一下又退回来”），
用块匹配估计每一步的水平位移并统计反向率作为旁证。

判定输出五类：recommend_tff / recommend_bff / static / scene_cut / ambiguous。
"""

from __future__ import annotations

import statistics
from dataclasses import asdict, dataclass, field
from typing import Any, Iterable

CATEGORY_TFF = "recommend_tff"
CATEGORY_BFF = "recommend_bff"
CATEGORY_STATIC = "static"
CATEGORY_CUT = "scene_cut"
CATEGORY_AMBIGUOUS = "ambiguous"

CATEGORY_LABELS_ZH = {
    CATEGORY_TFF: "推荐：上场（顶场/偶数行）在先 (TFF)",
    CATEGORY_BFF: "推荐：下场（底场/奇数行）在先 (BFF)",
    CATEGORY_STATIC: "静止片段（无法据运动判定）",
    CATEGORY_CUT: "含画面切换（已单列，分段给出意见）",
    CATEGORY_AMBIGUOUS: "无法判定（候选差异过小或信号冲突）",
}


@dataclass
class Thresholds:
    analyze_width: int = 256          # 分析用场画面宽度（等比缩放，仅用于度量）
    block_size: int = 16              # 块匹配块边长（分析像素）
    search_radius: int = 4            # 块匹配搜索半径
    block_active_mad: float = 6.0     # 块零位移平均绝对差 ≥ 此值视为运动块
    min_active_blocks: int = 2        # 一个场对至少多少个运动块才算有方向
    motion_pair_mad: float = 1.5      # 整场 MAD ≥ 此值视为该场对有运动
    static_activity_mad: float = 1.2  # 中位活动度低于此值且运动场对占比低 → 静止
    static_motion_ratio: float = 0.25
    cut_mad: float = 22.0             # 相邻源帧同 parity 差的 MAD 阈值
    cut_changed_frac: float = 0.25    # 且差异像素占比超过此值才认定切换
    margin_min: float = 0.10          # |D-C|/(C+D) 的最小候选差异
    margin_high: float = 0.25         # 高于此值且方向旁证一致 → 高置信
    reversal_agree: float = 0.20      # 两候选反向率差 ≥ 此值视为方向旁证明确
    min_sign_transitions: int = 4     # 反向率分母少于此值则方向旁证记为不足
    min_run_frames: int = 12          # 切换后允许单独下结论的最短干净段帧数

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


# ---------------------------------------------------------------------------
# 底层度量
# ---------------------------------------------------------------------------
def diff_stats(a: bytes, b: bytes, change_threshold: int = 30) -> tuple[float, float]:
    """返回 (平均绝对差 MAD 0..255, 强差异像素占比)。"""
    n = min(len(a), len(b))
    total = 0
    changed = 0
    for i in range(n):
        d = a[i] - b[i]
        if d < 0:
            d = -d
        total += d
        if d > change_threshold:
            changed += 1
    if n == 0:
        return 0.0, 0.0
    return total / n, changed / n


def block_motion(a: bytes, b: bytes, w: int, h: int, th: Thresholds) -> list[dict[str, Any]]:
    """对场画面做粗块匹配，返回“运动块”的位移向量（a→b 的内容位移）。"""
    bs = th.block_size
    radius = th.search_radius
    vectors: list[dict[str, Any]] = []
    for by in range(0, h, bs):
        bh = min(bs, h - by)
        for bx in range(0, w, bs):
            bw = min(bs, w - bx)
            sad0 = 0
            for yy in range(by, by + bh):
                base = yy * w
                for xx in range(bx, bx + bw):
                    d = a[base + xx] - b[base + xx]
                    sad0 += d if d >= 0 else -d
            mad0 = sad0 / (bw * bh)
            if mad0 < th.block_active_mad:
                continue
            best_sad: int | None = None
            best_dx = best_dy = 0
            for dy in range(-radius, radius + 1):
                y0 = by + dy
                if y0 < 0 or y0 + bh > h:
                    continue
                for dx in range(-radius, radius + 1):
                    x0 = bx + dx
                    if x0 < 0 or x0 + bw > w:
                        continue
                    sad = 0
                    for yy in range(bh):
                        ra = (by + yy) * w + bx
                        rb = (y0 + yy) * w + x0
                        for xx in range(bw):
                            d = a[ra + xx] - b[rb + xx]
                            sad += d if d >= 0 else -d
                    if best_sad is None or sad < best_sad:
                        best_sad = sad
                        best_dx, best_dy = dx, dy
            vectors.append({
                "dx": best_dx, "dy": best_dy,
                "mad0": round(mad0, 3),
                "best_mad": round((best_sad or 0) / (bw * bh), 3),
                "bx": bx, "by": by,
            })
    return vectors


def summarize_vectors(vectors: list[dict[str, Any]]) -> dict[str, Any]:
    count = len(vectors)
    if count == 0:
        return {"active_blocks": 0, "dx_median": None, "dy_median": None,
                "direction_agreement": None}
    dxs = [v["dx"] for v in vectors]
    dys = [v["dy"] for v in vectors]
    dx_med = statistics.median(dxs)
    dy_med = statistics.median(dys)
    if dx_med > 0:
        sign = 1
    elif dx_med < 0:
        sign = -1
    else:
        sign = 0
    if sign != 0:
        agree = sum(1 for dx in dxs if (dx > 0) == (sign > 0) and dx != 0) / count
    else:
        agree = 0.0
    return {"active_blocks": count, "dx_median": dx_med, "dy_median": dy_med,
            "direction_agreement": round(agree, 3)}


def _median(values: list[float]) -> float | None:
    vals = [v for v in values if v is not None]
    return round(statistics.median(vals), 4) if vals else None


def _sign(v: float | None) -> int:
    if v is None:
        return 0
    if v > 0:
        return 1
    if v < 0:
        return -1
    return 0


def reversal_rate(signs: list[int]) -> float | None:
    """相邻有效步方向相反的比例；有效过渡太少返回 None。"""
    trans = 0
    reversals = 0
    prev: int | None = None
    for s in signs:
        if s == 0:
            prev = None
            continue
        if prev is not None:
            trans += 1
            if s != prev:
                reversals += 1
        prev = s
    if trans < 4:
        return None
    return round(reversals / trans, 3)


# ---------------------------------------------------------------------------
# 区间分析
# ---------------------------------------------------------------------------
@dataclass
class RunVerdict:
    r0: int
    r1: int
    frame_count: int
    category: str
    recommended_order: str | None
    confidence: str | None
    reasons: list[str] = field(default_factory=list)
    scores: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def classify_run(*, a_mad: list[float], c_mad: list[float], d_mad: list[float],
                 a_dx: list[float | None], c_dx: list[float | None],
                 d_dx: list[float | None], a_active: list[int],
                 c_active: list[int], d_active: list[int],
                 r0: int, r1: int, th: Thresholds) -> RunVerdict:
    """对一个无切换的干净帧段 [r0, r1) 做判定。"""
    frames = r1 - r0
    a_slice_mad = a_mad[r0:r1]
    a_slice_dx = a_dx[r0:r1]
    a_slice_active = a_active[r0:r1]
    # 跨帧对 k 连接帧 k 与 k+1，要求两帧都在段内：k ∈ [r0, r1-2]
    k_lo, k_hi = r0, r1 - 1  # c/d 数组下标有效范围 [k_lo, k_hi)
    c_slice_mad = c_mad[k_lo:k_hi]
    d_slice_mad = d_mad[k_lo:k_hi]
    c_slice_dx = c_dx[k_lo:k_hi]
    d_slice_dx = d_dx[k_lo:k_hi]
    c_slice_active = c_active[k_lo:k_hi]
    d_slice_active = d_active[k_lo:k_hi]

    a_med = _median(a_slice_mad) or 0.0
    c_med = _median(c_slice_mad) or 0.0
    d_med = _median(d_slice_mad) or 0.0

    pair_total = len(a_slice_mad) + len(c_slice_mad) + len(d_slice_mad)
    motion_hits = 0
    for mad, act in zip(a_slice_mad, a_slice_active):
        if mad >= th.motion_pair_mad or act >= th.min_active_blocks:
            motion_hits += 1
    for mad, act in zip(c_slice_mad, c_slice_active):
        if mad >= th.motion_pair_mad or act >= th.min_active_blocks:
            motion_hits += 1
    for mad, act in zip(d_slice_mad, d_slice_active):
        if mad >= th.motion_pair_mad or act >= th.min_active_blocks:
            motion_hits += 1
    motion_ratio = round(motion_hits / pair_total, 3) if pair_total else 0.0
    activity_med = _median(a_slice_mad + c_slice_mad + d_slice_mad) or 0.0

    # 候选逐步方向序列（带朝向）
    tff_signs: list[int] = []
    bff_signs: list[int] = []
    for n in range(r0, r1):
        tff_signs.append(_sign(a_slice_dx[n - r0]))            # T[n] -> B[n]
        bff_signs.append(-_sign(a_slice_dx[n - r0]))           # B[n] -> T[n]（反向）
        if n < r1 - 1:
            ki = n - r0
            tff_signs.append(_sign(c_slice_dx[ki]))             # B[n] -> T[n+1]
            bff_signs.append(_sign(d_slice_dx[ki]))             # T[n] -> B[n+1]
    rev_tff = reversal_rate(tff_signs)
    rev_bff = reversal_rate(bff_signs)

    margin = (d_med - c_med) / (c_med + d_med + 1e-6)  # >0 ⇒ C 更小 ⇒ TFF 更顺
    margin_abs = abs(margin)
    scores = {
        "mad_a_within_frame_median": round(a_med, 4),
        "mad_c_b_to_next_top_median_tff_cross": round(c_med, 4),
        "mad_d_t_to_next_bottom_median_bff_cross": round(d_med, 4),
        "sad_margin_tff_favor_positive": round(margin, 4),
        "motion_pair_ratio": motion_ratio,
        "activity_mad_median": round(activity_med, 4),
        "reversal_rate_tff_candidate": rev_tff,
        "reversal_rate_bff_candidate": rev_bff,
        "step_signs_tff": tff_signs,
        "step_signs_bff": bff_signs,
        "frames": frames,
        "cross_pairs": len(c_slice_mad),
    }
    reasons: list[str] = []

    # 1) 静止
    if motion_ratio < th.static_motion_ratio and activity_med < th.static_activity_mad:
        reasons.append(
            f"全场运动证据很弱（运动场对占比 {motion_ratio:.0%}，中位 MAD {activity_med:.2f}），"
            "方块/物体未在段内运动，无法用运动方向区分场序"
        )
        return RunVerdict(r0, r1, frames, CATEGORY_STATIC, None, None, reasons, scores)

    # 2) 运动证据不足
    if motion_ratio < 0.4:
        reasons.append(
            f"有少量变化但运动场对占比仅 {motion_ratio:.0%}（阈值 40%），"
            "不足以稳定判断场序"
        )
        return RunVerdict(r0, r1, frames, CATEGORY_AMBIGUOUS, None, "low", reasons, scores)

    # 3) 候选差异过小
    if margin_abs < th.margin_min:
        reasons.append(
            f"两种候选的跨场差异接近：TFF 跨场中位 MAD={c_med:.2f}，"
            f"BFF={d_med:.2f}，相对差 {margin_abs:.1%} < 阈值 {th.margin_min:.0%}，"
            "候选差异很小，建议人工看 compare.html"
        )
        return RunVerdict(r0, r1, frames, CATEGORY_AMBIGUOUS, None, "low", reasons, scores)

    favor_order = "tff" if margin > 0 else "bff"
    favored_cross = c_med if favor_order == "tff" else d_med
    other_cross = d_med if favor_order == "tff" else c_med
    reasons.append(
        f"{'TFF' if favor_order == 'tff' else 'BFF'} 候选的跨帧相邻场运动差更小 "
        f"（{favored_cross:.2f} vs {other_cross:.2f}，相对差 {margin_abs:.1%}），"
        "说明该顺序下相邻场时间间隔均匀、运动连贯"
    )

    rev_contradicts = False
    rev_supports = False
    if rev_tff is not None and rev_bff is not None:
        rev_diff = rev_bff - rev_tff  # >0 ⇒ TFF 候选反向更少 ⇒ 支持 TFF
        if favor_order == "tff":
            if rev_diff >= th.reversal_agree:
                rev_supports = True
                reasons.append(
                    f"逐步方向统计支持 TFF：TFF 序列方向反转率 {rev_tff:.0%}，"
                    f"BFF 序列 {rev_bff:.0%}（错误顺序出现前进/回退交替）"
                )
            elif rev_diff <= -th.reversal_agree:
                rev_contradicts = True
                reasons.append(
                    f"块匹配方向旁证与 SAD 结论冲突：TFF 反转率 {rev_tff:.0%}，"
                    f"BFF {rev_bff:.0%}"
                )
        else:
            if rev_diff <= -th.reversal_agree:
                rev_supports = True
                reasons.append(
                    f"逐步方向统计支持 BFF：BFF 序列方向反转率 {rev_bff:.0%}，"
                    f"TFF 序列 {rev_tff:.0%}（错误顺序出现前进/回退交替）"
                )
            elif rev_diff >= th.reversal_agree:
                rev_contradicts = True
                reasons.append(
                    f"块匹配方向旁证与 SAD 结论冲突：BFF 反转率 {rev_bff:.0%}，"
                    f"TFF {rev_tff:.0%}"
                )
    else:
        reasons.append("段内有效位移步太少，方向反转率未作为旁证（以场间差异为准）")

    if rev_contradicts:
        reasons.append("两类运动信号互相矛盾，按无法判定处理，请人工核对逐场对照页")
        return RunVerdict(r0, r1, frames, CATEGORY_AMBIGUOUS, None, "low", reasons, scores)

    confidence = "high" if (margin_abs >= th.margin_high and (rev_supports or rev_tff is None)) else "medium"
    if confidence == "high":
        reasons.append(f"相对差异 {margin_abs:.0%} 达到高置信阈值 {th.margin_high:.0%}"
                       + ("，且方向旁证一致" if rev_supports else "，方向旁证不足但差异显著"))
    else:
        reasons.append("差异存在但未达高置信阈值，建议结合逐场对照页确认")
    return RunVerdict(r0, r1, frames,
                      CATEGORY_TFF if favor_order == "tff" else CATEGORY_BFF,
                      favor_order, confidence, reasons, scores)


def analyze_pairs(pairs: Iterable[tuple[int, bytes, bytes]], w: int, h: int,
                  fps: float, th: Thresholds | None = None) -> dict[str, Any]:
    """消费按源帧顺序排列的 (全局帧号, top灰场, bottom灰场)，返回完整分析结果。"""
    th = th or Thresholds()
    a_mad: list[float] = []
    a_frac: list[float] = []
    a_dx: list[float | None] = []
    a_active: list[int] = []
    c_mad: list[float] = []
    c_frac: list[float] = []
    c_dx: list[float | None] = []
    c_active: list[int] = []
    d_mad: list[float] = []
    d_frac: list[float] = []
    d_dx: list[float | None] = []
    d_active: list[int] = []
    ft_mad: list[float] = []   # 相邻源帧 top→top，边界 k
    fb_mad: list[float] = []   # 相邻源帧 bottom→bottom
    ft_frac: list[float] = []
    fb_frac: list[float] = []
    gi_list: list[int] = []

    prev_t: bytes | None = None
    prev_b: bytes | None = None

    for gi, top, bottom in pairs:
        gi_list.append(int(gi))
        am, af = diff_stats(top, bottom)
        va = summarize_vectors(block_motion(top, bottom, w, h, th))
        a_mad.append(round(am, 4))
        a_frac.append(round(af, 4))
        a_dx.append(va["dx_median"])
        a_active.append(va["active_blocks"])

        if prev_t is not None and prev_b is not None:
            cm, cf = diff_stats(prev_b, top)          # C: B[k] -> T[k+1]
            vc = summarize_vectors(block_motion(prev_b, top, w, h, th))
            c_mad.append(round(cm, 4)); c_frac.append(round(cf, 4))
            c_dx.append(vc["dx_median"]); c_active.append(vc["active_blocks"])

            dm, df = diff_stats(prev_t, bottom)        # D: T[k] -> B[k+1]
            vd = summarize_vectors(block_motion(prev_t, bottom, w, h, th))
            d_mad.append(round(dm, 4)); d_frac.append(round(df, 4))
            d_dx.append(vd["dx_median"]); d_active.append(vd["active_blocks"])

            ftm, ftf = diff_stats(prev_t, top)
            fbm, fbf = diff_stats(prev_b, bottom)
            ft_mad.append(round(ftm, 4)); ft_frac.append(round(ftf, 4))
            fb_mad.append(round(fbm, 4)); fb_frac.append(round(fbf, 4))

        prev_t, prev_b = top, bottom

    n = len(gi_list)
    cuts: list[dict[str, Any]] = []
    for k in range(len(ft_mad)):
        cut_mad = max(ft_mad[k], fb_mad[k])
        cut_frac = max(ft_frac[k], fb_frac[k])
        if cut_mad >= th.cut_mad and cut_frac >= th.cut_changed_frac:
            new_frame_gi = gi_list[k + 1]  # 边界 k 位于本地帧 k 与 k+1 之间
            cuts.append({
                "boundary_local_k": k,
                "new_source_frame": new_frame_gi,
                "time_sec": round(new_frame_gi / fps, 3) if fps > 0 else None,
                "mad": cut_mad,
                "changed_fraction": cut_frac,
            })

    # 按切换边界切干净段
    boundaries = [c["boundary_local_k"] for c in cuts]
    runs_bounds: list[tuple[int, int]] = []
    start = 0
    for k in boundaries:
        runs_bounds.append((start, k + 1))   # 段结束于切换后第一帧之前：帧 0..k
        start = k + 1
    runs_bounds.append((start, n))

    runs: list[RunVerdict] = []
    for r0, r1 in runs_bounds:
        if r1 - r0 <= 0:
            continue
        verdict = classify_run(
            a_mad=a_mad, c_mad=c_mad, d_mad=d_mad,
            a_dx=a_dx, c_dx=c_dx, d_dx=d_dx,
            a_active=a_active, c_active=c_active, d_active=d_active,
            r0=r0, r1=r1, th=th,
        )
        # 补全局帧号范围
        verdict.scores["global_start_frame"] = gi_list[r0]
        verdict.scores["global_end_frame_exclusive"] = gi_list[min(r1, n - 1)] + 1
        if r1 - r0 < th.min_run_frames and verdict.category in (CATEGORY_TFF, CATEGORY_BFF):
            verdict.confidence = "low"
            verdict.reasons.append(
                f"该干净段仅 {r1-r0} 帧（< {th.min_run_frames}），意见仅作参考"
            )
        runs.append(verdict)

    if not cuts:
        primary = runs[0] if runs else RunVerdict(0, 0, 0, CATEGORY_AMBIGUOUS, None, None,
                                                  ["没有可分析的帧"], {})
        category = primary.category
        recommended = primary.recommended_order
        confidence = primary.confidence
        reasons = primary.reasons
        scores = primary.scores
    else:
        category = CATEGORY_CUT
        recommended = None
        confidence = None
        reasons = [
            f"区间内检测到 {len(cuts)} 处画面切换，已按切换切分并逐段给出意见"
            "（见 runs）；整段不强行给一个场序结论"
        ]
        for c in cuts:
            reasons.append(
                f"切换：源帧 #{c['new_source_frame']} 附近（约 {c['time_sec']}s），"
                f"帧间 MAD={c['mad']:.1f}，强差异像素占比 {c['changed_fraction']:.0%}"
            )
        scores = {"runs": [r.to_dict() for r in runs]}

    return {
        "frames_decoded": n,
        "frame_indices": gi_list,
        "analysis_size": [w, h],
        "thresholds": th.to_dict(),
        "series": {
            "a_mad": a_mad, "a_dx": a_dx, "a_active_blocks": a_active,
            "c_mad": c_mad, "c_dx": c_dx, "c_active_blocks": c_active,
            "d_mad": d_mad, "d_dx": d_dx, "d_active_blocks": d_active,
            "frame_top_diff_mad": ft_mad,
            "frame_bottom_diff_mad": fb_mad,
        },
        "cuts": cuts,
        "runs": [r.to_dict() for r in runs],
        "category": category,
        "category_label_zh": CATEGORY_LABELS_ZH[category],
        "recommended_order": recommended,
        "confidence": confidence,
        "reasons": reasons,
        "scores": scores,
    }
