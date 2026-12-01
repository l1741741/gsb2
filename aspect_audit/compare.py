"""Compare master vs deliverable window analyses and classify findings.

Comparison happens in final display-normalized coordinates (fractions of each
file's own displayed frame), so rotation/SAR differences between files do not
create false framing differences.
"""
from __future__ import annotations

from dataclasses import dataclass

from .detect import WindowAnalysis, Segment


@dataclass
class CompareSettings:
    aspect_tol: float = 0.04      # relative aspect delta considered equal
    iou_tol: float = 0.90          # rectangle IoU considered equal framing
    edge_tol: float = 0.03          # max normalized edge delta
    min_overlap_sec: float = 0.3   # minimum temporal overlap for pairing


def interval_overlap(a0: float, a1: float, b0: float, b1: float) -> float:
    return max(0.0, min(a1, b1) - max(a0, b0))


def rect_iou(a: tuple[float, float, float, float],
             b: tuple[float, float, float, float]) -> float:
    ax0, ay0, ax1, ay1 = a
    bx0, by0, bx1, by1 = b
    ix0, iy0 = max(ax0, bx0), max(ay0, by0)
    ix1, iy1 = min(ax1, bx1), min(ay1, by1)
    iw, ih = max(0.0, ix1 - ix0), max(0.0, iy1 - iy0)
    inter = iw * ih
    area_a = max(0.0, ax1 - ax0) * max(0.0, ay1 - ay0)
    area_b = max(0.0, bx1 - bx0) * max(0.0, by1 - by0)
    union = area_a + area_b - inter
    return inter / union if union > 1e-9 else 0.0


def edge_max_delta(a: tuple[float, float, float, float],
                   b: tuple[float, float, float, float]) -> float:
    return max(abs(x - y) for x, y in zip(a, b))


def _seg_brief(seg: Segment) -> dict:
    return seg.to_dict()


def evaluate_pair(wid: str, wlabel: str, ms: Segment, ds: Segment,
                  overlap: float, settings: CompareSettings) -> dict:
    am, ad = ms.aspect, ds.aspect
    aspect_delta = abs(am - ad) / max(am, ad, 1e-9)
    iou = rect_iou(ms.bounds, ds.bounds)
    edge_delta = edge_max_delta(ms.bounds, ds.bounds)
    t0 = max(ms.start, ds.start)
    t1 = min(ms.end, ds.end)
    capture_t = (t0 + t1) / 2 if t1 > t0 else (ms.start + ms.end) / 2

    reasons: list[str] = []
    weak = []
    if ms.confidence != "strong":
        weak.append(f"母版段 {ms.seg_id} 证据不足(samples={ms.samples},"
                    f"dur={ms.duration:.2f}s,jitter={ms.jitter:.3f})")
    if ds.confidence != "strong":
        weak.append(f"交付版段 {ds.seg_id} 证据不足(samples={ds.samples},"
                    f"dur={ds.duration:.2f}s,jitter={ds.jitter:.3f})")

    same_aspect = aspect_delta <= settings.aspect_tol
    same_box = iou >= settings.iou_tol and edge_delta <= max(settings.edge_tol, 0.05)

    if weak:
        verdict, subtype = "needs_review", "weak_evidence"
        reasons.extend(weak)
    elif same_aspect and same_box:
        verdict, subtype = "match", "match"
    elif not same_aspect:
        verdict, subtype = "difference", "aspect_change"
        reasons.append(
            f"画幅比持续不一致: 母版 {am:.3f} vs 交付版 {ad:.3f} "
            f"(相对差 {aspect_delta*100:.1f}% > 容差 {settings.aspect_tol*100:.0f}%)")
    else:
        verdict, subtype = "difference", "framing_shift"
        reasons.append(
            f"画幅比相近但有效边界位置/尺寸不一致: IoU={iou:.3f}, "
            f"最大边偏差={edge_delta:.3f}")

    return {
        "window_id": wid,
        "window_label": wlabel,
        "master_segment": _seg_brief(ms),
        "deliverable_segment": _seg_brief(ds),
        "overlap_sec": round(overlap, 3),
        "capture_time_sec": round(capture_t, 3),
        "metrics": {
            "aspect_master": round(am, 4),
            "aspect_deliverable": round(ad, 4),
            "aspect_rel_delta": round(aspect_delta, 4),
            "rect_iou": round(iou, 4),
            "edge_max_delta": round(edge_delta, 4),
        },
        "verdict": verdict,
        "subtype": subtype,
        "reasons": reasons,
        "evidence": {
            "master": {
                "path": None,  # filled by caller
                "time_sec": round(capture_t, 3),
                "bounds": [round(v, 4) for v in ms.bounds],
                "aspect": round(am, 4),
                "segment_id": ms.seg_id,
            },
            "deliverable": {
                "path": None,
                "time_sec": round(capture_t, 3),
                "bounds": [round(v, 4) for v in ds.bounds],
                "aspect": round(ad, 4),
                "segment_id": ds.seg_id,
            },
        },
    }


def detect_internal_switch(analysis: WindowAnalysis,
                            settings: CompareSettings) -> list[dict]:
    """Persistent aspect changes inside one source's window."""
    out: list[dict] = []
    segs = [s for s in analysis.segments if s.persistent]
    if len(segs) < 2:
        return out
    changes = []
    for a, b in zip(segs, segs[1:]):
        delta = abs(a.aspect - b.aspect) / max(a.aspect, b.aspect, 1e-9)
        if delta > settings.aspect_tol:
            changes.append({
                "from_segment": a.to_dict(),
                "to_segment": b.to_dict(),
                "boundary_sec": round((a.end + b.start) / 2, 3),
                "aspect_rel_delta": round(delta, 4),
            })
    if changes:
        out.append({
            "type": "internal_switch",
            "severity": "confirmed",
            "side": analysis.side,
            "window_id": analysis.window_id,
            "window_label": analysis.window_label,
            "title": (f"[{analysis.side}] 窗口 {analysis.window_id} 内检测到持续画幅切换"
                      f"（{len(changes)} 处）"),
            "changes": changes,
            "reasons": [f"切换边界约在 {c['boundary_sec']:.2f}s，"
                        f"画幅比变化 {c['aspect_rel_delta']*100:.1f}%" for c in changes],
        })
    return out


def compare_window(window: dict, m: WindowAnalysis, d: WindowAnalysis,
                   settings: CompareSettings) -> dict:
    wid = m.window_id
    wlabel = m.window_label
    findings: list[dict] = []
    pairs: list[dict] = []

    findings.extend(detect_internal_switch(m, settings))
    findings.extend(detect_internal_switch(d, settings))

    # Pair every master segment with the temporally best-overlapping deliver
    # segment (a deliver segment may pair with several master segments, which
    # correctly handles a switch present only on the master side).
    paired_d_ids: set[str] = set()
    for ms in m.segments:
        best_d: Segment | None = None
        best_ov = 0.0
        for ds in d.segments:
            ov = interval_overlap(ms.start, ms.end, ds.start, ds.end)
            if ov > best_ov:
                best_ov = ov
                best_d = ds
        if best_d is None or best_ov < settings.min_overlap_sec:
            findings.append({
                "type": "needs_review",
                "severity": "needs_confirmation",
                "window_id": wid, "window_label": wlabel,
                "title": f"窗口 {wid}：母版段 {ms.seg_id} 找不到时间重叠的交付版画面段",
                "reasons": [f"母版段 {ms.start:.2f}-{ms.end:.2f}s 有有效画面，"
                            f"交付版同时间窗内无稳定边界段；需人工确认是黑场、裁切还是漏采样"],
                "evidence": {"master": {"path": m.source_path,
                                        "time_sec": round((ms.start + ms.end) / 2, 3),
                                        "bounds": list(ms.bounds), "aspect": ms.aspect,
                                        "segment_id": ms.seg_id},
                             "deliverable": None},
            })
            continue
        paired_d_ids.add(best_d.seg_id)
        pair = evaluate_pair(wid, wlabel, ms, best_d, best_ov, settings)
        pair["evidence"]["master"]["path"] = m.source_path
        pair["evidence"]["deliverable"]["path"] = d.source_path
        pairs.append(pair)
        if pair["verdict"] == "difference":
            findings.append({
                "type": "cross_file_difference",
                "severity": "confirmed",
                "window_id": wid, "window_label": wlabel,
                "subtype": pair["subtype"],
                "title": f"窗口 {wid}：母版与交付版存在持续画幅差异（{pair['subtype']}）",
                "reasons": pair["reasons"],
                "pair": pair,
                "evidence": pair["evidence"],
                "screenshot": None,
            })
        elif pair["verdict"] == "needs_review":
            findings.append({
                "type": "needs_review",
                "severity": "needs_confirmation",
                "window_id": wid, "window_label": wlabel,
                "title": f"窗口 {wid}：段 {ms.seg_id}/{best_d.seg_id} 证据不足，待确认",
                "reasons": pair["reasons"],
                "pair": pair,
                "evidence": pair["evidence"],
                "screenshot": None,
            })

    # Deliver segments with no overlapping master picture segment.
    for ds in d.segments:
        if ds.seg_id in paired_d_ids:
            continue
        if any(interval_overlap(ds.start, ds.end, ms.start, ms.end) > 0
               for ms in m.segments):
            continue  # paired as best match of some master? (id reuse edge)
        findings.append({
            "type": "needs_review",
            "severity": "needs_confirmation",
            "window_id": wid, "window_label": wlabel,
            "title": f"窗口 {wid}：交付版段 {ds.seg_id} 找不到时间重叠的母版画面段",
            "reasons": [f"交付版段 {ds.start:.2f}-{ds.end:.2f}s 有有效画面，"
                        f"母版同时间窗内无稳定边界段"],
            "evidence": {"master": None,
                         "deliverable": {"path": d.source_path,
                                         "time_sec": round((ds.start + ds.end) / 2, 3),
                                         "bounds": list(ds.bounds), "aspect": ds.aspect,
                                         "segment_id": ds.seg_id}},
            "screenshot": None,
        })

    # Whole-window black / uncertain states.
    if m.status == "no_picture" and d.status == "no_picture":
        findings.append({
            "type": "black_window",
            "severity": "info",
            "window_id": wid, "window_label": wlabel,
            "title": f"窗口 {wid}：母版与交付版均为全黑/无有效画面",
            "reasons": ["两版在该时间窗内均未检测到持续有效画面；"
                        "全黑窗不计为画幅错误，若该窗本应有内容请人工确认"],
            "black_durations": {
                "master": sum(g.duration for g in m.gaps if g.kind == "black"),
                "deliverable": sum(g.duration for g in d.gaps if g.kind == "black")},
            "screenshot": None,
        })
    elif m.status == "no_picture" or d.status == "no_picture":
        side = "母版" if m.status == "no_picture" else "交付版"
        findings.append({
            "type": "needs_review",
            "severity": "needs_confirmation",
            "window_id": wid, "window_label": wlabel,
            "title": f"窗口 {wid}：{side}侧窗口无有效画面，另一侧有画面",
            "reasons": [f"母版状态={m.status}，交付版状态={d.status}；"
                        "可能是黑场、时间窗错位或转码异常，需人工确认"],
            "screenshot": None,
        })
    elif m.status == "uncertain" or d.status == "uncertain":
        if not any(f["type"] == "needs_review" for f in findings):
            findings.append({
                "type": "needs_review",
                "severity": "needs_confirmation",
                "window_id": wid, "window_label": wlabel,
                "title": f"窗口 {wid}：采样证据不足，结论待确认",
                "reasons": [f"母版状态={m.status}（{m.sample_count} 帧），"
                            f"交付版状态={d.status}（{d.sample_count} 帧）"],
                "screenshot": None,
            })

    if any(f["type"] == "cross_file_difference" for f in findings):
        verdict = "difference"
    elif any(f["severity"] == "needs_confirmation" for f in findings):
        verdict = "needs_review"
    elif any(f["type"] == "black_window" for f in findings):
        verdict = "black"
    else:
        verdict = "match"

    return {"verdict": verdict, "findings": findings, "pairs": pairs}
