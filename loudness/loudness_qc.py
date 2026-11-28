#!/usr/bin/env python3
"""离线响度验收与调整工具。

读取片段清单(JSON)，对每个片段：
  1. 测量整体响度 (BS.1770 integrated, LRA, true peak, 分声道采样峰值)
  2. 检测贴着切点的短时响度突变，时间戳对应原视频时间轴
  3. 在不改变片长的前提下施加增益，输出可试听的 WAV
  4. 对调整后的输出再次测量，与首次报告并列

仅依赖 Python 标准库 + ffmpeg/ffprobe。
"""

from __future__ import annotations

import argparse
import json
import math
import re
import subprocess
import sys
from dataclasses import dataclass, field, asdict
from pathlib import Path

# 状态分类
STATUS_OK = "达标"
STATUS_ADJUSTED_OK = "调整后达标"
STATUS_SHORTFALL = "不达标"        # 目标与峰值上限无法同时满足
STATUS_SILENT = "无声素材"
STATUS_UNMEASURABLE = "无法测量"

SILENCE_FLOOR_LUFS = -70.0        # BS.1770 绝对门限
LOUDNESS_FLOOR = -120.0           # ffmpeg 无信号时的读数下限


class MeasureError(Exception):
    """无法测量（文件缺失、无音频流、解码失败等）。"""


@dataclass
class CutEvent:
    time_s: float                 # 原视频时间轴上的秒数
    timecode: str
    before_lufs: float
    after_lufs: float
    delta_lu: float
    kind: str                     # step_up / step_down / onset(无声突响) / offset(骤停)


@dataclass
class Measurement:
    duration_s: float
    channels: int
    sample_rate: int
    stream_start_s: float         # 音频流起始偏移，用于定位到原视频时间
    integrated_lufs: float | None  # None 表示低于绝对门限（无声）
    lra_lu: float | None
    true_peak_dbtp: float | None
    channel_peaks_db: list[float]  # 分声道采样峰值
    momentary: list[tuple[float, float]] = field(default_factory=list)  # (t, M)


# ---------------------------------------------------------------- ffmpeg 封装

def _run(cmd: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True)


def probe_audio(path: Path) -> tuple[float, int, int, float]:
    """返回 (时长s, 声道数, 采样率, 流起始偏移s)。失败抛 MeasureError。"""
    if not path.is_file():
        raise MeasureError(f"文件不存在: {path}")
    p = _run([
        "ffprobe", "-v", "error", "-select_streams", "a:0",
        "-show_entries", "stream=channels,sample_rate,start_time:format=duration",
        "-of", "json", str(path),
    ])
    if p.returncode != 0:
        raise MeasureError(f"ffprobe 失败: {p.stderr.strip()[:200]}")
    info = json.loads(p.stdout or "{}")
    streams = info.get("streams") or []
    if not streams:
        raise MeasureError("没有音频流")
    st = streams[0]
    try:
        duration = float(info["format"]["duration"])
        channels = int(st["channels"])
        sample_rate = int(st["sample_rate"])
    except (KeyError, TypeError, ValueError) as e:
        raise MeasureError(f"音频流信息不完整: {e}")
    try:
        start = float(st.get("start_time", 0.0))
    except (TypeError, ValueError):
        start = 0.0
    if duration <= 0:
        raise MeasureError("时长为零")
    return duration, channels, sample_rate, start


def _parse_float(s: str) -> float | None:
    s = s.strip()
    if s in ("-inf", "inf", "+inf", "nan", "-nan"):
        return None
    try:
        return float(s)
    except ValueError:
        return None


def measure(path: Path, with_timeline: bool = True) -> Measurement:
    """完整测量一个文件。无法测量时抛 MeasureError。"""
    duration, channels, sample_rate, start = probe_audio(path)

    # 第一遍：EBU R128 汇总（整体响度 / LRA / 真峰值）
    p = _run([
        "ffmpeg", "-hide_banner", "-nostats", "-i", str(path),
        "-map", "a:0", "-af", "ebur128=peak=true", "-f", "null", "-",
    ])
    if p.returncode != 0:
        raise MeasureError(f"响度扫描失败: {p.stderr.strip()[-200:]}")
    # 只取 Summary 段，避免匹配到过滤器的逐帧日志行
    idx = p.stderr.rfind("Summary")
    if idx < 0:
        raise MeasureError("ebur128 未产生有效结果")
    summary = p.stderr[idx:]

    m = re.search(r"I:\s+(-?[\d.]+|-inf)\s+LUFS", summary)
    integrated = _parse_float(m.group(1)) if m else None
    m = re.search(r"LRA:\s+(-?[\d.]+)\s+LU", summary)
    lra = _parse_float(m.group(1)) if m else None
    m = re.search(r"Peak:\s+(-?[\d.]+|-inf)\s+dBFS", summary)
    true_peak = _parse_float(m.group(1)) if m else None
    if integrated is None and true_peak is None:
        raise MeasureError("ebur128 未产生有效结果")

    # 分声道采样峰值（发现双声道一侧先削波）
    p = _run([
        "ffmpeg", "-hide_banner", "-nostats", "-i", str(path),
        "-map", "a:0", "-af", "astats", "-f", "null", "-",
    ])
    channel_peaks: list[float] = []
    if p.returncode == 0:
        for mm in re.finditer(r"Peak level dB:\s+(-?[\d.]+|-inf)", p.stderr):
            v = _parse_float(mm.group(1))
            channel_peaks.append(v if v is not None else LOUDNESS_FLOOR)
        channel_peaks = channel_peaks[:channels]

    # 第二遍：逐帧短时响度（用于切点突变检测）
    momentary: list[tuple[float, float]] = []
    if with_timeline:
        p = _run([
            "ffmpeg", "-hide_banner", "-nostats", "-i", str(path),
            "-map", "a:0", "-af",
            "ebur128=metadata=1,ametadata=mode=print:file=-",
            "-f", "null", "-",
        ])
        if p.returncode == 0:
            t_cur = None
            for line in p.stdout.splitlines():
                fm = re.match(r"frame:\d+\s+pts:\S+\s+pts_time:([\d.]+)", line)
                if fm:
                    t_cur = float(fm.group(1))
                    continue
                mm = re.match(r"lavfi\.r128\.M=(-?[\d.]+)", line)
                if mm and t_cur is not None:
                    momentary.append((t_cur, float(mm.group(1))))
                    t_cur = None

    return Measurement(
        duration_s=duration, channels=channels, sample_rate=sample_rate,
        stream_start_s=start, integrated_lufs=integrated, lra_lu=lra,
        true_peak_dbtp=true_peak, channel_peaks_db=channel_peaks,
        momentary=momentary,
    )


# ---------------------------------------------------------------- 切点突变检测

def detect_cut_events(
    meas: Measurement, step_threshold_lu: float, window_s: float = 1.0,
) -> list[CutEvent]:
    """在瞬时响度(M, 400ms窗)序列上检测贴着切点的短时突变。

    对每个帧比较前后 window_s 的中位电平，突变超过阈值即记为事件，
    时间戳加上流起始偏移，可直接定位到原视频。
    """
    series = meas.momentary
    if len(series) < 5:
        return []
    ts = [t for t, _ in series]
    vs = [v for _, v in series]
    step = ts[1] - ts[0] if len(ts) > 1 else 0.1
    half = max(1, round(window_s / step))

    def median(xs: list[float]) -> float:
        xs = sorted(xs)
        n = len(xs)
        return xs[n // 2] if n % 2 else (xs[n // 2 - 1] + xs[n // 2]) / 2

    events: list[CutEvent] = []
    i = half
    while i < len(vs) - half:
        before = median(vs[i - half:i])
        after = median(vs[i + 1:i + 1 + half])
        delta = after - before
        if abs(delta) >= step_threshold_lu:
            # 向突变最剧烈的位置收敛，避免同一切点报一串事件
            j = i
            while j + 1 < len(vs) - half:
                b2 = median(vs[j + 1 - half:j + 1])
                a2 = median(vs[j + 2:j + 2 + half])
                if abs(a2 - b2) > abs(delta):
                    j += 1
                    before, after, delta = b2, a2, a2 - b2
                else:
                    break
            t_video = meas.stream_start_s + ts[j]
            if before <= SILENCE_FLOOR_LUFS and after > SILENCE_FLOOR_LUFS:
                kind = "onset"
            elif after <= SILENCE_FLOOR_LUFS and before > SILENCE_FLOOR_LUFS:
                kind = "offset"
            else:
                kind = "step_up" if delta > 0 else "step_down"
            events.append(CutEvent(
                time_s=round(t_video, 3), timecode=fmt_timecode(t_video),
                before_lufs=round(before, 1), after_lufs=round(after, 1),
                delta_lu=round(delta, 1), kind=kind,
            ))
            i = j + 2 * half  # 跳过本次事件的过渡区
        else:
            i += 1
    return events


def fmt_timecode(t: float) -> str:
    if t < 0:
        t = 0.0
    h = int(t // 3600)
    m = int((t % 3600) // 60)
    s = t % 60
    return f"{h:02d}:{m:02d}:{s:06.3f}"


# ---------------------------------------------------------------- 增益调整

def apply_gain(src: Path, dst: Path, gain_db: float, sample_rate: int) -> None:
    """施加固定增益输出 24bit WAV，不重采样、不改时长、不改声道数。"""
    dst.parent.mkdir(parents=True, exist_ok=True)
    p = _run([
        "ffmpeg", "-y", "-hide_banner", "-nostats", "-i", str(src),
        "-map", "a:0", "-af", f"volume={gain_db:.3f}dB",
        "-c:a", "pcm_s24le", "-ar", str(sample_rate), str(dst),
    ])
    if p.returncode != 0:
        raise MeasureError(f"增益写入失败: {p.stderr.strip()[-200:]}")


@dataclass
class ClipResult:
    clip_id: str
    path: str
    status: str
    target_lufs: float | None = None
    ceiling_dbtp: float | None = None
    reason: str = ""
    before: dict | None = None
    after: dict | None = None
    events_before: list[dict] = field(default_factory=list)
    events_after: list[dict] = field(default_factory=list)
    gain_db: float | None = None
    shortfall_lu: float | None = None   # 距目标还差多少（不达标时填写）
    over_ceiling_db: float | None = None
    output_path: str | None = None
    warnings: list[str] = field(default_factory=list)


def meas_to_dict(m: Measurement) -> dict:
    return {
        "integrated_lufs": m.integrated_lufs,
        "lra_lu": m.lra_lu,
        "true_peak_dbtp": m.true_peak_dbtp,
        "channel_peaks_db": [round(v, 2) for v in m.channel_peaks_db],
        "duration_s": round(m.duration_s, 3),
        "channels": m.channels,
        "sample_rate": m.sample_rate,
    }


def process_clip(
    clip: dict, ceiling: float, tolerance: float, step_threshold: float,
    out_dir: Path, base_dir: Path,
) -> ClipResult:
    clip_id = str(clip.get("id") or clip.get("path"))
    path = Path(clip["path"])
    if not path.is_absolute():
        path = base_dir / path
    target = clip.get("target_lufs")
    res = ClipResult(clip_id=clip_id, path=str(path), status=STATUS_OK,
                     target_lufs=target, ceiling_dbtp=ceiling)

    try:
        meas = measure(path)
    except MeasureError as e:
        res.status = STATUS_UNMEASURABLE
        res.reason = str(e)
        return res

    res.before = meas_to_dict(meas)
    res.events_before = [asdict(e) for e in
                         detect_cut_events(meas, step_threshold)]

    # 分声道峰值不均衡提示（一侧先削波的情形）
    if len(meas.channel_peaks_db) >= 2:
        hi = max(meas.channel_peaks_db)
        lo = min(meas.channel_peaks_db)
        if hi - lo >= 6.0:
            res.warnings.append(
                f"声道峰值相差 {hi - lo:.1f} dB，最热声道 {hi:.1f} dBFS，"
                "存在单侧先削波风险")

    # 无声素材：整体响度低于绝对门限
    if meas.integrated_lufs is None or meas.integrated_lufs <= SILENCE_FLOOR_LUFS:
        res.status = STATUS_SILENT
        res.reason = "整体响度低于 -70 LUFS 绝对门限，按无声素材处理，不做增益"
        return res

    if target is None:
        res.status = STATUS_UNMEASURABLE
        res.reason = "清单未给出 target_lufs"
        return res

    tp = meas.true_peak_dbtp if meas.true_peak_dbtp is not None else LOUDNESS_FLOOR
    gain_want = target - meas.integrated_lufs
    gain_allow = ceiling - tp
    gain = min(gain_want, gain_allow)

    if abs(gain) < 0.05 and tp <= ceiling:
        res.status = STATUS_OK
        res.gain_db = 0.0
        return res

    out_path = out_dir / f"{clip_id}.adjusted.wav"
    try:
        apply_gain(path, out_path, gain, meas.sample_rate)
    except MeasureError as e:
        res.status = STATUS_UNMEASURABLE
        res.reason = str(e)
        return res
    res.output_path = str(out_path)
    res.gain_db = round(gain, 2)

    # 复测调整后的实际输出
    try:
        after = measure(out_path)
    except MeasureError as e:
        res.status = STATUS_UNMEASURABLE
        res.reason = f"输出复测失败: {e}"
        return res
    res.after = meas_to_dict(after)
    res.events_after = [asdict(e) for e in
                        detect_cut_events(after, step_threshold)]

    # 保持声道与持续时间的校验
    if after.channels != meas.channels:
        res.warnings.append(
            f"声道数变化 {meas.channels} -> {after.channels}，不符合要求")
    if abs(after.duration_s - meas.duration_s) > 0.05:
        res.warnings.append(
            f"时长变化 {meas.duration_s:.3f}s -> {after.duration_s:.3f}s，不符合要求")

    # 判定：目标与峰值上限是否同时满足
    ok = True
    if after.integrated_lufs is None:
        ok = False
        res.reason = "调整后响度仍低于门限"
    else:
        miss = target - after.integrated_lufs
        if abs(miss) > tolerance:
            ok = False
            res.shortfall_lu = round(miss, 2)
    tp_after = after.true_peak_dbtp
    if tp_after is not None and tp_after > ceiling + 0.05:
        ok = False
        res.over_ceiling_db = round(tp_after - ceiling, 2)
    if res.warnings:
        ok = False

    if ok:
        res.status = STATUS_ADJUSTED_OK
    else:
        res.status = STATUS_SHORTFALL
        parts = []
        if res.shortfall_lu is not None:
            direction = "低" if res.shortfall_lu > 0 else "高"
            parts.append(f"距目标还差 {abs(res.shortfall_lu):.2f} LU（偏{direction}），"
                         f"受 {ceiling:.1f} dBTP 峰值上限限制")
        if res.over_ceiling_db is not None:
            parts.append(f"峰值超上限 {res.over_ceiling_db:.2f} dB")
        parts.extend(res.warnings)
        res.reason = "；".join(parts)
    return res


# ---------------------------------------------------------------- 报告

def print_report(results: list[ClipResult], ceiling: float) -> None:
    def f(v, unit=""):
        return f"{v:7.2f}{unit}" if isinstance(v, (int, float)) else f"   —{unit}   "

    print(f"\n{'='*100}")
    print(f"响度验收报告（共同峰值上限 {ceiling:.1f} dBTP）")
    print(f"{'='*100}")
    for r in results:
        print(f"\n■ {r.clip_id}  [{r.status}]  {r.path}")
        if r.reason:
            print(f"    说明: {r.reason}")
        if r.status == STATUS_UNMEASURABLE:
            continue
        b, a = r.before or {}, r.after or {}
        print(f"    {'':14}{'调整前':>14}{'调整后':>14}")
        print(f"    {'整体响度 LUFS':14}"
              f"{f(b.get('integrated_lufs')):>14}{f(a.get('integrated_lufs')):>14}")
        print(f"    {'真峰值 dBTP':14}"
              f"{f(b.get('true_peak_dbtp')):>14}{f(a.get('true_peak_dbtp')):>14}")
        print(f"    {'响度范围 LU':14}"
              f"{f(b.get('lra_lu')):>14}{f(a.get('lra_lu')):>14}")
        if b.get("channel_peaks_db"):
            print(f"    分声道采样峰值 dBFS: "
                  f"{b['channel_peaks_db']}"
                  + (f" -> {a['channel_peaks_db']}" if a.get("channel_peaks_db") else ""))
        if r.gain_db:
            print(f"    施加增益: {r.gain_db:+.2f} dB -> {r.output_path}")
        if r.shortfall_lu is not None:
            print(f"    距目标差: {r.shortfall_lu:+.2f} LU（未达标，不标成功）")
        for w in r.warnings:
            print(f"    ⚠ {w}")
        for label, evs in (("调整前", r.events_before), ("调整后", r.events_after)):
            if evs:
                print(f"    切点突变（{label}）:")
                for e in evs:
                    print(f"      {e['timecode']}  {e['kind']:<9} "
                          f"{e['before_lufs']:>7.1f} -> {e['after_lufs']:>7.1f} LUFS "
                          f"({e['delta_lu']:+.1f} LU)")

    n_ok = sum(1 for r in results if r.status in (STATUS_OK, STATUS_ADJUSTED_OK))
    n_bad = sum(1 for r in results if r.status == STATUS_SHORTFALL)
    n_sil = sum(1 for r in results if r.status == STATUS_SILENT)
    n_unm = sum(1 for r in results if r.status == STATUS_UNMEASURABLE)
    print(f"\n汇总: 达标 {n_ok} / 不达标 {n_bad} / 无声 {n_sil} / 无法测量 {n_unm}")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="离线响度验收与调整工具")
    ap.add_argument("manifest", help="片段清单 JSON")
    ap.add_argument("--out-dir", default=None,
                    help="调整后 WAV 输出目录（默认 <清单目录>/adjusted）")
    ap.add_argument("--report", default=None, help="JSON 报告输出路径")
    ap.add_argument("--tolerance", type=float, default=None,
                    help="达标容差 LU（覆盖清单设置，默认 0.5）")
    args = ap.parse_args(argv)

    manifest_path = Path(args.manifest)
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        print(f"清单读取失败: {e}", file=sys.stderr)
        return 2

    base_dir = manifest_path.parent
    ceiling = float(manifest.get("peak_ceiling_dbtp", -1.0))
    tolerance = args.tolerance
    if tolerance is None:
        tolerance = float(manifest.get("target_tolerance_lu", 0.5))
    step_threshold = float(manifest.get("step_threshold_lu", 6.0))
    out_dir = Path(args.out_dir) if args.out_dir else base_dir / "adjusted"
    if not out_dir.is_absolute():
        out_dir = base_dir / out_dir

    clips = manifest.get("clips") or []
    if not clips:
        print("清单中没有片段", file=sys.stderr)
        return 2

    results = [
        process_clip(c, ceiling, tolerance, step_threshold, out_dir, base_dir)
        for c in clips
    ]
    print_report(results, ceiling)

    report = {
        "manifest": str(manifest_path),
        "peak_ceiling_dbtp": ceiling,
        "target_tolerance_lu": tolerance,
        "step_threshold_lu": step_threshold,
        "clips": [asdict(r) for r in results],
    }
    report_path = Path(args.report) if args.report else base_dir / "loudness_report.json"
    if not report_path.is_absolute():
        report_path = base_dir / report_path
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2),
                           encoding="utf-8")
    print(f"\nJSON 报告: {report_path}")

    # 有任何不达标或无法测量即返回非零，便于验收流程卡点
    bad = sum(1 for r in results
              if r.status in (STATUS_SHORTFALL, STATUS_UNMEASURABLE))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
