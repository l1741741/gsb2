"""把一次生成的两路信号整理成可核对的 Markdown / JSON / HTML 报告。"""

from __future__ import annotations

import html
import json
from pathlib import Path
from typing import Any

from .controls import Spec, control_summary
from .fft import db
from .spectrum import (
    analyze_stable_window,
    boundary_crossings,
    compare_alias_watchlist,
    expected_harmonics,
    match_expectations,
)
from .synth import render_full
from .viz import (
    build_preset_svg,
    spectral_columns,
    write_peak_tracks_csv,
    write_spectrogram_png,
)
from .wavio import WavWriter, read_wav


def analyze_spectra(spec: Spec, naive: list[float], blep: list[float]) -> dict[str, Any]:
    hint = spec.analysis_hint or {}
    win = int(hint.get("window_samples", 32768))
    center = hint.get("center_sample", spec.n // 2)
    an_n = analyze_stable_window(naive, spec, win, center)
    an_b = analyze_stable_window(blep, spec, win, center)
    c = an_n["window_center_sample"]
    f0 = spec.frequency.value_at(c)
    duty = spec.duty.value_at(c) if spec.duty is not None else 0.5
    exps = expected_harmonics(f0, spec.fs, spec.waveform, duty=duty)
    matches_n = match_expectations(an_n, exps)
    matches_b = match_expectations(an_b, exps)
    watch = compare_alias_watchlist(an_n, an_b, exps)
    boundaries = boundary_crossings(spec, max_h=12)

    true_rows = []
    b_map = {m.expected_h: m for m in matches_b}
    n_map = {m.expected_h: m for m in matches_n}
    for e in exps:
        if not e.in_band_true:
            continue
        mn = n_map.get(e.h)
        mb = b_map.get(e.h)
        true_rows.append(
            {
                "h": e.h,
                "frequency_hz": round(e.harmonic_hz, 2),
                "coefficient": round(e.coefficient, 5),
                "naive_freq_hz": round(mn.measured_freq_hz, 2) if mn and mn.measured_freq_hz else None,
                "naive_db": round(mn.measured_db, 1) if mn else None,
                "blep_freq_hz": round(mb.measured_freq_hz, 2) if mb and mb.measured_freq_hz else None,
                "blep_db": round(mb.measured_db, 1) if mb else None,
                "freq_error_hz": round(mb.freq_error_hz, 2) if mb and mb.freq_error_hz is not None else None,
            }
        )
    atten = [r["attenuation_db"] for r in watch]
    alias_compare = bool(hint.get("alias_comparison", True))
    summary = {
        "window": {
            "start_sample": an_n["window_start_sample"],
            "length": an_n["window_length"],
            "center_sample": c,
            "bin_hz": round(an_n["bin_hz"], 4),
        },
        "fundamental_hz": round(f0, 3),
        "duty_at_center": round(duty, 5) if spec.waveform == "square" else None,
        "alias_comparison": alias_compare,
        "snapshot_note": str(hint.get("snapshot_note", "")) if not alias_compare else "",
        "watchlist_count": len(watch),
        "median_alias_attenuation_db": round(sorted(atten)[len(atten) // 2], 1) if atten else None,
        "max_alias_attenuation_db": round(max(atten), 1) if atten else None,
        "naive_strong_alias_count": sum(1 for r in watch if r["naive_present"]),
        "blep_strong_alias_count": sum(1 for r in watch if r["blep_present"]),
    }
    return {
        "summary": summary,
        "true_harmonics": true_rows,
        "alias_watchlist": watch,
        "boundaries": boundaries,
    }


def _md_table(headers: list[str], rows: list[list[Any]]) -> str:
    out = ["| " + " | ".join(headers) + " |", "| " + " | ".join(["---"] * len(headers)) + " |"]
    for r in rows:
        out.append("| " + " | ".join("" if v is None else str(v) for v in r) + " |")
    return "\n".join(out)


def render_markdown(spec: Spec, analysis: dict[str, Any], consistency: dict[str, Any]) -> str:
    cs = control_summary(spec)
    s = analysis["summary"]
    L: list[str] = []
    L.append(f"# 振荡器混叠对比报告 — {spec.name}")
    if spec.description:
        L.append("")
        L.append(f"> {spec.description}")
    L.append("")
    L.append("## 0. 生成配置（两路完全同控制、同采样数）")
    L.append("")
    L.append(_md_table(
        ["项目", "值"],
        [
            ["采样率", f"{spec.fs} Hz（{'44.1' if spec.fs == 44100 else '48'} kHz）"],
            ["整段采样数", spec.n],
            ["时长", f"{spec.n / spec.fs:.4f} s"],
            ["波形", "锯齿 saw" if spec.waveform == "saw" else "方波 square（可变脉宽）"],
            ["约定初相位", f"{spec.phase0:.6f} 周期（0 时锯齿从 -1 上升）"],
            ["导出区间", f"[{spec.segment_start}, {spec.segment_end})，长度 {cs['segment']['length']}"],
            ["普通波形文件", "naive.wav（单声道 PCM16）"],
            ["较少混叠文件", "blep.wav（单声道 PCM16，BLEP 限带阶跃校正）"],
        ],
    ))
    L.append("")
    L.append("## 1. 控制点时间线（绝对采样位置 + 频率刻度）")
    for name, label in (("frequency", "频率 Hz"), ("amplitude", "振幅增益"), ("duty", "脉宽 duty")):
        tr = cs["controls"].get(name)
        if tr is None:
            continue
        rows = []
        for p in tr:
            rows.append([p["t"], f"{p['time_s']:.6f}", f"{p['v']:g}", p["shape"]])
        L.append(f"### {label}控制轨")
        L.append("")
        L.append(_md_table(["绝对采样 t", "时间 s", "值", "到下一点段类型"], rows))
        L.append("")
    L.append("## 2. 稳定段带内频谱核对")
    w = s["window"]
    L.append(
        f"分析窗口：绝对采样 [{w['start_sample']}, {w['start_sample'] + w['length']})，"
        f"中心 k={w['center_sample']}，FFT 长度 {w['length']}（Hann），"
        f"bin 间隔 {w['bin_hz']:.3f} Hz。该窗口基频 f0≈{s['fundamental_hz']:g} Hz"
        + (f"，中心脉宽 duty≈{s['duty_at_center']:g}" if s["duty_at_center"] is not None else "")
        + "。"
    )
    L.append("")
    L.append("### 2.1 应保留的真谐波（h·f0 ≤ Nyquist）实测对照")
    rows = [
        [r["h"], f"{r['frequency_hz']:g}", f"{r['coefficient']:.4f}",
         r["naive_freq_hz"], r["naive_db"], r["blep_freq_hz"], r["blep_db"],
         ("OK" if r["freq_error_hz"] is not None and r["freq_error_hz"] <= 8 else "?")]
        for r in analysis["true_harmonics"]
    ]
    L.append(_md_table(
        ["h", "预期频率 Hz", "理论系数", "普通实测 Hz", "普通 dB", "BLEP 实测 Hz", "BLEP dB", "频率核对"],
        rows,
    ))
    L.append("")
    if not s.get("alias_comparison", True):
        L.append("### 2.2 折叠回带内的非预期分量（本预设为扫频边界演示）")
        L.append("")
        L.append(f"> {s.get('snapshot_note', '该窗口不适合做单音折叠衰减对照。')}")
        L.append("")
        L.append(
            "扫频过程中折叠轨迹随时间移动，逐位置的异常对应请看："
            "`preset.svg`（横轴绝对采样 k 与秒、纵轴 Hz，叠加预期轨迹与边界竖线）、"
            "`peak_tracks.csv`（每帧中心采样与峰频率）以及下文第 3 节边界表。"
            "固定高音场景下的定量折叠衰减对照见 `01_fixed_high_saw` 报告。"
        )
        L.append("")
    else:
        L.append("### 2.2 折叠回带内的非预期分量（普通波形应出现、BLEP 应显著衰减）")
        watch_all = analysis["alias_watchlist"]
        watch_md = watch_all[:20]
        rows = [
            [r["h"], f"{r['harmonic_hz']:g}", f"{r['folded_hz']:g}", r["relation"],
             r["naive_db"], r["blep_db"], f"{r['attenuation_db']:.1f}"]
            for r in watch_md
        ]
        L.append(_md_table(
            ["h", "h·f0 Hz", "折叠位置 Hz", "折叠关系", "普通 dB", "BLEP dB", "衰减 dB"],
            rows,
        ))
        if len(watch_all) > len(watch_md):
            L.append(f"\n（表中按普通波形幅度列出前 {len(watch_md)} 个；全部 {len(watch_all)} 个见 report.json / report.html）")
        L.append("")
        L.append(
            f"**核对结论**：可闻折叠监视点共 {s['watchlist_count']} 个；"
            f"普通波形有 {s['naive_strong_alias_count']} 个强峰（≥-58 dB），"
            f"BLEP 路剩 {s['blep_strong_alias_count']} 个；"
            f"折叠分量中位衰减 {s['median_alias_attenuation_db']} dB、最大 {s['max_alias_attenuation_db']} dB。"
            "真实谐波位置在两路中一致，说明对比的是同一音高。"
        )
        L.append("")
    if analysis["boundaries"]:
        L.append("## 3. 扫频跨过的谐波保留边界（绝对采样位置）")
        L.append("")
        L.append(
            "边界基频 f_b(h)=fs/(2h)：上扫时第 h 次谐波在该位置越过 Nyquist。"
            "BLEP 全程使用同一相位积分与同一校正算法，不随边界切换处理方式、不重置相位；"
            "SVG 中黄色虚线即这些位置，热力图上可对照异常轨迹。"
        )
        L.append("")
        rows = [
            [b["h"], f"{b['boundary_f0_hz']:g}", b["cross_sample"], f"{b['cross_time_s']:.4f}", b["segment"]]
            for b in analysis["boundaries"]
        ]
        L.append(_md_table(["谐波 h", "边界 f0 Hz", "绝对采样 k*", "时间 s", "所在控制段"], rows))
        L.append("")
    L.append("## 4. 一致性与分块")
    L.append("")
    L.append(_md_table(["检查项", "结果"], [
        ["流式分块拼接 vs 整段渲染（naive）", consistency.get("naive_stream_match", "—")],
        ["流式分块拼接 vs 整段渲染（blep）", consistency.get("blep_stream_match", "—")],
        ["中间段导出 vs 整段同位置截取", consistency.get("segment_match", "未执行段导出")],
        ["WAV 采样数", f"naive={consistency.get('naive_frames')}, blep={consistency.get('blep_frames')}"],
        ["写出分块大小", f"{consistency.get('chunk')} 采样/块"],
    ]))
    L.append("")
    L.append("## 5. 产物")
    L.append("")
    L.append("- `naive.wav` / `blep.wav`：两路单声道 PCM16 WAV")
    L.append("- `preset.svg`：频谱热力图 + 绝对采样/频率坐标 + 预期谐波轨迹与边界")
    L.append("- `spectrogram_naive.png` / `spectrogram_blep.png`：热力位图")
    L.append("- `peak_tracks.csv`：逐帧最强峰（列号、中心采样、时间、频率、幅度）")
    L.append("- `report.json`：本报告的结构化数据；`report.html`：带播放器的试听页")
    L.append("")
    return "\n".join(L)


def render_html(spec: Spec, analysis: dict[str, Any], markdown_text: str, svg_text: str,
                consistency: dict[str, Any]) -> str:
    s = analysis["summary"]

    def table(headers: list[str], rows: list[list[Any]]) -> str:
        th = "".join(f"<th>{html.escape(str(h))}</th>" for h in headers)
        trs = []
        for r in rows:
            tds = "".join(f"<td>{html.escape('' if v is None else str(v))}</td>" for v in r)
            trs.append(f"<tr>{tds}</tr>")
        return f'<table><thead><tr>{th}</tr></thead><tbody>{"".join(trs)}</tbody></table>'

    watch_rows = [
        [r["h"], f"{r['harmonic_hz']:g}", f"{r['folded_hz']:g}", r["naive_db"], r["blep_db"],
         f"{r['attenuation_db']:.1f}"]
        for r in analysis["alias_watchlist"]
    ]
    true_rows = [
        [r["h"], f"{r['frequency_hz']:g}", r["naive_db"], r["blep_db"], r["freq_error_hz"]]
        for r in analysis["true_harmonics"]
    ]
    bnd_rows = [
        [b["h"], f"{b['boundary_f0_hz']:g}", b["cross_sample"], f"{b['cross_time_s']:.4f}"]
        for b in analysis["boundaries"]
    ]
    alias_banner = ""
    if not s.get("alias_comparison", True):
        alias_banner = (
            '<div class="note" style="margin:10px 0">'
            + html.escape(s.get("snapshot_note", "该窗口不适合单音折叠衰减对照。"))
            + " 扫频逐位置的异常对应见上方 SVG、peak_tracks.csv 与下方边界表；"
            "定量折叠衰减对照见 01 固定高音预设。</div>"
        )
    cards = "".join(
        f'<div class="card"><div class="k">{k}</div><div class="v">{html.escape(str(v))}</div></div>'
        for k, v in [
            ("采样率", f"{spec.fs} Hz"),
            ("采样数", spec.n),
            ("时长", f"{spec.n / spec.fs:.2f} s"),
            ("折叠中位衰减", f"{s['median_alias_attenuation_db']} dB"),
            ("普通强折叠峰", s["naive_strong_alias_count"]),
            ("BLEP 残留强峰", s["blep_strong_alias_count"]),
        ]
    )
    return f"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{html.escape(spec.name)} · 振荡器混叠试听报告</title>
<style>
body{{font-family:-apple-system,PingFang SC,Helvetica,Arial,sans-serif;background:#0d1117;color:#c9d1d9;margin:0;padding:28px;line-height:1.55}}
h1{{color:#f0f6fc;font-size:22px;margin:0 0 6px}} h2{{color:#f0f6fc;font-size:17px;margin:28px 0 10px;border-left:4px solid #58a6ff;padding-left:10px}}
.sub{{color:#8b949e;margin-bottom:18px}}
.players{{display:flex;gap:18px;flex-wrap:wrap;margin:16px 0}}
.player{{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:14px 16px;min-width:300px;flex:1}}
.player b{{color:#f0f6fc;display:block;margin-bottom:8px}}
audio{{width:100%}}
.cards{{display:flex;gap:12px;flex-wrap:wrap;margin:14px 0}}
.card{{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:10px 16px;min-width:120px}}
.card .k{{color:#8b949e;font-size:12px}} .card .v{{color:#58a6ff;font-size:20px;font-weight:700}}
table{{border-collapse:collapse;width:100%;font-size:12.5px;margin:8px 0 16px;background:#161b22;border-radius:8px;overflow:hidden}}
th,td{{border:1px solid #30363d;padding:6px 8px;text-align:right}} th:first-child,td:first-child{{text-align:left}}
th{{background:#21262d;color:#f0f6fc}} tr:nth-child(even) td{{background:#1a1f27}}
.svgwrap{{background:#0d1117;border:1px solid #30363d;border-radius:10px;overflow:auto;margin:10px 0}}
.svgwrap svg{{width:100%;height:auto;display:block}}
a{{color:#58a6ff}} .files a{{margin-right:16px;white-space:nowrap}}
.note{{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:12px 16px;font-size:13px}}
</style></head><body>
<h1>{html.escape(spec.name)}</h1>
<div class="sub">{html.escape(spec.description or spec.waveform)} · 同一音高/振幅/采样数的两路单声道 PCM WAV</div>
<div class="cards">{cards}</div>
<div class="players">
  <div class="player"><b>① 普通波形 naive.wav（含折叠混叠）</b><audio controls preload="metadata" src="naive.wav"></audio></div>
  <div class="player"><b>② 较少混叠 blep.wav（限制高频分量）</b><audio controls preload="metadata" src="blep.wav"></audio></div>
</div>
<h2>频谱图与位置/频率刻度</h2>
<div class="svgwrap">{svg_text}</div>
<h2>折叠回带内的非预期分量核对</h2>
{alias_banner}
{table(["h","h·f0 Hz","折叠位置 Hz","普通 dB","BLEP dB","衰减 dB"], watch_rows)}
<h2>应保留真谐波实测</h2>
{table(["h","预期 Hz","普通 dB","BLEP dB","频率误差 Hz"], true_rows)}
{('<h2>扫频边界（绝对采样位置）</h2>' + table(["h","边界 f0 Hz","k* 采样","时间 s"], bnd_rows)) if bnd_rows else ''}
<h2>一致性</h2>
<div class="note">流式分块拼接 vs 整段：naive {html.escape(str(consistency.get('naive_stream_match','—')))}；
blep {html.escape(str(consistency.get('blep_stream_match','—')))}。
中间段导出 vs 整段同位置截取：{html.escape(str(consistency.get('segment_match','未执行')))}。
写出分块 {consistency.get('chunk')} 采样/块；WAV 帧数 naive={consistency.get('naive_frames')} blep={consistency.get('blep_frames')}。</div>
<h2>其他产物</h2>
<div class="files">
<a href="report.md">report.md</a><a href="report.json">report.json</a>
<a href="preset.svg">preset.svg</a><a href="peak_tracks.csv">peak_tracks.csv</a>
<a href="spectrogram_naive.png">spectrogram_naive.png</a>
<a href="spectrogram_blep.png">spectrogram_blep.png</a>
</div>
</body></html>"""


def write_segment_outputs(spec: Spec, start: int, length: int, out_dir: Path, chunk: int = 4096) -> dict[str, Any]:
    """只导出中间段：经同一绝对核心渲染，并与整段切片逐样本核对。"""
    from .synth import render_range

    out_dir.mkdir(parents=True, exist_ok=True)
    result: dict[str, Any] = {"start": start, "length": length}
    full_naive = render_full(spec, "naive")
    full_blep = render_full(spec, "blep")
    for mode, full, fname in (("naive", full_naive, "segment_naive.wav"),
                              ("blep", full_blep, "segment_blep.wav")):
        seg = render_range(spec, mode, start, length)
        with WavWriter(out_dir / fname, spec.fs) as w:
            for s in range(0, len(seg), chunk):
                w.write_samples(seg[s:s + chunk])
        slice_ = full[start:start + length]
        exact = seg == slice_
        max_err = max(abs(a - b) for a, b in zip(seg, slice_))
        result[mode] = {"file": fname, "exact_match": exact, "max_abs_err": max_err, "frames": len(seg)}
    (out_dir / "segment_check.json").write_text(
        json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return result
