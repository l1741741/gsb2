"""报告输出：调整量 CSV、逐框采样 CSV、帧级曲线 SVG、Markdown 评审报告。

全部为纯标准库实现；SVG 可直接用浏览器打开，素材员据此决定哪些片段可交。
"""

from __future__ import annotations

import csv
from pathlib import Path

from .analyze import Analysis
from .config import RangeSpec


# ---------------------------------------------------------------- CSV

def write_adjustments_csv(path: str | Path, analysis: Analysis,
                          clip_counts: list[int]) -> None:
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow([
            "frame", "gain_estimated", "trust_lo", "trust_hi",
            "baseline", "applied_factor", "correction_scale",
            "n_valid_boxes", "kept", "barrier",
            "new_clipped_pixels", "reason",
        ])
        for r, clip in zip(analysis.results, clip_counts):
            w.writerow([
                r.frame,
                "" if r.gain is None else f"{r.gain:.6f}",
                "" if r.lo is None else f"{r.lo:.6f}",
                "" if r.hi is None else f"{r.hi:.6f}",
                "" if r.baseline is None else f"{r.baseline:.6f}",
                f"{r.factor:.6f}",
                f"{1.0 / r.factor if not r.kept and r.factor > 0 else 1.0:.6f}",
                r.n_valid,
                int(r.kept),
                int(r.barrier),
                clip,
                r.reason,
            ])


def write_box_samples_csv(path: str | Path, analysis: Analysis) -> None:
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow([
            "frame", "box", "luma", "mean_r", "mean_g", "mean_b",
            "sat_frac", "valid", "gain_candidate", "reason",
        ])
        for row in analysis.box_rows:
            w.writerow([
                row.frame, row.box,
                f"{row.luma:.4f}", f"{row.mean_r:.4f}",
                f"{row.mean_g:.4f}", f"{row.mean_b:.4f}",
                f"{row.sat_frac:.4f}", int(row.valid),
                "" if row.candidate is None else f"{row.candidate:.6f}",
                row.reason,
            ])


# ---------------------------------------------------------------- SVG

def _esc(s: str) -> str:
    return (s.replace("&", "&amp;").replace("<", "&lt;")
            .replace(">", "&gt;").replace('"', "&quot;"))


def write_curve_svg(path: str | Path, analysis: Analysis,
                    specs: list[RangeSpec], title: str) -> None:
    n = len(analysis.results)
    w_px, h_px = 1280, 720
    ml, mr, mt, mb = 70, 24, 54, 60
    pw = w_px - ml - mr
    ph = h_px - mt - mb

    gains = [r.gain for r in analysis.results if r.gain is not None]
    base_vals = [r.baseline for r in analysis.results if r.baseline is not None]
    lo_vals = [r.lo for r in analysis.results if r.lo is not None]
    hi_vals = [r.hi for r in analysis.results if r.hi is not None]
    all_vals = gains + base_vals + lo_vals + hi_vals or [1.0]
    y_min = min(all_vals)
    y_max = max(all_vals)
    pad = max(0.05, (y_max - y_min) * 0.1)
    y_min, y_max = y_min - pad, y_max + pad

    def X(f: int) -> float:
        return ml + (f / max(n - 1, 1)) * pw

    def Y(v: float) -> float:
        return mt + (y_max - v) / (y_max - y_min) * ph

    parts: list[str] = []
    parts.append(
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{w_px}" height="{h_px}" '
        f'viewBox="0 0 {w_px} {h_px}" font-family="Helvetica,Arial,sans-serif">'
    )
    parts.append(f'<rect width="{w_px}" height="{h_px}" fill="#11151c"/>')
    parts.append(
        f'<text x="{ml}" y="30" fill="#e8e8e8" font-size="18" '
        f'font-weight="bold">{_esc(title)}</text>'
    )

    # 区间底色：shot 红、step 橙、ramp 紫
    colors = {"shot": "#5a2323", "step": "#5a4220", "ramp": "#3b2a5a"}
    for s in specs:
        parts.append(
            f'<rect x="{X(s.start):.1f}" y="{mt}" width="{max(X(s.end) - X(s.start), 1):.1f}" '
            f'height="{ph}" fill="{colors[s.type]}" opacity="0.55"/>'
        )
        parts.append(
            f'<text x="{X(s.start) + 3:.1f}" y="{mt + 14}" fill="#cfcfcf" font-size="11">'
            f'{_esc(s.type)} {s.start}-{s.end}</text>'
        )

    # 网格与刻度
    for i in range(5):
        v = y_min + (y_max - y_min) * i / 4
        y = Y(v)
        parts.append(
            f'<line x1="{ml}" y1="{y:.1f}" x2="{w_px - mr}" y2="{y:.1f}" '
            f'stroke="#2a3140" stroke-width="1"/>'
        )
        parts.append(
            f'<text x="{ml - 8}" y="{y + 4:.1f}" fill="#9aa4b2" font-size="11" '
            f'text-anchor="end">{v:.3f}</text>'
        )
    step = max(1, n // 12)
    for f in range(0, n, step):
        parts.append(
            f'<text x="{X(f):.1f}" y="{h_px - mb + 18}" fill="#9aa4b2" '
            f'font-size="11" text-anchor="middle">{f}</text>'
        )
    parts.append(
        f'<text x="{ml + pw / 2:.1f}" y="{h_px - 14}" fill="#cfcfcf" '
        f'font-size="12" text-anchor="middle">帧号（0 基）</text>'
    )

    # 可信范围（增益口径）
    band = []
    for r in analysis.results:
        if r.lo is not None and r.hi is not None:
            band.append((X(r.frame), Y(r.lo), Y(r.hi)))
    for x, ylo, yhi in band:
        parts.append(
            f'<line x1="{x:.1f}" y1="{yhi:.1f}" x2="{x:.1f}" y2="{ylo:.1f}" '
            f'stroke="#4f8fd6" stroke-width="1" opacity="0.55"/>'
        )

    def poly(points: list[tuple[float, float]], color: str, width: float,
             dash: str = "") -> None:
        if len(points) < 2:
            return
        d = " ".join(f"{x:.1f},{y:.1f}" for x, y in points)
        da = f' stroke-dasharray="{dash}"' if dash else ""
        parts.append(
            f'<polyline points="{d}" fill="none" stroke="{color}" '
            f'stroke-width="{width}"{da}/>'
        )

    poly([(X(r.frame), Y(r.gain)) for r in analysis.results
          if r.gain is not None], "#e8e8e8", 1.6)
    poly([(X(r.frame), Y(r.baseline)) for r in analysis.results
          if r.baseline is not None], "#ffd166", 2.0, "6 4")

    # 无任何增益估计（如 strict_min 全程保留）时，画 1.0 基准参考线
    if not gains:
        parts.append(
            f'<line x1="{ml}" y1="{Y(1.0):.1f}" x2="{w_px - mr}" '
            f'y2="{Y(1.0):.1f}" stroke="#6b7280" stroke-width="1.5" '
            f'stroke-dasharray="4 4"/>'
        )
        parts.append(
            f'<text x="{w_px - mr - 6}" y="{Y(1.0) - 6:.1f}" fill="#9aa4b2" '
            f'font-size="11" text-anchor="end">无有效增益，全程保留（基准 1.0）'
            f"</text>"
        )

    # 保留帧红点、无效帧灰叉
    for r in analysis.results:
        if r.gain is None:
            x, y = X(r.frame), Y(1.0)
            parts.append(
                f'<text x="{x - 4:.1f}" y="{y + 4:.1f}" fill="#888" '
                f'font-size="11">x</text>'
            )
        elif r.kept:
            parts.append(
                f'<circle cx="{X(r.frame):.1f}" cy="{Y(r.gain):.1f}" r="2.6" '
                f'fill="#ef6b6b"/>'
            )

    legend = [
        ("#e8e8e8", "估计增益（各框加权中位数）"),
        ("#ffd166", "慢趋势基线（保留的阶跃/渐变不走平滑）"),
        ("#4f8fd6", "可信调整范围（上下四分位）"),
        ("#ef6b6b", "保留原亮度的帧"),
    ]
    lx = ml + 12
    for color, label in legend:
        parts.append(
            f'<rect x="{lx}" y="{mt + 22}" width="14" height="10" fill="{color}"/>'
        )
        parts.append(
            f'<text x="{lx + 20}" y="{mt + 31}" fill="#cfcfcf" font-size="12">'
            f'{_esc(label)}</text>'
        )
        lx += 24 + len(label) * 13 + 26

    parts.append("</svg>")
    Path(path).write_text("\n".join(parts), encoding="utf-8")


# ---------------------------------------------------------------- Markdown

def write_report(
    path: str | Path,
    *,
    input_path: str,
    output_path: str,
    mask_path: str,
    compare_path: str,
    curve_svg: str,
    width: int,
    height: int,
    fps: str,
    n_frames: int,
    analysis: Analysis,
    clip_counts: list[int],
    params,
) -> None:
    lines: list[str] = []
    lines.append("# 稳亮评审报告")
    lines.append("")
    lines.append("## 素材与产物")
    lines.append("")
    lines.append(f"- 输入：`{input_path}`（{width}x{height} @ {fps}，{n_frames} 帧）")
    lines.append(f"- 修正片：`{output_path}`（帧数/尺寸/帧率与输入一致，yuv444p 编码）")
    lines.append(f"- 亮部裁切蒙版：`{mask_path}`（白=被压到亮部上限的新增像素）")
    lines.append(f"- 同帧对比片：`{compare_path}`（左原片/右修正片，帧号可定位）")
    lines.append(f"- 调整量明细：`adjustments.csv`，逐框数据：`box_samples.csv`")
    lines.append(f"- 曲线：`{curve_svg}`（浏览器打开）")
    lines.append("")
    lines.append("## 参数")
    lines.append("")
    lines.append(
        f"- min_boxes={params.min_boxes}，strict_min={params.strict_min}，"
        f"z_threshold={params.z_threshold}，consensus_tol={params.consensus_tol}，"
        f"slow_window={params.slow_window}，lowpass_window={params.lowpass_window}，"
        f"factor_cap={params.factor_cap}"
    )
    lines.append("")
    lines.append("## 告警")
    lines.append("")
    if analysis.warnings:
        for w in analysis.warnings:
            lines.append(f"- ⚠️ {w}")
    else:
        lines.append("- 无告警。")
    lines.append("")

    # 分段建议（连续帧合并成段，便于素材员按段决定可交性）
    lines.append("## 保留原亮度的片段")
    lines.append("")
    kept_segs = _runs([r.frame for r in analysis.results if r.kept])
    if not kept_segs:
        lines.append("- 无。")
    for a, b in kept_segs:
        reasons = sorted({
            analysis.results[f].reason
            for f in range(a, b + 1)
            if analysis.results[f].reason and analysis.results[f].reason != "ok"
        })
        lines.append(f"- 帧 {a}–{b}：{'; '.join(reasons) or '用户声明保留'}")
    lines.append("")

    lines.append("## 框间分歧 >10% 的帧")
    lines.append("")
    if not analysis.disagreement_frames:
        lines.append("- 无。")
    else:
        for a, b in _runs(analysis.disagreement_frames):
            lines.append(f"- 帧 {a}–{b}：请对照 box_samples.csv 中各框 gain_candidate")
    lines.append("")

    clipped_frames = [i for i, c in enumerate(clip_counts) if c > 0]
    total_clip = sum(clip_counts)
    lines.append("## 亮部裁切统计")
    lines.append("")
    lines.append(
        f"- 共 {len(clipped_frames)} 帧出现新增裁切，累计 {total_clip} 像素次；"
        "蒙版视频已逐帧标明。"
    )
    for a, b in _runs(clipped_frames)[:20]:
        seg_max = max(clip_counts[a:b + 1])
        lines.append(f"- 帧 {a}–{b}：段内单帧最多新增 {seg_max} 个裁切像素")
    if len(_runs(clipped_frames)) > 20:
        lines.append("- （仅列出前 20 段，明细见 adjustments.csv）")
    lines.append("")
    lines.append("## 交片建议")
    lines.append("")
    if not analysis.low_confidence_frames and not analysis.disagreement_frames:
        lines.append("- 全程有效框充足、分歧小，可交。")
    else:
        lines.append("- 存在低可信或分歧片段，请先看曲线与对比片，逐段确认后再交。")
    Path(path).write_text("\n".join(lines) + "\n", encoding="utf-8")


def _runs(frames: list[int]) -> list[tuple[int, int]]:
    if not frames:
        return []
    out: list[tuple[int, int]] = []
    start = prev = frames[0]
    for f in frames[1:]:
        if f == prev + 1:
            prev = f
            continue
        out.append((start, prev))
        start = prev = f
    out.append((start, prev))
    return out
