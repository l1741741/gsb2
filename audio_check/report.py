"""文本报告与逐窗口 CSV 输出。"""

from __future__ import annotations

import csv

from .diagnose import Finding, Region, Window, dbfs, fmt_time, peak_abs, rms
from .mix import RemixResult


def _line(ch: int) -> str:
    return "左右"[ch]


def _db_or_quiet(v: float) -> str:
    return "-∞" if v == float("-inf") else f"{v:.1f} dBFS"


def render_report(result: RemixResult, windows: list[Window],
                  regions: list[Region], findings: list[Finding], *,
                  master_path: str, manifest_path: str,
                  mix_wav: str, diff_wav: str,
                  window_sec: float, silence_db: float,
                  abs_peak: float, rel_db: float) -> str:
    sr = result.sample_rate
    n = result.n_frames
    lines: list[str] = []
    add = lines.append

    add("=" * 72)
    add("分轨重混 / 母带抵消校验报告")
    add("=" * 72)
    add(f"母带        : {master_path}")
    add(f"交接表      : {manifest_path}")
    add(f"采样率      : {sr} Hz    帧数: {n} "
        f"({n / sr:.3f} s)    分轨数: {len(result.contributions)}")
    add(f"重混 WAV    : {mix_wav} (32bit float，未限幅)")
    add(f"差值 WAV    : {diff_wav} (mix - master，逐采样)")
    add(f"窗口        : {window_sec:g} s    静音门限: {silence_db:g} dBFS    "
        f"可疑门限: 绝对峰值≥{abs_peak:g} 或 相对 RMS≥{rel_db:g} dB")

    add("")
    add("[1] 全局电平")
    for ch in range(2):
        add(
            f"  {_line(ch)}声道 母带 RMS {_db_or_quiet(dbfs(rms(result.master[ch])))}"
            f"  峰值 {_db_or_quiet(dbfs(peak_abs(result.master[ch])))}"
        )
        add(
            f"       重混 RMS {_db_or_quiet(dbfs(rms(result.mix[ch])))}"
            f"  峰值 {_db_or_quiet(dbfs(peak_abs(result.mix[ch])))}"
        )
        add(
            f"       差值 RMS {_db_or_quiet(dbfs(rms(result.diff[ch])))}"
            f"  峰值 {_db_or_quiet(dbfs(peak_abs(result.diff[ch])))}"
        )
    clip = [
        (ch, i)
        for ch in range(2) for i, v in enumerate(result.mix[ch])
        if abs(v) > 1.0
    ]
    if clip:
        by_ch = {0: 0, 1: 0}
        worst = 0.0
        for ch, i in clip:
            by_ch[ch] += 1
            worst = max(worst, abs(result.mix[ch][i]))
        add("  注意: 重混存在超过满量程的采样（float 已原样保留，未限幅）:")
        for ch in range(2):
            if by_ch[ch]:
                add(f"    {_line(ch)}声道 {by_ch[ch]} 个采样，"
                    f"最差 {dbfs(worst):.2f} dBFS")
    else:
        add("  重混全部采样在满量程以内。")

    add("")
    add("[2] 越界丢弃（分轨落在母带时间轴之外的头尾）")
    if not result.dropped:
        add("  无丢弃。")
    else:
        add(f"  {'分轨':<16}{'位置':<6}{'采样数':>8}{'时长(ms)':>10}"
            f"{'源峰值(dBFS)':>14}{'输出峰值(dBFS)':>16}")
        for d in result.dropped:
            add(
                f"  {d.stem:<16}{d.where:<6}{d.samples:>8}"
                f"{d.samples / sr * 1000:>10.2f}"
                f"{dbfs(d.source_peak):>14.1f}{dbfs(d.output_peak):>16.1f}"
            )

    add("")
    add("[3] 可疑窗口（每窗残差/母带电平）")
    flagged = [w for w in windows if any(w.suspicious)]
    if not flagged:
        add("  全部窗口均低于可疑门限。")
    else:
        add(f"  {'起':>10}-{'止':<10}{'声道':<4}{'母带RMS':>10}"
            f"{'残差RMS':>10}{'残差峰值':>10}{'相对(dB)':>10}  说明")
        for w in flagged:
            for ch in range(2):
                if not w.suspicious[ch]:
                    continue
                if w.active[ch]:
                    rel = "静音" if w.rel_db[ch] is None \
                        else f"{w.rel_db[ch]:.1f}"
                    note = "母带有声，按相对+绝对门限判定"
                else:
                    rel = "n/a"
                    note = "母带静音，仅按绝对差判定"
                add(
                    f"  {fmt_time(w.start, sr):>10}-{fmt_time(w.end, sr):<10}"
                    f"{_line(ch):<4}{dbfs(w.master_rms[ch]):>10.1f}"
                    f"{dbfs(w.diff_rms[ch]):>10.1f}"
                    f"{dbfs(w.diff_peak[ch]):>10.1f}{rel:>10}  {note}"
                )

    add("")
    add("[4] 区段诊断（仅列出带证据的可能原因；无证据只报差异）")
    if not findings:
        add("  无差异区段，未产生诊断。")
    else:
        kind_name = {
            "gap": "缺段", "invert": "反相", "offset": "错位",
            "unexplained": "未定性",
        }
        for f in findings:
            span = (f"{fmt_time(f.start, sr)}-{fmt_time(f.end, sr)}")
            ch_txt = _line(f.channel) if f.channel >= 0 else "双声道"
            add(f"  [{kind_name[f.kind]}] {ch_txt} {span}")
            add(f"    {f.message}")
            if f.candidates:
                add(f"    候选轨: {', '.join(f.candidates)}")

    add("")
    add(f"可疑窗口 {len(flagged)}/{len(windows)}，"
        f"可疑区段 {len(regions)}，诊断条目 {len(findings)}。")
    add("=" * 72)
    return "\n".join(lines) + "\n"


def write_window_csv(path: str, result: RemixResult,
                     windows: list[Window]) -> None:
    """逐窗口完整数据落 CSV，便于复算与二次分析。"""
    sr = result.sample_rate
    with open(path, "w", encoding="utf-8", newline="") as fh:
        writer = csv.writer(fh)
        writer.writerow([
            "window", "start_sample", "end_sample", "start_sec", "end_sec",
            "channel",
            "master_rms", "master_peak_dbfs",
            "diff_rms", "diff_rms_dbfs", "diff_peak_dbfs",
            "master_active", "rel_db", "suspicious",
        ])
        for w in windows:
            for ch in range(2):
                writer.writerow([
                    w.index, w.start, w.end,
                    f"{w.start / sr:.6f}", f"{w.end / sr:.6f}",
                    _line(ch),
                    f"{w.master_rms[ch]:.10g}",
                    f"{dbfs(w.master_peak[ch]):.3f}",
                    f"{w.diff_rms[ch]:.10g}",
                    f"{dbfs(w.diff_rms[ch]):.3f}",
                    f"{dbfs(w.diff_peak[ch]):.3f}",
                    int(w.active[ch]),
                    "" if w.rel_db[ch] is None else f"{w.rel_db[ch]:.3f}",
                    int(w.suspicious[ch]),
                ])
