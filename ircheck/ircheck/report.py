# -*- coding: utf-8 -*-
"""导出层：CSV 表格、短响应 WAV、SVG 图与 Markdown 报告。

SVG 用标准库手写，无第三方绘图依赖。所有图的时间轴同时给出
“相对直达峰”与“原文件绝对秒”两套刻度。
"""

from __future__ import annotations

import csv
import html
import math
import os
from dataclasses import dataclass
from typing import List, Sequence

from . import analysis, dsp, wavio

SVG_NS = "http://www.w3.org/2000/svg"
COLORS = ["#2563eb", "#dc2626", "#16a34a", "#9333ea", "#ea580c", "#0891b2"]


# --------------------------------------------------------------------------- #
# CSV
# --------------------------------------------------------------------------- #
def write_summary_csv(path: str, results: List[analysis.ChannelResult]) -> None:
    """每声道一行的汇总表（含可信性结论）。"""
    with open(path, "w", newline="", encoding="utf-8-sig") as fh:
        w = csv.writer(fh)
        w.writerow([
            "file", "channel", "trustworthy", "worst_qc",
            "segment_start_s", "leading_silence_s",
            "direct_arrival_file_s", "latency_vs_ref_s",
            "ir_peak_dbfs", "ir_snr_db", "pre_direct_noise_db",
            "qc_codes",
        ])
        for r in results:
            codes = ";".join(
                f"{f.level}:{f.code}" for f in r.all_flags if f.code != "pass"
            )
            w.writerow([
                r.source_path, r.channel_index,
                "yes" if r.trustworthy else "no",
                r.qc.worst_level if r.qc else "unknown",
                f"{r.segment_start_s:.6f}",
                f"{r.leading_silence_s:.6f}",
                f"{r.direct_file_s:.6f}",
                f"{r.latency_vs_ref_s:.6f}",
                f"{r.ir_peak_dbfs:.2f}",
                f"{r.ir_snr_db:.2f}",
                f"{r.pre_noise_db:.2f}",
                codes,
            ])


def write_reflections_csv(
    path: str, results: List[analysis.ChannelResult]
) -> None:
    """反射峰明细，时间可回到原文件。"""
    with open(path, "w", newline="", encoding="utf-8-sig") as fh:
        w = csv.writer(fh)
        w.writerow([
            "file", "channel", "peak_role",
            "delay_after_direct_ms", "time_segment_s",
            "time_file_s", "level_relative_db",
        ])
        for r in results:
            for i, p in enumerate(r.peaks):
                role = "direct" if i == 0 else f"reflection_{i}"
                w.writerow([
                    r.source_path, r.channel_index, role,
                    f"{p.delay_after_direct_ms:.3f}",
                    f"{p.time_segment_s:.6f}",
                    f"{p.time_file_s:.6f}",
                    f"{p.level_db:.2f}",
                ])


def write_bands_csv(
    path: str, results: List[analysis.ChannelResult]
) -> None:
    """倍频程频段能量表；带外频带显式标注 not_in_sweep_band。"""
    with open(path, "w", newline="", encoding="utf-8-sig") as fh:
        w = csv.writer(fh)
        w.writerow([
            "file", "channel", "f_low_hz", "f_center_hz", "f_high_hz",
            "level_relative_db", "in_sweep_band",
        ])
        for r in results:
            for b in r.bands:
                w.writerow([
                    r.source_path, r.channel_index,
                    f"{b.f_low:.2f}", f"{b.f_center:.2f}", f"{b.f_high:.2f}",
                    f"{b.level_db:.2f}",
                    "yes" if b.in_sweep_band else "no",
                ])


def write_comparison_csv(
    path: str,
    comparisons: List[analysis.ChannelComparison],
) -> None:
    """双路对比表，不可信行在 conclusion 列写明。"""
    with open(path, "w", newline="", encoding="utf-8-sig") as fh:
        w = csv.writer(fh)
        w.writerow([
            "channel", "series", "metric",
            "value_a", "value_b", "diff",
            "trustworthy", "conclusion",
        ])
        for c in comparisons:
            trust = "yes" if c.both_trustworthy else "no"
            note = " ".join(c.notes)
            w.writerow([
                c.channel_index, "timing", "direct_latency_vs_ref_ms",
                "", "", f"{c.direct_delay_diff_ms:.3f}",
                trust, note or "差值可用于判断话筒/摆位延迟差异",
            ])
            for ta, tb, ldiff in c.reflection_delay_diffs_ms:
                w.writerow([
                    c.channel_index, "reflection",
                    f"paired_delay_a_{ta:.2f}_b_{tb:.2f}_ms",
                    f"{ta:.3f}", f"{tb:.3f}",
                    f"{ta - tb:.3f}", trust,
                    f"反射电平差 {ldiff:.2f} dB；" + (
                        note if not c.both_trustworthy else "配对容差 2 ms"),
                ])
            for fc, la, lb, in_band in c.band_level_diffs_db:
                w.writerow([
                    c.channel_index, "band",
                    f"{fc:.1f}_hz_level_db",
                    f"{la:.2f}", f"{lb:.2f}", f"{la - lb:.2f}",
                    trust if in_band else "no",
                    "带外频带，不可比" if not in_band else (
                        note if not c.both_trustworthy else "频段能量差（dB）"),
                ])


# --------------------------------------------------------------------------- #
# 短响应音频
# --------------------------------------------------------------------------- #
def export_ir_wav(
    path: str, result: ChannelResult, target_peak: float = 0.7
) -> float:
    """导出对齐后的短 IR（float32 WAV），返回应用的线性增益。"""
    if not result.ir_aligned:
        raise ValueError(f"{path}: IR 为空，无法导出")
    peak = max(abs(v) for v in result.ir_aligned) or 1.0e-12
    gain = target_peak / peak
    scaled = [[v * gain for v in result.ir_aligned]]
    wavio.write_wav(path, scaled, result.ir_sample_rate, fmt="float32")
    return gain


# --------------------------------------------------------------------------- #
# SVG
# --------------------------------------------------------------------------- #
@dataclass
class _SvgCanvas:
    width: int
    height: int
    parts: List[str]

    def line(self, x1: float, y1: float, x2: float, y2: float,
             stroke: str = "#94a3b8", width: float = 1.0, dash: str = "") -> None:
        d = f' stroke-dasharray="{dash}"' if dash else ""
        self.parts.append(
            f'<line x1="{x1:.1f}" y1="{y1:.1f}" x2="{x2:.1f}" y2="{y2:.1f}" '
            f'stroke="{stroke}" stroke-width="{width}"{d}/>'
        )

    def text(self, x: float, y: float, content: str, size: int = 11,
             anchor: str = "start", fill: str = "#334155", weight: str = "") -> None:
        w = f' font-weight="{weight}"' if weight else ""
        self.parts.append(
            f'<text x="{x:.1f}" y="{y:.1f}" font-family="Menlo,monospace" '
            f'font-size="{size}" fill="{fill}" text-anchor="{anchor}"{w}>'
            f'{html.escape(content)}</text>'
        )

    def rect(self, x: float, y: float, w: float, h: float,
             fill: str, opacity: float = 1.0) -> None:
        self.parts.append(
            f'<rect x="{x:.1f}" y="{y:.1f}" width="{w:.1f}" height="{h:.1f}" '
            f'fill="{fill}" opacity="{opacity:.2f}"/>'
        )

    def render(self) -> str:
        return (
            f'<?xml version="1.0" encoding="UTF-8"?>\n'
            f'<svg xmlns="{SVG_NS}" width="{self.width}" height="{self.height}" '
            f'viewBox="0 0 {self.width} {self.height}">\n'
            + "\n".join(self.parts) + "\n</svg>\n"
        )


def _nice_ticks(t_max: float, count: int = 8) -> List[float]:
    if t_max <= 0:
        return [0.0]
    raw = t_max / count
    mag = 10.0 ** math.floor(math.log10(raw))
    for step_cand in (1.0, 2.0, 5.0, 10.0):
        step = step_cand * mag
        if step >= raw:
            break
    return [i * step for i in range(int(t_max / step) + 1)]


def plot_ir_overview(
    path: str,
    results: List[analysis.ChannelResult],
    title: str,
    window_s: float = 0.15,
) -> None:
    """多声道 IR 包络叠加图（直达对齐 + 原文件时间双刻度）。"""
    w, h = 980, 420
    ml, mr, mt, mb = 70, 20, 50, 60
    c = _SvgCanvas(w, h, [])
    c.text(ml, 24, title, size=15, weight="bold")
    c.text(ml, 42, "IR 包络（滑动峰值，dB，相对各自直达峰）；"
                   "上轴=相对直达声，下轴=原文件绝对秒", size=10)

    plot_w = w - ml - mr
    plot_h = h - mt - mb
    db_lo, db_hi = -70.0, 0.0

    # 网格与纵轴
    for dbv in range(int(db_lo), int(db_hi) + 1, 10):
        y = mt + (db_hi - dbv) / (db_hi - db_lo) * plot_h
        c.line(ml, y, w - mr, y, dash="2,3")
        c.text(ml - 6, y + 4, f"{dbv} dB", anchor="end", size=10)

    t_max = window_s
    ticks = _nice_ticks(t_max)
    for t in ticks:
        x = ml + t / t_max * plot_w
        c.line(x, mt, x, mt + plot_h)
        c.text(x, mt + plot_h + 16, f"+{t * 1000:.0f} ms", anchor="middle", size=10)

    half_win = max(1, int(0.0005 * results[0].sample_rate))
    for idx, r in enumerate(results):
        color = COLORS[idx % len(COLORS)]
        n = min(len(r.ir_aligned), int(window_s * r.sample_rate))
        if n == 0:
            continue
        env = dsp.moving_max(r.ir_aligned[:n], half_win)
        ref = abs(r.ir_aligned[0]) or 1.0e-12
        points: List[str] = []
        for i, v in enumerate(env):
            dbv = max(db_lo, dsp.db(v / ref))
            x = ml + i / n * plot_w
            y = mt + (db_hi - dbv) / (db_hi - db_lo) * plot_h
            points.append(f"{x:.1f},{y:.1f}")
        c.parts.append(
            f'<polyline points="{" ".join(points)}" fill="none" '
            f'stroke="{color}" stroke-width="1.2"/>'
        )
        # 反射峰标记
        for p in r.peaks[1:]:
            t = p.delay_after_direct_ms / 1000.0
            if t > window_s:
                continue
            x = ml + t / t_max * plot_w
            c.line(x, mt, x, mt + plot_h, stroke=color, dash="1,3")
        # 图例（含文件绝对时间）
        c.text(
            ml + idx * 320, mt - 8,
            f"{os.path.basename(r.source_path)} ch{r.channel_index}"
            f"（直达 {r.direct_file_s:.4f}s）",
            size=10, fill=color,
        )

    # 下轴：原文件绝对秒（以第一路为基准标注）
    base = results[0].direct_file_s
    for t in ticks:
        x = ml + t / t_max * plot_w
        c.text(x, mt + plot_h + 34, f"{base + t:.4f}s",
               anchor="middle", size=9, fill="#64748b")
    c.text(ml, mt + plot_h + 50,
           "下轴为各文件自身绝对时间（各路直达点对齐显示，"
           "绝对秒以文件名见图例）", size=9, fill="#64748b")

    with open(path, "w", encoding="utf-8") as fh:
        fh.write(c.render())


def plot_bands(
    path: str,
    results: List[analysis.ChannelResult],
    title: str,
) -> None:
    """频段能量分组柱状对比图。"""
    bands = results[0].bands
    n = len(bands)
    w, h = 980, 380
    ml, mr, mt, mb = 70, 20, 50, 70
    c = _SvgCanvas(w, h, [])
    c.text(ml, 24, title, size=15, weight="bold")
    c.text(ml, 42, "倍频程带 RMS（dB，相对各自直达峰）；"
                   "灰色底纹=扫频带宽外，不可比", size=10)
    plot_w = w - ml - mr
    plot_h = h - mt - mb

    all_vals = [b.level_db for r in results for b in r.bands]
    hi = 0.0
    lo = min(-70.0, math.floor(min(all_vals) / 10.0) * 10.0) if all_vals else -70.0

    for dbv in range(int(lo), int(hi) + 1, 10):
        y = mt + (hi - dbv) / (hi - lo) * plot_h
        c.line(ml, y, w - mr, y, dash="2,3")
        c.text(ml - 6, y + 4, f"{dbv}", anchor="end", size=10)

    group_w = plot_w / max(1, n)
    bar_w = group_w / (len(results) + 1)
    for i, band in enumerate(bands):
        gx = ml + i * group_w
        if not band.in_sweep_band:
            c.rect(gx, mt, group_w, plot_h, "#e2e8f0", opacity=0.6)
        for j, r in enumerate(results):
            v = r.bands[i].level_db
            y = mt + (hi - v) / (hi - lo) * plot_h
            bh = mt + plot_h - y
            c.rect(gx + bar_w * (j + 0.5), y, bar_w * 0.9, max(0.0, bh),
                   COLORS[j % len(COLORS)], opacity=0.85)
        c.text(gx + group_w / 2, mt + plot_h + 16,
               f"{band.f_center:.0f}Hz", anchor="middle", size=9)
        c.text(gx + group_w / 2, mt + plot_h + 30,
               f"{band.f_low:.0f}–{band.f_high:.0f}",
               anchor="middle", size=8, fill="#64748b")

    for j, r in enumerate(results):
        c.text(ml + j * 320, h - 16,
               f"{os.path.basename(r.source_path)} ch{r.channel_index}",
               size=10, fill=COLORS[j % len(COLORS)])
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(c.render())


def plot_waveform(
    path: str,
    samples: Sequence[float],
    sample_rate: int,
    segment_start_s: float,
    onset_index: int,
    title: str,
) -> None:
    """扫频段波形 + 前置静音/起始点标注（验证两者未被混淆）。"""
    w, h = 980, 260
    ml, mr, mt, mb = 70, 20, 46, 46
    c = _SvgCanvas(w, h, [])
    c.text(ml, 24, title, size=14, weight="bold")
    plot_w = w - ml - mr
    plot_h = h - mt - mb
    n = len(samples)
    if n == 0:
        c.text(ml, mt + 40, "空段（缺段）", fill="#dc2626")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(c.render())
        return

    peak = max(abs(v) for v in samples) or 1.0
    c.line(ml, mt + plot_h / 2, w - mr, mt + plot_h / 2, dash="2,3")
    # 下采样到像素列
    cols = int(plot_w)
    per = max(1, n // cols)
    for col in range(cols):
        chunk = samples[col * per:(col + 1) * per]
        if not chunk:
            continue
        mn = min(chunk) / peak
        mx = max(chunk) / peak
        x = ml + col
        c.line(x, mt + (1 - mx) / 2 * plot_h,
               x, mt + (1 - mn) / 2 * plot_h, stroke="#2563eb", width=1.0)

    x_on = ml + onset_index / n * plot_w
    c.line(x_on, mt, x_on, mt + plot_h, stroke="#dc2626", width=1.5)
    c.text(x_on + 4, mt + 12,
           f"扫频起始 +{onset_index / sample_rate:.4f}s "
           f"(文件 {segment_start_s + onset_index / sample_rate:.4f}s)",
           size=10, fill="#dc2626")
    c.text(ml, mt - 8,
           f"前置静音 {onset_index / sample_rate:.4f}s（段起点到起始点，"
           "与直达声延迟分别计量）", size=10, fill="#64748b")

    dur = n / sample_rate
    for t in _nice_ticks(dur):
        x = ml + t / dur * plot_w
        c.text(x, mt + plot_h + 18, f"{t:.3f}s", anchor="middle", size=9)
        c.text(x, mt + plot_h + 34,
               f"文件 {segment_start_s + t:.4f}s",
               anchor="middle", size=8, fill="#64748b")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(c.render())


# --------------------------------------------------------------------------- #
# Markdown 报告
# --------------------------------------------------------------------------- #
def write_markdown_report(
    path: str,
    results: List[analysis.ChannelResult],
    comparisons: List[analysis.ChannelComparison],
    artifacts: List[tuple[str, str]],
    params: dict,
) -> None:
    """写 Markdown 报告。

    报告固定包含：比较约定、逐声道可信性、数值结果、双路对比、
    不可信项声明与产物清单。不可信数据只描述现象，不下确定结论。
    """
    lines: List[str] = []
    add = lines.append

    add("# 脉冲响应检查报告")
    add("")
    add("本报告由本地工具 `ircheck` 生成，仅做检查与对照，"
        "不包含任何自动修音/自动修复处理。")
    add("")

    # ---- 比较约定 -------------------------------------------------------- #
    add("## 1. 比较约定与时间基准")
    add("")
    add("- **反卷积方法**：对数扫频频域共轭反滤波（Farina 方法），"
        "扫频零填充到不小于 2N-1 的 2 的幂后求逆，正则地板相对扫频谱峰值 "
        "`1e-6`；与现场段做完整线性卷积，不做循环截断。")
    add("- **前置静音 `leading_silence`**：用户给定扫频段起点到扫频"
        "实际起始点的时间。先用段首 4 个 20 ms 粗帧估计噪声底，再在 "
        "5 ms 细帧网格上以噪声底 +6 dB（且不低于 -65 dBFS）、连续 2 帧"
        "判起始，量化误差约 5 ms。")
    add("- **直达延迟 `latency_vs_ref`**：扫频起始点到直达声到达的"
        "纯传播/链路延迟。由反卷积峰移位扣除现场与参考的扫频起始位置"
        "得到，因此**与前置静音分别计量、互不替代**。")
    add("- **原文件时间**：所有 `*_file_s` 字段与图下轴均为原 WAV "
        "绝对秒数；`delay_after_direct_ms` 相对各自直达峰。")
    add("- **电平约定**：IR 峰值与频段电平均为相对各自直达峰的 dB 值；"
        "频段仅在扫频带宽 `[%.1f, %.1f] Hz` 内可比，带外频带在表中标注。"
        % (params["sweep_f0_hz"], params["sweep_f1_hz"]))
    add("- **反射配对**：双路反射按相对直达峰延迟配对，容差 ±2 ms；"
        "检测窗为直达后 %.0f ms，反射峰需相对直达峰不弱于 %.0f dB、"
        "且相对邻域突出至少 %.0f dB，以排除衰减包络旁瓣。"
        % (analysis.REFLECTION_WINDOW_S * 1000,
           analysis.REFLECTION_LEVEL_LIMIT_DB,
           analysis.REFLECTION_PROMINENCE_DB))
    add("- **可信性分级**：`error` = 数据存在硬伤（缺段/削波/弱信号/"
        "IR 信噪比不足），相关数值不得作为确定结论；"
        "`warning` = 可用但需人工复核；`ok` = 通过。")
    add("")

    # ---- 输入与参数 ------------------------------------------------------ #
    add("## 2. 输入与参数")
    add("")
    add("| 参数 | 值 |")
    add("|---|---|")
    for k, v in params.items():
        add(f"| {k} | {v} |")
    add("")

    # ---- 逐声道结果 ------------------------------------------------------ #
    add("## 3. 逐声道结果")
    add("")
    for r in results:
        add(f"### {os.path.basename(r.source_path)} — 声道 {r.channel_index}")
        add("")
        trust = "可信" if r.trustworthy else "不可信，需人工复核"
        add(f"- 总体可信性：**{trust}**（最差级别 "
            f"`{r.qc.worst_level if r.qc else 'unknown'}`）")
        add(f"- 扫频段起点：{r.segment_start_s:.6f} s；"
            f"前置静音：{r.leading_silence_s:.6f} s")
        add(f"- 直达声（原文件时间）：{r.direct_file_s:.6f} s；"
            f"相对参考延迟 `latency_vs_ref`：{r.latency_vs_ref_s * 1000:.3f} ms")
        add(f"- IR 峰值 {r.ir_peak_dbfs:.2f} dBFS；"
            f"IR 信噪比 {r.ir_snr_db:.1f} dB；"
            f"直达前底噪 {r.pre_noise_db:.1f} dB（相对直达峰）")
        if r.length_mismatch:
            add(f"- 长度差异：{r.length_mismatch} 样本")
        add("")
        add("| 标注级别 | 代码 | 说明 | 区间(原文件秒) |")
        add("|---|---|---|---|")
        for f in r.all_flags:
            span = (
                f"{f.start:.4f}–{f.end:.4f}"
                if f.start is not None and f.end is not None else "—"
            )
            add(f"| {f.level} | {f.code} | {f.message} | {span} |")
        add("")
        add("| 峰 | 相对直达(ms) | 原文件时间(s) | 相对电平(dB) |")
        add("|---|---|---|---|")
        for i, p in enumerate(r.peaks):
            role = "直达" if i == 0 else f"反射{i}"
            add(f"| {role} | {p.delay_after_direct_ms:.3f} | "
                f"{p.time_file_s:.6f} | {p.level_db:.2f} |")
        add("")
        add("| 频带(Hz) | 中心频率 | 电平(dB) | 扫频带内 |")
        add("|---|---|---|---|")
        for b in r.bands:
            add(f"| {b.f_low:.1f}–{b.f_high:.1f} | {b.f_center:.1f} | "
                f"{b.level_db:.2f} | {'是' if b.in_sweep_band else '否（不可比）'} |")
        add("")

    # ---- 双路对比 -------------------------------------------------------- #
    add("## 4. 双路对比")
    add("")
    for cmp in comparisons:
        add(f"### 声道 {cmp.channel_index}：{cmp.a_label} vs {cmp.b_label}")
        add("")
        if not cmp.both_trustworthy:
            add("> **以下对比被标记为不可信**，仅存档差值，"
                "不得据此对话筒或房间差异下确定结论：")
            for note in cmp.notes:
                add(f"> - {note}")
            add("")
        add(f"- 直达相对参考延迟差（A−B）："
            f"{cmp.direct_delay_diff_ms:.3f} ms")
        add(f"- IR 信噪比差（A−B）：{cmp.snr_diff_db:.1f} dB")
        if cmp.reflection_delay_diffs_ms:
            add("")
            add("| A 反射延迟(ms) | B 反射延迟(ms) | 延迟差(ms) | 电平差 A−B(dB) |")
            add("|---|---|---|---|")
            for ta, tb, ldiff in cmp.reflection_delay_diffs_ms:
                add(f"| {ta:.2f} | {tb:.2f} | {ta - tb:.2f} | {ldiff:.2f} |")
        add("")
        add("| 中心频率(Hz) | A 电平(dB) | B 电平(dB) | A−B(dB) | 备注 |")
        add("|---|---|---|---|---|")
        for fc, la, lb, in_band in cmp.band_level_diffs_db:
            note = "带外不可比" if not in_band else ""
            add(f"| {fc:.1f} | {la:.2f} | {lb:.2f} | {la - lb:.2f} | {note} |")
        add("")

    # ---- 不可信项总结 ---------------------------------------------------- #
    add("## 5. 不可信项声明")
    add("")
    bad = [
        (r, f) for r in results for f in r.all_flags if f.level == "error"
    ]
    if not bad:
        add("本次分析无 error 级标注。warning 级标注见第 3 节，"
            "对应结论仍建议结合原始录音人工复核。")
    else:
        add("以下声道/区间存在硬伤，工具不对其输出确定性结论：")
        add("")
        for r, f in bad:
            add(f"- `{os.path.basename(r.source_path)}` 声道 {r.channel_index}："
                f"`{f.code}` — {f.message}")
    add("")

    # ---- 产物 ------------------------------------------------------------ #
    add("## 6. 导出产物")
    add("")
    add("| 文件 | 说明 |")
    add("|---|---|")
    for name, desc in artifacts:
        add(f"| `{name}` | {desc} |")
    add("")

    with open(path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines))
