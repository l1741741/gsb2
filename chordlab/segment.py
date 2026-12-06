"""从逐帧证据还原连续区间并分组。

流程（Python 权威实现；``chordlab/web/segment.js`` 为同构移植，供 HTML 滑块预览）：

1. 对 24 和弦逐帧分数做居中方框平滑，抑制单帧抖动；
2. 每帧给出代码：``SIL`` 静音 / ``N`` 只有一个音名 / ``W`` 有声但无确认键音 /
   否则取平滑后分数最高的和弦标签；
3. 对代码做 3 帧多数投票，得到稳定的标签序列；
4. 切成连续 run；对短于 ``min_stable_ms`` 且被同标签两侧夹住的碎片做合并；
   其余短片段保留并打 ``stable=False``（不删除，供核听）；
5. 每个 run 累计各音名证据（跨重叠窗求和），在累计向量上重排候选，
   并结合持续音数、最高分、候选分差给出类别与置信提示。

类别（报告中分区展示）：
- ``silence``     静音
- ``single``      只有单音（输出「无和弦」，低音即该音）
- ``insufficient`` 证据不足
- ``ambiguous``   有两个近似候选（分差小于 margin）
- ``chord``       稳定和弦（推断根音来自和弦集合，与最低音相互独立）
"""

from __future__ import annotations

import statistics
from dataclasses import dataclass, asdict
from typing import Any, Dict, List, Optional, Sequence

from .chords import CHORD_KEYS, pitch_class_ranking, score_chords
from .notes import NO_CHORD, label_display, midi_to_name

SIL = "SIL"
SINGLE_CODE = NO_CHORD  # "N"
WEAK_CODE = "W"

CATEGORY_SILENCE = "silence"
CATEGORY_SINGLE = "single"
CATEGORY_INSUFFICIENT = "insufficient"
CATEGORY_AMBIGUOUS = "ambiguous"
CATEGORY_CHORD = "chord"

CATEGORY_LABELS_ZH = {
    CATEGORY_SILENCE: "静音",
    CATEGORY_SINGLE: "只有单音",
    CATEGORY_INSUFFICIENT: "证据不足",
    CATEGORY_AMBIGUOUS: "两个近似候选",
    CATEGORY_CHORD: "稳定和弦",
}


@dataclass
class SegmentParams:
    min_stable_ms: float = 450.0   # 最短稳定时间（用户可调）
    margin: float = 0.08           # 前两名候选分差阈值（用户可调）
    evidence_min: float = 0.60     # 累计余弦分低于此值视为证据不足
    silence_db: float = -48.0      # 帧 RMS dB 低于此值视为静音
    score_radius: int = 1          # 分数平滑半径（1 => 3 帧）
    vote_radius: int = 1           # 标签多数投票半径（1 => 3 帧）
    persist_ratio: float = 0.6     # 音名在 run 内多少比例帧出现才算持续


def smooth_score_vectors(vectors: Sequence[Sequence[float]], radius: int) -> List[List[float]]:
    """居中方框平滑；边缘按可用窗口平均。"""
    out: List[List[float]] = []
    n = len(vectors)
    for i in range(n):
        lo = max(0, i - radius)
        hi = min(n - 1, i + radius)
        width = hi - lo + 1
        dim = len(vectors[i])
        acc = [0.0] * dim
        for j in range(lo, hi + 1):
            v = vectors[j]
            for k in range(dim):
                acc[k] += v[k]
        out.append([a / width for a in acc])
    return out


def argmax_key(scores: Sequence[float]) -> str:
    """最高分标签；并列时按 CHORD_KEYS 固定顺序取靠前（严格大于才更新）。"""
    best_i = 0
    best_v = scores[0]
    for i in range(1, len(scores)):
        if scores[i] > best_v:
            best_v = scores[i]
            best_i = i
    return CHORD_KEYS[best_i]


def frame_codes(frames: Sequence[Any], smooth_scores: Sequence[Sequence[float]],
                silence_db: float) -> List[str]:
    codes: List[str] = []
    for f, sc in zip(frames, smooth_scores):
        if f.db < silence_db:
            codes.append(SIL)
        elif len(f.active) <= 1:
            codes.append(SINGLE_CODE)
        elif not f.active:
            codes.append(WEAK_CODE)
        else:
            codes.append(argmax_key(sc))
    return codes


def majority_vote(codes: Sequence[str], radius: int) -> List[str]:
    """居中窗口多数投票；并列时取窗口内最先出现的码（与 JS 移植一致）。"""
    n = len(codes)
    out: List[str] = []
    for i in range(n):
        lo = max(0, i - radius)
        hi = min(n - 1, i + radius)
        counts: Dict[str, int] = {}
        first_order: List[str] = []
        for j in range(lo, hi + 1):
            c = codes[j]
            if c not in counts:
                counts[c] = 0
                first_order.append(c)
            counts[c] += 1
        best_code = first_order[0]
        best_count = counts[best_code]
        for c in first_order[1:]:
            if counts[c] > best_count:
                best_count = counts[c]
                best_code = c
        out.append(best_code)
    return out


def build_runs(codes: Sequence[str]) -> List[List[Any]]:
    """把连续相同代码切成 [code, f0, f1]。"""
    runs: List[List[Any]] = []
    for i, c in enumerate(codes):
        if runs and runs[-1][0] == c:
            runs[-1][2] = i
        else:
            runs.append([c, i, i])
    return runs


def run_duration_ms(run: Sequence[Any], hop_samples: int, sample_rate: int) -> float:
    _, f0, f1 = run
    return (f1 - f0 + 1) * hop_samples / sample_rate * 1000.0


def enforce_min_stable(runs: List[List[Any]], hop_samples: int, sample_rate: int,
                       min_stable_ms: float) -> List[List[Any]]:
    """合并被短碎片隔开的同标签 run；返回新的 run 列表。

    只做「短 run 左右邻居同码 -> 三合一」的消抖，其余短 run 保留。
    """
    runs = [list(r) for r in runs]
    changed = True
    while changed:
        changed = False
        for i in range(1, len(runs) - 1):
            if run_duration_ms(runs[i], hop_samples, sample_rate) < min_stable_ms:
                if runs[i - 1][0] == runs[i + 1][0]:
                    merged = [runs[i - 1][0], runs[i - 1][1], runs[i + 1][2]]
                    runs[i - 1] = merged
                    del runs[i + 1]
                    del runs[i]
                    changed = True
                    break
    return runs


def _median_bass(frames: Sequence[Any], f0: int, f1: int) -> tuple:
    votes = [f.bass for f in frames[f0:f1 + 1] if getattr(f, "bass", None) is not None]
    if not votes:
        return None, 0.0, 0
    bass = int(round(statistics.median(votes)))
    consistent = sum(1 for b in votes if b == bass) / len(votes)
    return bass, consistent, len(votes)


def classify_run(frames: Sequence[Any], run: Sequence[Any], params: SegmentParams,
                 start_sample: int, end_sample: int, sample_rate: int) -> Dict[str, Any]:
    code, f0, f1 = run
    part = frames[f0:f1 + 1]
    n_frames = len(part)

    # 跨重叠窗累计各音名证据
    accum = [0.0] * 12
    pc_frames = [0] * 12
    for f in part:
        for p in range(12):
            accum[p] += f.pc[p]
        for m in f.active:
            pc_frames[m % 12] += 1

    ranked = score_chords(accum)
    candidates = [
        {"key": k, "display": label_display(k), "short": _short(k), "score": round(s, 4)}
        for k, s in ranked[:6]
    ]
    s1_key, s1 = ranked[0]
    s2_key, s2 = ranked[1] if len(ranked) > 1 else (NO_CHORD, 0.0)
    gap = s1 - s2

    top_pcs = [
        {"pc": name, "share": round(share, 4)}
        for name, share in pitch_class_ranking(accum, top_k=6)
    ]

    bass_midi, bass_consistency, bass_votes = _median_bass(frames, f0, f1)
    db_values = sorted(f.db for f in part)
    median_db = db_values[len(db_values) // 2]
    duration_s = (end_sample - start_sample) / sample_rate
    duration_ms = duration_s * 1000.0

    persist_need = max(1, int(round(params.persist_ratio * n_frames)))
    persistent_pcs = [p for p in range(12) if pc_frames[p] >= persist_need]

    hints: List[str] = []
    category = CATEGORY_CHORD
    primary_key = s1_key
    alternative_key: Optional[str] = None

    if code == SIL or median_db < params.silence_db:
        category = CATEGORY_SILENCE
        primary_key = SIL
        hints.append(f"中位电平 {median_db:.1f} dBFS，低于静音门限 {params.silence_db:.0f} dBFS")
    elif len(persistent_pcs) == 0:
        category = CATEGORY_INSUFFICIENT
        primary_key = s1_key
        hints.append("有声但全程没有持续确认的键音/音名集合，证据不足，保留候选供核听")
    elif len(persistent_pcs) == 1:
        category = CATEGORY_SINGLE
        primary_key = NO_CHORD
        p = persistent_pcs[0]
        hints.append(f"持续音名仅 {_pc_name(p)}（{pc_frames[p]}/{n_frames} 帧），按单音处理")
        if bass_midi is not None:
            hints.append(f"听到的最低有效音为 {midi_to_name(bass_midi)}（低音一致率 {bass_consistency:.0%}）")
    else:
        hints.append(f"累计证据最佳候选 {label_display(s1_key)}，余弦分 {s1:.3f}")
        hints.append(f"次选 {label_display(s2_key)}，分差 {gap:.3f}（门限 {params.margin:.2f}）")
        if s1 < params.evidence_min:
            category = CATEGORY_INSUFFICIENT
            hints.append(f"最佳分 {s1:.3f} 低于证据门限 {params.evidence_min:.2f}")
        elif gap < params.margin:
            category = CATEGORY_AMBIGUOUS
            alternative_key = s2_key
            hints.append("前两名分差小于可调分差门限，列为近似候选，需人工核听")
        else:
            category = CATEGORY_CHORD

    stable = duration_ms >= params.min_stable_ms

    # 静音区间不报告低音（边缘帧可能因窗长拖入相邻起奏），避免误导
    bass_out = None if category == CATEGORY_SILENCE else bass_midi
    if bass_out is not None:
        hints.append(
            f"最低有效音 {midi_to_name(bass_out)}（MIDI {bass_out}，"
            f"帧一致率 {bass_consistency:.0%}，{bass_votes} 帧）"
        )

    if not stable and category != CATEGORY_SILENCE:
        hints.append(f"时长 {duration_ms:.0f} ms 短于最短稳定时间 {params.min_stable_ms:.0f} ms，保留但不视为稳定段")

    confidence = _confidence(category, s1, gap, bass_consistency, stable)

    return {
        "code": code,
        "category": category,
        "category_zh": CATEGORY_LABELS_ZH[category],
        "stable": bool(stable),
        "frame_first": f0,
        "frame_last": f1,
        "n_frames": n_frames,
        "start_sample": int(start_sample),
        "end_sample": int(end_sample),
        "start_s": round(start_sample / sample_rate, 4),
        "end_s": round(end_sample / sample_rate, 4),
        "duration_s": round(duration_s, 4),
        "primary_key": primary_key,
        "primary_display": _primary_display(category, primary_key, bass_midi),
        "alternative_key": alternative_key,
        "alternative_display": label_display(alternative_key) if alternative_key else None,
        "candidates": candidates,
        "top_pitch_classes": top_pcs,
        "bass_midi": bass_out,
        "bass_note": midi_to_name(bass_out) if bass_out is not None else None,
        "bass_consistency": round(bass_consistency, 3) if bass_out is not None else 0.0,
        "bass_vote_frames": bass_votes if bass_out is not None else 0,
        "persistent_pcs": [_pc_name(p) for p in persistent_pcs],
        "top_score": round(float(s1), 4),
        "score_gap": round(float(gap), 4),
        "median_db": round(median_db, 1),
        "confidence": confidence,
        "hints": hints,
    }


# 模块级常量仅用于类型/默认值参考；采样率一律由参数显式传入。


def _short(key: str) -> str:
    from .notes import label_short

    return label_short(key)


def _pc_name(pc: int) -> str:
    from .notes import pitch_class_name

    return pitch_class_name(pc)


def _primary_display(category: str, key: str, bass_midi: Optional[int]) -> str:
    if category == CATEGORY_SILENCE:
        return "静音"
    if category == CATEGORY_SINGLE:
        return f"无和弦 · 单音 {midi_to_name(bass_midi)}" if bass_midi is not None else "无和弦 · 单音"
    return label_display(key)


def _confidence(category: str, s1: float, gap: float, bass_cons: float, stable: bool) -> str:
    if category == CATEGORY_SILENCE:
        return "high"
    if category == CATEGORY_CHORD and stable and s1 >= 0.82 and gap >= 0.12 and bass_cons >= 0.75:
        return "high"
    if category in (CATEGORY_AMBIGUOUS, CATEGORY_INSUFFICIENT) or not stable:
        return "low"
    return "medium"


def segment_frames(frames: Sequence[Any], sample_rate: int, n_samples: int,
                   params: Optional[SegmentParams] = None,
                   hop_samples: Optional[int] = None) -> List[Dict[str, Any]]:
    """完整分段入口，返回按时间排序、带编号的区间字典列表。"""
    params = params or SegmentParams()
    if hop_samples is None:
        # Frame.center_sample 间距即 hop
        hop_samples = frames[1].center_sample - frames[0].center_sample if len(frames) > 1 else 1

    smooth = smooth_score_vectors([f.scores for f in frames], params.score_radius)
    codes = frame_codes(frames, smooth, params.silence_db)
    voted = majority_vote(codes, params.vote_radius)
    runs = build_runs(voted)
    runs = enforce_min_stable(runs, hop_samples, sample_rate, params.min_stable_ms)

    intervals: List[Dict[str, Any]] = []
    for run in runs:
        f0, f1 = run[1], run[2]
        # 边界取相邻帧中心中点（首/尾夹到波形范围）
        if f0 == 0:
            start = 0
        else:
            start = max(0, frames[f0].center_sample - hop_samples // 2)
        if f1 == len(frames) - 1:
            end = n_samples
        else:
            end = min(n_samples, frames[f1].center_sample + hop_samples // 2)

        iv = classify_run(frames, run, params, start, end, sample_rate)
        intervals.append(iv)

    for i, iv in enumerate(intervals, start=1):
        iv["id"] = f"I{i:02d}"
    return intervals


def frame_trace(frames: Sequence[Any], sample_rate: int, n_samples: int,
                hop_samples: int) -> Dict[str, Any]:
    """导出给 HTML/JS 交互分段用的精简逐帧轨迹。"""
    return {
        "sample_rate": sample_rate,
        "n_samples": n_samples,
        "hop_samples": hop_samples,
        "frames": [
            {
                "i": f.index,
                "t": round(f.center_s, 4),
                "c": f.center_sample,
                "db": round(f.db, 2),
                "rms": round(f.rms, 5),
                "flux": round(f.flux, 3),
                "sil": bool(f.db < -48.0),
                "active": list(f.active),
                "bass": f.bass,
                "pc": [round(x, 4) for x in f.pc],
                "sc": [round(x, 4) for x in f.scores],
            }
            for f in frames
        ],
    }
