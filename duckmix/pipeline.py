"""端到端混音管线：读取 -> 检测 -> 增益规划 -> 渲染 -> 报告/导出。

两种导出（仅底声 / 混入对白）在同一个帧循环里使用同一条
:class:`~duckmix.planner.Automation` 增益逐样本渲染，保证增益变化完全一致。
"""

from __future__ import annotations

import array
import csv
import json
import sys
import wave
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from . import __version__
from .detect import analyze_dialogue, db_to_linear
from .planner import Automation, merge_intervals, plan_automation
from .review import write_review_html
from .wavio import WavData, encode_int16, read_wav


CHUNK_FRAMES = 4096
CHART_BUCKETS = 1600


@dataclass
class RunResult:
    report: Dict[str, Any]
    automation: Automation
    chart: Dict[str, List[float]]


def _dialogue_value(dlg: WavData, j: int, c: int, dvalid: bool) -> float:
    if not dvalid:
        return 0.0
    dch = dlg.nchannels
    if dch == 1:
        return dlg.channels[0][j]
    if c < dch:
        return dlg.channels[c][j]
    # 对白声道数少于输出声道（例如单声道对白已在 dch==1 分支广播），
    # 或声道布局不对应时，取所有对白声道的平均作为兜底。
    total = 0.0
    for k in range(dch):
        total += dlg.channels[k][j]
    return total / dch


def summary_text(report: Dict[str, Any]) -> str:
    o = report["options"]
    lines = [
        f"duckmix v{__version__} 混音摘要",
        f"  输出时长      : {report['output']['duration_sec']:.3f} s "
        f"({report['output']['frames']} 样本 @ {report['output']['sr']} Hz)",
        f"  对白偏移      : {o['dialogue_offset_sec']:+.3f} s "
        f"({o['dialogue_offset_samples']:+d} 样本；正值延后进入，负值裁掉头部)",
        f"  阈值/确认/保持: 进入 {o['enter_db']} dB / 退出 {o['exit_db']} dB / "
        f"确认 {o['enter_confirm_sec']}s / 短停顿保持 {o['hold_sec']}s",
        f"  压低          : {o['duck_db']} dB (增益 {o['duck_gain']:.4f})，"
        f"下降过渡 {o['duck_time_sec']}s，回升过渡 {o['release_time_sec']}s",
        f"  触发对白区间  : {len(report['trigger_intervals'])} 段",
        f"  免压低区间    : {len(o['protect_merged_sec'])} 段（合并后）",
    ]
    for iv in o["protect_merged_sec"]:
        lines.append(f"      - [{iv[0]:.3f}, {iv[1]:.3f}] s")
    clip = report.get("clipping") or {}
    if clip.get("output") == "mix":
        n = clip.get("affected_channel_samples", 0)
        if n:
            lines.append(
                f"  ⚠ 混音超限    : {n} 个声道采样超过 [-1, 1] "
                f"（{clip.get('affected_frames', 0)} 帧，峰值 {clip.get('mix_peak_linear', 0):.4f}）；"
                "已饱和写入 16-bit，未发生整数回绕"
            )
        else:
            lines.append("  混音超限      : 0 个采样（无需饱和）")
    for key in ("mix", "ambient", "review", "report_json", "triggers_csv", "gain_csv"):
        p = report["outputs"].get(key)
        if p:
            lines.append(f"  产物 {key:12s}: {p}")
    return "\n".join(lines)


def run_mix(
    *,
    dialogue_path: str,
    ambient_path: str,
    outdir: str,
    name: Optional[str] = None,
    dialogue_offset_sec: float = 0.0,
    enter_db: float = -24.0,
    exit_db: float = -36.0,
    enter_confirm_sec: float = 0.10,
    hold_sec: float = 0.35,
    analysis_block_ms: float = 10.0,
    duck_db: float = -12.0,
    duck_time_sec: float = 0.20,
    release_time_sec: float = 0.60,
    protect_sec: Sequence[Tuple[float, float]] = (),
    mode: str = "both",
    title: str = "",
) -> RunResult:
    if mode not in ("both", "ambient", "mix"):
        raise ValueError(f"mode 必须是 both/ambient/mix，收到 {mode!r}")
    if duck_db > 0.0:
        raise ValueError("--duck-db 必须 <= 0（0 dB 表示不压低）")

    dlg = read_wav(dialogue_path)
    amb = read_wav(ambient_path)
    if dlg.sr != amb.sr:
        raise ValueError(
            f"两条 WAV 采样率不一致: 对白 {dlg.sr} Hz vs 底声 {amb.sr} Hz；"
            "请先用 ffmpeg 统一采样率，例如 ffmpeg -i 对白.wav -ar 44100 对白44k.wav"
        )

    sr = amb.sr
    n = amb.frames
    ach = amb.nchannels
    out_dir = Path(outdir)
    out_dir.mkdir(parents=True, exist_ok=True)
    if name is None:
        name = Path(ambient_path).stem

    off_samples = int(round(dialogue_offset_sec * sr))

    # ---- 免压低区间：秒 -> 输出样本，裁剪到输出长度，合并重叠/相邻 ----
    protect_input = [(float(a), float(b)) for a, b in protect_sec]
    protect_sample: List[Tuple[int, int]] = []
    for a, b in protect_input:
        a_s = max(0, min(n, int(round(a * sr))))
        b_s = max(0, min(n, int(round(b * sr))))
        if b_s > a_s:
            protect_sample.append((a_s, b_s))
    merged = merge_intervals(protect_sample)
    protect_merged_samples: List[Tuple[int, int]] = [
        (int(round(a)), int(round(b))) for a, b in merged
    ]
    protect_merged_sec = [[a / sr, b / sr] for a, b in protect_merged_samples]

    # ---- 检测 + 增益规划 ----
    gate = analyze_dialogue(
        dlg,
        out_frames=n,
        offset_samples=off_samples,
        sr=sr,
        block_ms=analysis_block_ms,
        enter_db=enter_db,
        exit_db=exit_db,
        enter_confirm_sec=enter_confirm_sec,
        hold_sec=hold_sec,
    )
    duck_gain = db_to_linear(duck_db)
    auto = plan_automation(
        n=n,
        sr=sr,
        gate_intervals=gate.gate_intervals,
        protected_intervals=protect_merged_samples,
        duck_gain=duck_gain,
        duck_time_sec=duck_time_sec,
        release_time_sec=release_time_sec,
    )

    # ---- 输出路径与 WAV writer ----
    amb_on = mode in ("both", "ambient")
    mix_on = mode in ("both", "mix")
    amb_path_out = out_dir / f"{name}_ambient.wav"
    mix_path_out = out_dir / f"{name}_mix.wav"
    report_path = out_dir / "report.json"
    triggers_csv = out_dir / "triggers.csv"
    gain_csv = out_dir / "gain_events.csv"
    review_path = out_dir / "review.html"

    writers = {}
    if amb_on:
        w = wave.open(str(amb_path_out), "wb")
        w.setnchannels(ach)
        w.setsampwidth(2)
        w.setframerate(sr)
        writers["ambient"] = w
    if mix_on:
        w = wave.open(str(mix_path_out), "wb")
        w.setnchannels(ach)
        w.setsampwidth(2)
        w.setframerate(sr)
        writers["mix"] = w

    # ---- 图表峰值桶 ----
    amb_peak = [0.0] * CHART_BUCKETS
    dlg_peak = [0.0] * CHART_BUCKETS

    clip_channel_samples = 0
    clip_frames = 0
    mix_peak = 0.0

    amb_buf = array.array("h")
    mix_buf = array.array("h")
    seg_i = 0
    seg = auto.segments[0]

    try:
        for frame in range(n):
            while frame >= seg.n1:
                seg_i += 1
                seg = auto.segments[seg_i]
            g = seg.g0 + seg.slope * (frame - seg.n0)

            bucket = min(CHART_BUCKETS - 1, frame * CHART_BUCKETS // n)

            j = frame - off_samples
            dvalid = 0 <= j < dlg.frames

            frame_clipped = False
            dlg_frame_peak = 0.0

            for c in range(ach):
                av = amb.channels[c][frame]
                av_ducked = av * g
                if abs(av) > amb_peak[bucket]:
                    amb_peak[bucket] = abs(av)

                if amb_on:
                    amb_buf.append(encode_int16(av_ducked))

                if mix_on:
                    dv = _dialogue_value(dlg, j, c, dvalid)
                    mv = av_ducked + dv
                    if abs(mv) > mix_peak:
                        mix_peak = abs(mv)
                    if mv > 1.0 or mv < -1.0:
                        clip_channel_samples += 1
                        frame_clipped = True
                    mix_buf.append(encode_int16(mv))

            if dvalid:
                for c in range(dlg.nchannels):
                    v = abs(dlg.channels[c][j])
                    if v > dlg_frame_peak:
                        dlg_frame_peak = v
            if dlg_frame_peak > dlg_peak[bucket]:
                dlg_peak[bucket] = dlg_frame_peak

            if (frame + 1) % CHUNK_FRAMES == 0:
                if amb_on:
                    if sys.byteorder != "little":
                        amb_buf.byteswap()
                    writers["ambient"].writeframes(amb_buf.tobytes())
                    amb_buf = array.array("h")
                if mix_on:
                    if sys.byteorder != "little":
                        mix_buf.byteswap()
                    writers["mix"].writeframes(mix_buf.tobytes())
                    mix_buf = array.array("h")

            if frame_clipped:
                clip_frames += 1

        # 收尾剩余块
        if amb_on and amb_buf:
            if sys.byteorder != "little":
                amb_buf.byteswap()
            writers["ambient"].writeframes(amb_buf.tobytes())
        if mix_on and mix_buf:
            if sys.byteorder != "little":
                mix_buf.byteswap()
            writers["mix"].writeframes(mix_buf.tobytes())
    finally:
        for w in writers.values():
            w.close()

    gain_curve = [
        auto.gain_at(int((b + 0.5) * n / CHART_BUCKETS)) for b in range(CHART_BUCKETS)
    ]
    chart = {
        "ambient_peaks": amb_peak,
        "dialogue_peaks": dlg_peak,
        "gain": gain_curve,
    }

    # ---- 报告 ----
    trigger_intervals = []
    for i, (a, b) in enumerate(gate.gate_intervals):
        onset = gate.speech_onsets[i] if i < len(gate.speech_onsets) else None
        trigger_intervals.append(
            {
                "index": i,
                "start_sec": a / sr,
                "end_sec": b / sr,
                "duration_sec": (b - a) / sr,
                "start_sample": a,
                "end_sample": b,
                "speech_onset_sec": (onset / sr) if onset is not None else None,
                "speech_onset_sample": onset,
            }
        )

    report: Dict[str, Any] = {
        "tool": "duckmix",
        "version": __version__,
        "name": name,
        "created_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "coordinate_system": (
            "输出文件时间轴，单位秒，0=底声 WAV 起点；采样率与底声一致。"
            "对白第 j 样本位于输出第 j+dialogue_offset_samples 样本。"
        ),
        "inputs": {
            "dialogue": {
                "path": str(dialogue_path),
                "sr": dlg.sr,
                "nchannels": dlg.nchannels,
                "frames": dlg.frames,
                "duration_sec": dlg.frames / dlg.sr,
            },
            "ambient": {
                "path": str(ambient_path),
                "sr": amb.sr,
                "nchannels": amb.nchannels,
                "frames": amb.frames,
                "duration_sec": amb.frames / amb.sr,
            },
        },
        "output": {"sr": sr, "nchannels": ach, "frames": n, "duration_sec": n / sr},
        "options": {
            "dialogue_offset_sec": dialogue_offset_sec,
            "dialogue_offset_samples": off_samples,
            "enter_db": enter_db,
            "exit_db": exit_db,
            "enter_confirm_sec": enter_confirm_sec,
            "hold_sec": hold_sec,
            "analysis_block_ms": analysis_block_ms,
            "duck_db": duck_db,
            "duck_gain": duck_gain,
            "duck_time_sec": duck_time_sec,
            "release_time_sec": release_time_sec,
            "mode": mode,
            "protect_input_sec": protect_input,
            "protect_merged_sec": protect_merged_sec,
        },
        "trigger_intervals": trigger_intervals,
        "gain_events": auto.gain_events(),
        "clipping": {
            "output": "mix" if mix_on else None,
            "affected_channel_samples": clip_channel_samples if mix_on else 0,
            "affected_frames": clip_frames if mix_on else 0,
            "mix_peak_linear": mix_peak if mix_on else None,
            "handling": "超过 [-1,1] 的混音样本在写 16-bit PCM 前饱和到 ±32767/±32768，"
            "不做整数回绕",
        },
        "outputs": {
            "ambient": str(amb_path_out) if amb_on else None,
            "mix": str(mix_path_out) if mix_on else None,
            "review": str(review_path),
            "report_json": str(report_path),
            "triggers_csv": str(triggers_csv),
            "gain_csv": str(gain_csv),
            "summary_txt": str(out_dir / "summary.txt"),
        },
    }

    with open(report_path, "w", encoding="utf-8") as fh:
        json.dump(report, fh, ensure_ascii=False, indent=2)

    with open(triggers_csv, "w", encoding="utf-8", newline="") as fh:
        wcsv = csv.writer(fh)
        wcsv.writerow(
            [
                "index", "start_sec", "end_sec", "duration_sec",
                "start_sample", "end_sample", "speech_onset_sec",
            ]
        )
        for t in trigger_intervals:
            wcsv.writerow(
                [
                    t["index"], f"{t['start_sec']:.6f}", f"{t['end_sec']:.6f}",
                    f"{t['duration_sec']:.6f}", t["start_sample"], t["end_sample"],
                    "" if t["speech_onset_sec"] is None else f"{t['speech_onset_sec']:.6f}",
                ]
            )

    with open(gain_csv, "w", encoding="utf-8", newline="") as fh:
        wcsv = csv.writer(fh)
        wcsv.writerow(
            ["index", "kind", "start_sec", "end_sec", "duration_sec",
             "start_gain", "end_gain"]
        )
        for e in report["gain_events"]:
            wcsv.writerow(
                [
                    e["index"], e["kind"], f"{e['start_sec']:.6f}",
                    f"{e['end_sec']:.6f}", f"{e['duration_sec']:.6f}",
                    f"{e['start_gain']:.9f}", f"{e['end_gain']:.9f}",
                ]
            )

    write_review_html(review_path, report, chart, title=title or name)

    with open(report["outputs"]["summary_txt"], "w", encoding="utf-8") as fh:
        fh.write(summary_text(report) + "\n")

    return RunResult(report=report, automation=auto, chart=chart)
