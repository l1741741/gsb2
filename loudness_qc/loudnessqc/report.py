"""把验收报告渲染为人工可读的 Markdown（首轮与二次测量并列）。"""

from __future__ import annotations

import math


def _fmt(v, suffix=""):
    if v is None:
        return "—"
    if isinstance(v, float) and not math.isfinite(v):
        return "—"
    return f"{v}{suffix}"


def _status_cn(status: str) -> str:
    return {
        "normal": "正常可测",
        "silent": "无声素材",
        "unmeasurable": "无法测量",
    }.get(status, status)


def _meas_summary(m: dict) -> list[str]:
    if m.get("status") not in ("normal", "silent"):
        return [f"状态：{_status_cn(m.get('status', 'unmeasurable'))}",
                f"原因：{m.get('reason', '—')}"]
    lines = [
        f"状态：{_status_cn(m['status'])}",
        f"时长：{_fmt(m.get('duration_s'), ' s')}  声道：{m.get('n_channels')}",
        f"积分响度 I：{_fmt(m.get('integrated_lufs'), ' LUFS')}",
        f"响度范围 LRA：{_fmt(m.get('lra_lu'), ' LU')}",
        f"最大瞬态响度：{_fmt(m.get('max_momentary_lufs'), ' LUFS')}",
        f"真峰值 TP：{_fmt(m.get('true_peak_dbfs'), ' dBFS')}",
        f"样本峰值：{_fmt(m.get('sample_peak_dbfs'), ' dBFS')}",
    ]
    for c in m.get("per_channel", []):
        lines.append(
            f"  · 声道{c['channel']}：TP {_fmt(c['true_peak_dbfs'], ' dBFS')}，"
            f"样本峰 {_fmt(c['sample_peak_dbfs'], ' dBFS')}，"
            f"RMS {_fmt(c['rms_dbfs'], ' dBFS')}"
        )
    return lines


def render_markdown(report: dict) -> str:
    out = []
    out.append("# 展厅循环播放响度验收报告\n")
    out.append(f"- 共同真峰值上限：**{report['max_true_peak_dbfs']} dBFS**")
    out.append(f"- 切点跳变预警线：±{report['cut_delta_warn_lu']} LU")
    verdict = "✅ 通过" if report["overall_pass"] else "❌ 未通过（见下方差距说明）"
    out.append(f"- 总体结论：**{verdict}**\n")

    out.append("## 一、片段首轮测量与调整后复测（并列）\n")
    for clip in report["clips"]:
        first = clip["first_measurement"]
        second = clip.get("second_measurement", {})
        plan = clip["gain_plan"]
        out.append(f"### {clip['id']} — `{clip['file']}`")
        out.append(f"目标积分响度：{clip['target_lufs']} LUFS；"
                   f"循环时间线起点：{clip['play_timeline_start_s']} s\n")
        out.append("| 首轮测量（原片） | 二次实测（调整输出） |")
        out.append("|---|---|")
        left = _meas_summary(first)
        right = _meas_summary(second)
        for i in range(max(len(left), len(right))):
            l = left[i] if i < len(left) else ""
            r = right[i] if i < len(right) else ""
            out.append(f"| {l} | {r} |")
        out.append("")

        out.append(f"**增益决策**：{plan['gain_db']:+.2f} dB"
                   f"（{plan['decision']}）— {plan['note']}")
        if second.get("adjusted_path"):
            out.append(f"试听文件：`{second['adjusted_path']}`")
        if second.get("duration_preserved") is not None:
            out.append(
                f"时长保持：{'是' if second['duration_preserved'] else '否'}；"
                f"声道保持：{'是' if second['channels_preserved'] else '否'}"
            )
        v = second.get("verdict")
        if v:
            if v["pass"]:
                out.append("复测判定：✅ 达标")
            else:
                out.append("复测判定：❌ 未达标")
                for issue in v["issues"]:
                    out.append(f"  - 差距：{issue}")
        # ffmpeg 交叉验证
        ref = first.get("ffmpeg_reference")
        if ref and ref.get("available"):
            out.append(
                f"交叉验证（ffmpeg ebur128）：I {_fmt(ref.get('integrated_lufs'), ' LUFS')}，"
                f"LRA {_fmt(ref.get('lra_lu'), ' LU')}，"
                f"TP {_fmt(ref.get('true_peak_dbfs'), ' dBFS')}"
            )
        # 片内突变事件
        events = first.get("events") or []
        if events:
            out.append("\n**片内短时突变（时间定位到原视频）：**")
            for e in events:
                out.append(
                    f"  - {e['type']} @ {e['time']} s："
                    f"{e['loudness_lufs']} LUFS，相对基线 "
                    f"{e['delta_lu']:+.2f} LU（基线 {e['baseline_lufs']} LUFS）"
                )
        out.append("")

    out.append("## 二、切点短时变化（按播放顺序）\n")
    if not report["cuts"]:
        out.append("仅有一个片段，无切点。")
    for cut in report["cuts"]:
        out.append(f"### 切点 {cut['cut_index']} @ 循环时间线 "
                   f"{cut['timeline_s']} s")
        out.append(f"- `{cut['from_clip']}` → `{cut['to_clip']}`")
        if cut.get("loudness_delta_lu") is None:
            out.append(f"- {cut.get('note', '不计算')}")
        else:
            out.append(
                f"- 前片尾窗（{cut['from_window_end_s']} s）："
                f"{cut['tail_loudness_lufs']} LUFS → "
                f"后片头窗（{cut['to_window_end_s']} s）："
                f"{cut['head_loudness_lufs']} LUFS"
            )
            out.append(f"- 切点跳变：**{cut['loudness_delta_lu']:+.2f} LU**")
            for ch in cut.get("per_channel_true_peak", []):
                out.append(
                    f"  · 声道{ch['channel']} 真峰值："
                    f"{_fmt(ch['from_true_peak_dbfs'], ' dBFS')} → "
                    f"{_fmt(ch['to_true_peak_dbfs'], ' dBFS')}"
                )
        if cut.get("warning"):
            out.append(f"- ⚠️ {cut['warning']}")
        out.append("")

    return "\n".join(out)
