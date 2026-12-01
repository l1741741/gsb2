"""Report serialization: machine-readable JSON and a Chinese Markdown report."""
from __future__ import annotations

import json
from pathlib import Path

VERDICT_LABEL = {
    "match": "✅ 一致",
    "difference": "❌ 存在持续差异",
    "needs_review": "⚠️ 待确认",
    "black": "⬛ 全黑窗",
}

FINDING_TITLE_ICON = {
    "cross_file_difference": "❌",
    "internal_switch": "🔀",
    "black_window": "⬛",
    "needs_review": "⚠️",
    "match": "✅",
}


def write_json(report: dict, path: str | Path) -> Path:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


def _fmt_bounds(bounds: list[float] | tuple[float, ...] | None) -> str:
    if not bounds:
        return "—"
    l, t, r, b = bounds
    return f"L{l:.3f} T{t:.3f} R{r:.3f} B{b:.3f}"


def _side_cell(analysis: dict | None) -> str:
    if not analysis:
        return "—"
    dom = next((s for s in analysis.get("segments", [])
                 if s.get("id") == analysis.get("dominant_segment")), None)
    if dom is None and analysis.get("segments"):
        dom = max(analysis["segments"], key=lambda s: s.get("duration_sec", 0))
    if analysis.get("status") == "no_picture":
        return ("无有效画面（全黑/无稳定边界）<br>"
                f"黑场约 {analysis.get('black_duration_sec', 0):.2f}s")
    if dom is None:
        return f"状态 {analysis.get('status')}（采样 {analysis.get('sample_count')} 帧）"
    return (f"边界 {_fmt_bounds(dom.get('bounds'))}<br>"
            f"画幅比 **{dom.get('aspect'):.3f}**，"
            f"持续 {dom.get('duration_sec'):.2f}s，"
            f"证据 {dom.get('confidence')}（{dom.get('samples')} 帧）")


def render_markdown(report: dict) -> str:
    lines: list[str] = []
    meta = report.get("meta", {})
    master = report.get("master", {})
    deliv = report.get("deliverable", {})
    params = report.get("params", {})

    lines.append("# 视频画幅巡检报告")
    lines.append("")
    lines.append(f"- 生成时间：{meta.get('generated_at', '—')}")
    lines.append(f"- 工具：aspect_audit {meta.get('tool_version', '')}（Python 标准库 + 本机 ffmpeg，离线运行）")
    lines.append(f"- ffmpeg：{meta.get('ffmpeg', '—')}")
    lines.append("")
    lines.append("## 受检文件与显示坐标")
    lines.append("")
    lines.append("| 角色 | 文件 | 编码尺寸 | SAR | 旋转 | 最终显示坐标 | 时长 |")
    lines.append("|---|---|---|---|---|---|---|")
    for role, info in (("母版", master), ("交付版", deliv)):
        tr = info.get("display_transform", {})
        dur = tr.get("duration_sec")
        lines.append(
            f"| {role} | `{info.get('path', '—')}` | "
            f"{tr.get('coded_width', '?')}×{tr.get('coded_height', '?')} "
            f"({tr.get('codec', '?')}) | {tr.get('sample_aspect_ratio', '1:1')} | "
            f"{tr.get('rotation_deg', 0)}° | "
            f"{tr.get('display_width', '?')}×{tr.get('display_height', '?')} | "
            f"{dur:.2f}s |" if isinstance(dur, (int, float)) else
            f"| {role} | `{info.get('path', '—')}` | "
            f"{tr.get('coded_width', '?')}×{tr.get('coded_height', '?')} "
            f"({tr.get('codec', '?')}) | {tr.get('sample_aspect_ratio', '1:1')} | "
            f"{tr.get('rotation_deg', 0)}° | "
            f"{tr.get('display_width', '?')}×{tr.get('display_height', '?')} | — |")
    lines.append("")
    lines.append("> 旋转元数据与非方形像素（SAR）已换算到最终显示坐标；"
                 "边界以相对显示画面的归一化坐标报告，跨文件比较不受编码尺寸/旋转/SAR 差异影响。")
    lines.append("")
    lines.append("## 抽检参数")
    lines.append("")
    lines.append(
        f"- 采样率 {params.get('sample_fps', 4)} fps（每窗最多 {params.get('max_samples', 120)} 帧），"
        f"分析宽度 {params.get('analysis_width', 384)} px")
    lines.append(f"- 黑场亮度阈值 {params.get('black_threshold', 26)}；"
                 f"画幅一致容差 {params.get('aspect_tol', 0.04)*100:.0f}%，"
                 f"边界 IoU 阈值 {params.get('iou_tol', 0.90)}")
    lines.append("")

    # ---- overview -------------------------------------------------------
    lines.append("## 窗口结论概览")
    lines.append("")
    lines.append("| 窗口 | 时间窗(s) | 母版有效画面 | 交付版有效画面 | 结论 |")
    lines.append("|---|---|---|---|---|")
    for w in report.get("windows", []):
        m = w.get("master", {})
        d = w.get("deliverable", {})
        verdict = w.get("comparison", {}).get("verdict", "—")
        vt = VERDICT_LABEL.get(verdict, verdict)
        lines.append(
            f"| `{w.get('id')}` {w.get('label', '')} | "
            f"{w.get('start_sec'):.2f}–{w.get('end_sec'):.2f} | "
            f"{_side_cell(m)} | {_side_cell(d)} | {vt} |")
    lines.append("")

    findings = report.get("findings", [])
    diffs = [f for f in findings if f.get("type") == "cross_file_difference"]
    switches = [f for f in findings if f.get("type") == "internal_switch"]
    reviews = [f for f in findings if f.get("type") == "needs_review"]
    blacks = [f for f in findings if f.get("type") == "black_window"]

    # ---- diffs + screenshots -------------------------------------------
    lines.append("## 母版 / 交付版持续差异与并排证据截图")
    lines.append("")
    if not diffs:
        lines.append("未发现证据充分的持续画幅差异。")
        lines.append("")
    for f in diffs:
        icon = FINDING_TITLE_ICON["cross_file_difference"]
        lines.append(f"### {icon} {f.get('id')} · {f.get('title')}")
        lines.append("")
        for reason in f.get("reasons", []):
            lines.append(f"- {reason}")
        ev = f.get("evidence") or {}
        me, de = ev.get("master") or {}, ev.get("deliverable") or {}
        pair = f.get("pair") or {}
        metrics = pair.get("metrics") or {}
        if metrics:
            lines.append("")
            lines.append("| 指标 | 母版 | 交付版 |")
            lines.append("|---|---|---|")
            lines.append(f"| 画幅比 | {metrics.get('aspect_master')} | {metrics.get('aspect_deliverable')} |")
            lines.append(f"| 边界 IoU | {metrics.get('rect_iou')} | — |")
            lines.append(f"| 画幅比相对差 | {metrics.get('aspect_rel_delta')*100:.1f}% | "
                         f"（容差 {params.get('aspect_tol', 0.04)*100:.0f}%） |")
        lines.append("")
        lines.append("**时间定位（可直接回到原片）：**")
        if me:
            lines.append(f"- 母版：`{me.get('path')}` @ **{me.get('time_sec'):.3f}s**"
                         f"（段 {me.get('segment_id')}，边界 {_fmt_bounds(me.get('bounds'))}）")
        if de:
            lines.append(f"- 交付版：`{de.get('path')}` @ **{de.get('time_sec'):.3f}s**"
                         f"（段 {de.get('segment_id')}，边界 {_fmt_bounds(de.get('bounds'))}）")
        shot = f.get("screenshot")
        if shot:
            lines.append("")
            lines.append(f"![{f.get('id')} 并排边界截图]({shot})")
            lines.append("")
            lines.append("> 左：母版（绿色实线为本工具检出边界，黄色虚线为交付版边界投影）；"
                         "右：交付版（红色实线为检出边界，黄色虚线为母版边界投影）。")
        elif f.get("screenshot_error"):
            lines.append("")
            lines.append(f"> ⚠️ 截图生成失败：{f.get('screenshot_error')}")
        lines.append("")

    # ---- internal switches ---------------------------------------------
    lines.append("## 片内持续画幅变化")
    lines.append("")
    if not switches:
        lines.append("各时间窗内未发现持续的画幅切换。")
        lines.append("")
    for f in switches:
        lines.append(f"### 🔀 {f.get('id')} · {f.get('title')}")
        lines.append("")
        lines.append("| 侧 | 切换边界(s) | 前段画幅 | 后段画幅 | 画幅相对变化 |")
        lines.append("|---|---|---|---|---|")
        for c in f.get("changes", []):
            a, b = c.get("from_segment", {}), c.get("to_segment", {})
            lines.append(
                f"| {f.get('side')} | {c.get('boundary_sec'):.2f} | "
                f"{a.get('aspect')}（{a.get('start_sec'):.2f}–{a.get('end_sec'):.2f}s） | "
                f"{b.get('aspect')}（{b.get('start_sec'):.2f}–{b.get('end_sec'):.2f}s） | "
                f"{c.get('aspect_rel_delta')*100:.1f}% |")
        lines.append("")

    # ---- review items ---------------------------------------------------
    lines.append("## 待确认（采样证据不足）")
    lines.append("")
    if not reviews:
        lines.append("无。")
        lines.append("")
    for f in reviews:
        lines.append(f"- **{f.get('id')}** {f.get('title')}")
        for reason in f.get("reasons", []):
            lines.append(f"  - {reason}")
    lines.append("")

    # ---- black windows --------------------------------------------------
    lines.append("## 全黑 / 无有效画面窗口")
    lines.append("")
    if not blacks:
        lines.append("无。")
        lines.append("")
    for f in blacks:
        bd = f.get("black_durations") or {}
        lines.append(f"- **{f.get('id')}** {f.get('title')}"
                     f"（母版黑场约 {bd.get('master', 0):.2f}s，"
                     f"交付版约 {bd.get('deliverable', 0):.2f}s）")
        for reason in f.get("reasons", []):
            lines.append(f"  - {reason}")
    lines.append("")

    # ---- appendix: per-window segment detail ----------------------------
    lines.append("## 附录：各窗口分段明细")
    lines.append("")
    for w in report.get("windows", []):
        lines.append(f"### 窗口 `{w.get('id')}` {w.get('label', '')} "
                     f"（{w.get('start_sec'):.2f}–{w.get('end_sec'):.2f}s）")
        lines.append("")
        for side_key, side_name in (("master", "母版"), ("deliverable", "交付版")):
            a = w.get(side_key) or {}
            lines.append(f"**{side_name}** — 状态 `{a.get('status')}`，"
                         f"采样 {a.get('sample_count')} 帧 @ {a.get('sample_rate_fps')} fps，"
                         f"网格 { (a.get('analysis_grid') or {}).get('width') }×"
                         f"{ (a.get('analysis_grid') or {}).get('height') }；"
                         f"有效画面 {a.get('picture_duration_sec', 0):.2f}s，"
                         f"黑场 {a.get('black_duration_sec', 0):.2f}s，"
                         f"淡入淡出/过渡 {a.get('transition_duration_sec', 0):.2f}s")
            lines.append("")
            if a.get("segments"):
                lines.append("| 段 | 时间(s) | 时长(s) | 归一化边界 L/T/R/B | 画幅比 | 置信度 | 样本 | 抖动 |")
                lines.append("|---|---|---|---|---|---|---|---|")
                for s in a["segments"]:
                    lines.append(
                        f"| {s.get('id')} | {s.get('start_sec'):.2f}–{s.get('end_sec'):.2f} | "
                        f"{s.get('duration_sec'):.2f} | {_fmt_bounds(s.get('bounds'))} | "
                        f"{s.get('aspect'):.3f} | {s.get('confidence')}"
                        f"{'/持续' if s.get('persistent') else '/短暂'} | "
                        f"{s.get('samples')} | {s.get('edge_jitter')} |")
            if a.get("gaps"):
                lines.append("")
                lines.append("非画面区间：" + "；".join(
                    f"{g.get('kind')} {g.get('start_sec'):.2f}–{g.get('end_sec'):.2f}s "
                    f"({g.get('duration_sec'):.2f}s, {g.get('samples')}帧)"
                    for g in a["gaps"]))
            lines.append("")

    lines.append("## 方法说明")
    lines.append("")
    lines.append("1. 用 ffprobe 读取编码尺寸、SAR 与 Display Matrix 旋转；"
                 "抽帧时以 `-noautorotate` + 显式 `scale(SAR)` + `transpose` + 等比缩放 "
                 "输出显示坐标灰度帧，坐标变换与报告归一化边界使用同一套映射。")
    lines.append("2. 每帧按亮度阈值生成活动像素掩码，统计行/列填充率；"
                 "窗口内对各帧填充率取时间中位数得到稳健支撑剖面，"
                 "按自适应阈值提取主内容矩形——单帧全黑、淡入淡出帧和黑边上的少量文字"
                 "因不构成持续高填充行列而被排除。")
    lines.append("3. 对逐帧边界做 3 点中值滤波并按 2% 边界分箱做时间游程分段；"
                 "持续 ≥0.5s 且 ≥3 帧的状态视为持续段，证据不足的段标记 weak 并进入待确认。")
    lines.append("4. 母版/交付版按时间重叠配对，比较显示坐标下的画幅比相对差、"
                 "矩形 IoU 与边偏差；超容差且双方证据充分才判定为确认差异，"
                 "并在差异中点时间重新精确截帧、叠加双方边界生成并排 PNG。")
    lines.append("")
    return "\n".join(lines)


def write_markdown(report: dict, path: str | Path) -> Path:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(render_markdown(report), encoding="utf-8")
    return path
