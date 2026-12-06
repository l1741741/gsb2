"""人类可读的文本报告与机器可读 JSON。"""

from __future__ import annotations

import json
from dataclasses import asdict
from math import isnan

from .pipeline import InspectionResult


def format_text_report(r: InspectionResult) -> str:
    lines = []
    lines.append(f"视频      : {r.path}")
    lines.append(
        f"帧号      : {r.frame_index}  "
        f"(时间 {r.time_sec:.3f}s, 共 {r.meta.nb_frames} 帧, "
        f"{r.meta.fps:g}fps, {r.meta.codec})"
    )
    layout = "压缩并排(已还原)" if r.compressed else "全宽并排"
    lines.append(
        f"布局      : {layout}, 单眼还原尺度 {r.mono_width}x{r.meta.height}"
        + (f", 分析尺度 {r.analysis_width} 宽"
           if r.analysis_width != r.mono_width else "")
    )
    lines.append(f"对应点    : 有效 {len(r.matches)} 个 "
                 "(弱纹理/遮挡/低相关点已留空)")
    high = sum(1 for m in r.matches if m.confidence == "high")
    med = sum(1 for m in r.matches if m.confidence == "medium")
    lines.append(f"置信度    : high={high} medium={med}")

    lines.append("")
    lines.append("点号     来源 深度  左眼(x,y)          右眼(x,y)          "
                 "dx        dy      NCC    反向误差 置信")
    for m in r.matches:
        lines.append(
            f"{m.point_id:<7} {m.source:<4} {(m.depth or '-'):<4} "
            f"({m.lx:7.2f},{m.ly:6.2f}) ({m.rx:7.2f},{m.ry:6.2f}) "
            f"{m.dx:+8.2f} {m.dy:+7.2f} {m.ncc:6.3f} "
            f"{m.reverse_error:8.2f} {m.confidence}"
        )

    lines.append("")
    if r.vertical:
        v = r.vertical
        lines.append(f"竖向判定  : {v.kind}")
        lines.append(f"           {v.detail}")
        if not isnan(v.center_dy):
            lines.append(
                f"           中心竖移 {v.center_dy:+.2f}px, "
                f"中位数 {v.median_dy:+.2f}px, "
                f"斜率(slope_x={v.slope_x:+.5f}, slope_y={v.slope_y:+.5f}), "
                f"位置相关跨度 {v.spatial_range:.2f}px, 样本 {v.n_points} 点"
            )
    if r.eye_order:
        e = r.eye_order
        lines.append(f"眼序判定  : {e.verdict}")
        lines.append(f"           {e.detail}")
        lines.append(
            f"           近物中位视差 {e.near_median:+.2f}px "
            f"({e.n_near} 点), 远物中位视差 {e.far_median:+.2f}px "
            f"({e.n_far} 点), 声明正常近物符号 {e.expected_near_sign}"
            if not isnan(e.near_median)
            else f"           {e.detail}"
        )
    for w in r.warnings:
        lines.append(f"注意      : {w}")
    return "\n".join(lines)


def _sanitize(value):
    """递归把 NaN/Inf 换成 None, 保证输出是严格合法 JSON。"""
    if isinstance(value, float):
        return value if value == value and value not in (
            float("inf"), float("-inf")) else None
    if isinstance(value, dict):
        return {k: _sanitize(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_sanitize(v) for v in value]
    return value


def format_json_report(r: InspectionResult) -> str:
    payload = {
        "path": r.path,
        "frame_index": r.frame_index,
        "time_sec": r.time_sec,
        "layout": {
            "compressed": r.compressed,
            "mono_width": r.mono_width,
            "height": r.meta.height,
            "analysis_width": r.analysis_width,
            "fps": r.meta.fps,
            "nb_frames": r.meta.nb_frames,
            "codec": r.meta.codec,
        },
        "matches": [asdict(m) for m in r.matches],
        "vertical": asdict(r.vertical) if r.vertical else None,
        "eye_order": asdict(r.eye_order) if r.eye_order else None,
        "warnings": r.warnings,
    }
    return json.dumps(_sanitize(payload), ensure_ascii=False, indent=2)
