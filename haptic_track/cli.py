"""命令行入口：

    python3 -m haptic_track generate --audio a.wav --markers m.csv --outdir out
    python3 -m haptic_track demo --outdir demo_out
"""

from __future__ import annotations

import argparse
import sys
import wave
from pathlib import Path

from .pipeline import PipelineParams, run_pipeline
from .synth import (
    DEMO_DURATION_S,
    DEMO_SR,
    write_demo_inputs,
)


def add_tuning_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--channel", default="0",
                        help="选定声道：0 基序号，或 left/right（默认 0）")
    parser.add_argument("--low-min-hz", type=float, default=25.0,
                        help="低频范围下限 Hz（默认 25）")
    parser.add_argument("--low-max-hz", type=float, default=120.0,
                        help="低频范围上限 Hz（默认 120，需低于奈奎斯特）")
    parser.add_argument("--update-rate", type=float, default=100.0,
                        help="控制更新率 Hz，固定取点间隔（默认 100，即 10ms/点）")
    parser.add_argument("--window-ms", type=float, default=40.0,
                        help="每点低频 RMS 分析窗长 ms（默认 40）")
    parser.add_argument("--gate", type=float, default=0.05,
                        help="RMS 触发门限（归一化幅值，默认 0.05）")
    parser.add_argument("--full", type=float, default=0.60,
                        help="RMS 映射到强度 1 的满幅点（默认 0.60）")
    parser.add_argument("--curve", type=float, default=1.0,
                        help="强度 gamma 曲线（默认 1.0 线性）")
    parser.add_argument("--trigger-threshold", type=float, default=0.20,
                        help="判定触发/音频证据的强度门限（默认 0.20）")
    parser.add_argument("--attack-ms", type=float, default=60.0,
                        help="渐强（上升 slew）时间 ms（默认 60，0=立即）")
    parser.add_argument("--release-ms", type=float, default=180.0,
                        help="回落（下降 slew）时间 ms（默认 180，0=立即）")
    parser.add_argument("--strong-threshold", type=float, default=0.70,
                        help="计入“持续强低频”的强度门限（默认 0.70）")
    parser.add_argument("--max-hold-ms", type=float, default=900.0,
                        help="持续强低频超过该时长即进入停顿 ms（默认 900）")
    parser.add_argument("--pause-ms", type=float, default=700.0,
                        help="停顿时长 ms，结束后可重新触发（默认 700）")
    parser.add_argument("--preview-carrier-hz", type=float, default=100.0,
                        help="预览模拟音轨载波频率 Hz（默认 100）")
    parser.add_argument("--preview-gain", type=float, default=0.75,
                        help="预览音轨载波增益（默认 0.75）")
    parser.add_argument("--no-preview", action="store_true",
                        help="不生成 preview.wav")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="haptic_track",
        description="PCM WAV + 毫秒标记表 -> 触觉振动控制轨（CSV + 预览 WAV + 报告）",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    g = sub.add_parser("generate", help="从真实音频与标记表生成控制轨")
    g.add_argument("--audio", required=True, help="输入 PCM WAV 路径")
    g.add_argument("--markers", default=None,
                   help="毫秒标记表 CSV（可选；含 pulse/forbid 行）")
    g.add_argument("--outdir", default="haptic_output", help="输出目录（默认 haptic_output）")
    add_tuning_args(g)

    d = sub.add_parser("demo", help="生成内置合成演示（高频点击+连续/断续低音+禁止区+手工脉冲）并跑全流程")
    d.add_argument("--outdir", default="haptic_demo_output", help="输出目录（默认 haptic_demo_output）")
    d.add_argument("--sr", type=int, default=DEMO_SR, help="演示采样率（默认 44100）")
    d.add_argument("--duration", type=float, default=DEMO_DURATION_S, help="演示时长秒（默认 10）")
    add_tuning_args(d)
    # demo 用更贴合合成信号的塑形参数
    d.set_defaults(attack_ms=50.0, release_ms=150.0)

    return parser


def _params_from_args(args: argparse.Namespace, audio: str, markers: str | None,
                      outdir: str) -> PipelineParams:
    return PipelineParams(
        audio_path=audio,
        outdir=outdir,
        markers_path=markers,
        channel=args.channel,
        low_min_hz=args.low_min_hz,
        low_max_hz=args.low_max_hz,
        update_rate=args.update_rate,
        window_ms=args.window_ms,
        gate=args.gate,
        full=args.full,
        curve=args.curve,
        trigger_threshold=args.trigger_threshold,
        attack_ms=args.attack_ms,
        release_ms=args.release_ms,
        strong_threshold=args.strong_threshold,
        max_hold_ms=args.max_hold_ms,
        pause_ms=args.pause_ms,
        preview_carrier_hz=args.preview_carrier_hz,
        preview_gain=args.preview_gain,
        make_preview=not args.no_preview,
    )


def print_summary(rep: dict) -> None:
    print("=" * 72)
    print("haptic_track 完成")
    print("=" * 72)
    print(f"控制帧 {rep['counts']['control_frames']}  |  "
          f"手工脉冲 {rep['counts']['pulses']}  |  禁止区 {rep['counts']['forbidden_zones']}  |  "
          f"停顿周期 {rep['counts']['duty_cycles']}  |  时间表行 {rep['counts']['timeline_rows']}")
    print(f"控制值 max={rep['control_stats']['max']:.3f} mean={rep['control_stats']['mean']:.3f}")
    print("-" * 72)
    print("手工脉冲来源：")
    for m in rep["manual_pulses"]:
        print(f"  [{m['classification']:>22}] {m['label']}  "
              f"@{m['time_ms']:g}ms 帧{m['start_frame']} 采样{m['start_sample']}")
    print("-" * 72)
    print("禁止区间：")
    for z in rep["forbidden_zones"]:
        print(f"  {z['label']} [{z['start_ms']:g},{z['end_ms']:g})ms  "
              f"帧 {z['start_frame']}..{z['end_frame']}  "
              f"采样 {z['start_sample']}..{z['end_sample']}  "
              f"压制音频帧 {z['suppressed_audio_frames']}")
    print("-" * 72)
    print("停顿周期：")
    for i, c in enumerate(rep["duty_cycles"], 1):
        print(f"  pause#{i} 开始 @{c['start_ms']:g}ms 帧{c['start_frame']} "
              f"采样{c['start_sample']} -> 结束 @{c['end_ms']:g}ms 帧{c['end_frame']} "
              f"采样{c['end_sample']}")
    print("-" * 72)
    for key in ("control_csv", "timeline_csv", "preview_wav", "report_md"):
        v = rep["outputs"].get(key)
        if v:
            print(f"  {key}: {v}")
    if rep["warnings"]:
        print("警告：")
        for w in rep["warnings"]:
            print(f"  ! {w}")
    print("=" * 72)


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    try:
        if args.command == "generate":
            params = _params_from_args(args, args.audio, args.markers, args.outdir)
            rep = run_pipeline(params)
        elif args.command == "demo":
            audio_path, markers_path = write_demo_inputs(
                args.outdir, sr=args.sr, duration_s=args.duration
            )
            print(f"已生成演示输入：{audio_path}")
            print(f"已生成标记表：{markers_path}")
            params = _params_from_args(args, str(audio_path), str(markers_path), args.outdir)
            rep = run_pipeline(params)
        else:  # pragma: no cover
            parser.error(f"未知命令: {args.command}")
            return 2
    except (ValueError, FileNotFoundError, wave.Error, OSError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 1

    print_summary(rep)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
