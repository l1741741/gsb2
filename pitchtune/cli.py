"""pitchtune 命令行入口。

两个子命令：
  correct  对带标注 WAV 做局部校听，输出修正 WAV、逐时基频 CSV、段报告 JSON
  synth    生成自带的合成测试信号（噪声辅音 + 颤音长音 + 纯噪声对照段）

示例：
  python -m pitchtune synth --out-wav demo.wav --out-labels labels.csv
  python -m pitchtune correct demo.wav labels.csv \
      --out-wav demo_fixed.wav --pitch-csv pitch.csv --report-json report.json \
      --strength 0.8 --max-shift-cents 60 --f-min 80 --f-max 600
"""

from __future__ import annotations

import argparse
import csv
import json
import sys
from pathlib import Path

import numpy as np

from . import correction as corr_mod
from . import labels as label_mod
from . import pitch as pitch_mod
from . import shifter
from . import synth as synth_mod
from .wavio import read_wav, write_wav


def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="pitchtune",
        description="离线单声道局部校听：按采样号音符区间修正长音中心偏差，"
        "保留起始辅音、滑入与自然颤音。",
    )
    sub = p.add_subparsers(dest="command", required=True)

    c = sub.add_parser("correct", help="按标注生成局部修正试听 WAV")
    c.add_argument("wav", help="输入 16-bit PCM 单声道 WAV")
    c.add_argument("labels", help="音符区间标注 CSV（start,end,f0[,name]）")
    c.add_argument("--out-wav", required=True, help="修正后 WAV 输出路径")
    c.add_argument("--pitch-csv", default=None, help="逐时基频与置信信息 CSV")
    c.add_argument("--report-json", default=None, help="逐段修正报告 JSON")
    c.add_argument("--strength", type=float, default=1.0,
                   help="修正比例 0~1（默认 1.0，完全拉向目标）")
    c.add_argument("--max-shift-cents", type=float, default=50.0,
                   help="单帧最大位移，单位 cents（默认 50）")
    c.add_argument("--onset-ms", type=float, default=60.0,
                   help="起始滑入保护时长，权重线性渐入（默认 60ms）")
    c.add_argument("--f-min", type=float, default=60.0, help="基频搜索下限 Hz")
    c.add_argument("--f-max", type=float, default=1200.0, help="基频搜索上限 Hz")
    c.add_argument("--clarity", type=float, default=0.6,
                   help="MPM 清晰度门限 0~1（默认 0.6）")
    c.add_argument("--silence-db", type=float, default=-55.0,
                   help="无声门限 dBFS（默认 -55）")
    c.add_argument("--frame-ms", type=float, default=40.0)
    c.add_argument("--hop-ms", type=float, default=10.0)

    s = sub.add_parser("synth", help="生成合成测试信号与标注")
    s.add_argument("--out-wav", required=True)
    s.add_argument("--out-labels", required=True)
    s.add_argument("--sample-rate", type=int, default=48000)
    s.add_argument("--base-f0", type=float, default=220.0)
    s.add_argument("--drift-cents", type=float, default=-35.0)
    s.add_argument("--seed", type=int, default=48967)
    return p


def _write_pitch_csv(
    path: str | Path,
    track: pitch_mod.PitchTrack,
    contour: corr_mod.CorrectionContour,
) -> None:
    shift_by_frame = {}
    for seg in contour.segments:
        for row in seg.frame_log:
            shift_by_frame[row["frame"]] = row
    with open(path, "w", encoding="utf-8", newline="") as fh:
        writer = csv.writer(fh)
        writer.writerow([
            "frame", "center_sample", "time_s", "in_segment", "state",
            "f0_hz", "clarity", "rms", "octave_fixed",
            "slow_f0_hz", "applied_shift_cents", "correction_weight",
            "corrected_f0_hz",
        ])
        for f in track.frames:
            row = shift_by_frame.get(f.index)
            slow = row["slow_f0"] if row else 0.0
            shift = row["shift_cents"] if row else 0.0
            w = row["weight"] if row else 0.0
            corrected = f.f0 * 2.0 ** (shift / 1200.0) if f.f0 > 0 else 0.0
            writer.writerow([
                f.index, f.center, f"{f.time:.6f}", int(f.in_segment),
                f.state.value, f"{f.f0:.4f}", f"{f.clarity:.4f}",
                f"{f.rms:.6f}", int(f.octave_fixed),
                f"{slow:.4f}", f"{shift:.3f}", f"{w:.3f}",
                f"{corrected:.4f}",
            ])


def _write_report_json(
    path: str | Path,
    contour: corr_mod.CorrectionContour,
    track: pitch_mod.PitchTrack,
    n_samples: int,
    args: argparse.Namespace,
) -> None:
    state_counts = {}
    for f in track.frames:
        state_counts[f.state.value] = state_counts.get(f.state.value, 0) + 1
    report = {
        "input": str(args.wav),
        "labels": str(args.labels),
        "n_samples": n_samples,
        "sample_rate": track.sample_rate,
        "frame_size": track.frame_size,
        "hop": track.hop,
        "f_min_hz": track.f_min,
        "f_max_hz": track.f_max,
        "clarity_threshold": track.clarity_threshold,
        "silence_rms": track.silence_rms,
        "strength": args.strength,
        "max_shift_cents": args.max_shift_cents,
        "onset_ms": args.onset_ms,
        "frame_state_counts": state_counts,
        "segments": [
            {
                "index": s.index,
                "name": s.name,
                "start": s.start,
                "end": s.end,
                "target_f0_hz": s.target_f0,
                "center_before_hz": round(s.center_before, 4),
                "center_after_hz": round(s.center_after, 4),
                "center_delta_cents": round(s.center_delta_cents, 3),
                "max_shift_cents": round(s.max_shift_cents, 3),
                "max_shift_sample": s.max_shift_sample,
                "max_shift_time_s": round(s.max_shift_time, 4),
                "voiced_frames": s.n_voiced,
                "total_frames": s.n_frames,
                "unmodified_samples": s.unmodified_samples,
                "onset_protection_until_sample": s.onset_until,
                "unmodified_onset_samples": s.onset_samples,
                "unmodified_unvoiced_samples": s.unvoiced_samples,
                "unmodified_edge_fade_samples": s.edge_fade_samples,
            }
            for s in contour.segments
        ],
    }
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(report, fh, ensure_ascii=False, indent=2)


def run_correct(args: argparse.Namespace) -> int:
    if not (0.0 <= args.strength <= 1.0):
        print("错误：--strength 必须在 [0,1] 之间", file=sys.stderr)
        return 2
    if args.f_min <= 0 or args.f_max <= args.f_min:
        print("错误：需要 0 < --f-min < --f-max", file=sys.stderr)
        return 2

    # 先读 WAV（尽早拒绝立体声/非 16bit），再校验标注与边界
    samples, sr = read_wav(args.wav)
    n_total = samples.size
    note_labels = label_mod.load_labels(args.labels)  # 重叠检查在此完成
    label_mod.validate_bounds(note_labels, n_total)

    track = pitch_mod.track_pitch(
        samples, sr,
        segments=[(lab.start, lab.end) for lab in note_labels],
        f_min=args.f_min, f_max=args.f_max,
        frame_ms=args.frame_ms, hop_ms=args.hop_ms,
        clarity_threshold=args.clarity,
        silence_db=args.silence_db,
    )

    contour = corr_mod.build_correction(
        track, note_labels,
        strength=args.strength,
        max_shift_cents=args.max_shift_cents,
        onset_ms=args.onset_ms,
    )
    # 长度对齐（帧网格估计长度与文件实际长度的尾部差异）
    if contour.ratio.size < samples.size:
        pad = samples.size - contour.ratio.size
        contour.ratio = np.pad(contour.ratio, (0, pad), constant_values=1.0)
        contour.weight = np.pad(contour.weight, (0, pad))
        contour.active = np.pad(contour.active, (0, pad))
    elif contour.ratio.size > samples.size:
        contour.ratio = contour.ratio[:samples.size]
        contour.weight = contour.weight[:samples.size]
        contour.active = contour.active[:samples.size]

    fixed = shifter.apply_correction(
        samples, contour.active, contour.ratio, contour.weight,
        sample_rate=sr,
    )
    assert fixed.size == samples.size, "输出样本数必须与输入一致"
    write_wav(args.out_wav, fixed, sr)

    if args.pitch_csv:
        _write_pitch_csv(args.pitch_csv, track, contour)
    if args.report_json:
        _write_report_json(args.report_json, contour, track, samples.size, args)

    # 控制台摘要
    states = {}
    for f in track.frames:
        states[f.state.value] = states.get(f.state.value, 0) + 1
    print(f"输入 {args.wav}：{n_total} 采样 @ {sr} Hz；输出 {args.out_wav}（样本数相同）")
    print(
        "帧状态统计："
        f"无声 {states.get('silence', 0)}，"
        f"无可靠音高 {states.get('unvoiced', 0)}，"
        f"可修正 {states.get('voiced', 0)}，"
        f"区间外 {states.get('excluded', 0)}"
    )
    oct_hits = sum(1 for f in track.frames if f.octave_fixed)
    if oct_hits:
        print(f"八度保护纠正 {oct_hits} 个单帧倍频误判")
    for seg in contour.segments:
        print(seg.summary_line())
    print(
        "提示：未参与修正的部分为各段起始滑入区、无声/无可靠音高帧及标注区间外；"
        "可在 pitch CSV 中按 correction_weight=0 逐帧核对。"
    )
    return 0


def run_synth(args: argparse.Namespace) -> int:
    info = synth_mod.make_test_signal(
        args.out_wav, args.out_labels,
        sample_rate=args.sample_rate,
        base_f0=args.base_f0,
        drift_cents=args.drift_cents,
        seed=args.seed,
    )
    print("已生成合成测试信号：")
    print(f"  WAV   : {args.out_wav}（{info['total_samples']} 采样 @ {info['sample_rate']} Hz）")
    print(f"  标注  : {args.out_labels}")
    print(f"  噪声辅音段 {info['noise_consonant']}（区间外，原样保留）")
    print(f"  颤音长音段 {info['note']}，目标 {info['base_f0']} Hz，"
          f"中心偏低 {info['drift_cents']} cents，"
          f"颤音 {info['vibrato_rate']} Hz ±{info['vibrato_depth_cents']} cents")
    print(f"  纯噪声标注段 {info['noise_label']}（应判无声/无可靠音高，不修正）")
    return 0


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    try:
        if args.command == "correct":
            return run_correct(args)
        if args.command == "synth":
            return run_synth(args)
    except (label_mod.LabelOverlapError, label_mod.LabelFormatError,
            ValueError, FileNotFoundError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 2
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
