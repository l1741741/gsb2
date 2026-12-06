"""``python3 -m chordlab`` 命令行入口。

子命令：
  demo    生成自带合成键盘小样（WAV + manifest）
  analyze 分析 WAV，导出 CSV/JSON/HTML/切样
  verify  生成小样并按合成参数复核整条链路
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from typing import List, Optional

from . import __version__
from .dsp import FrameConfig
from .export import (
    copy_source_wav,
    export_cuts,
    write_frame_trace_json,
    write_intervals_csv,
    write_result_json,
)
from .notes import Tuning
from .report import write_report
from .segment import SegmentParams
from .synth import generate_demo
from .wavio import read_wav


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python3 -m chordlab",
        description="离线独奏键盘 WAV 和弦初标工具（纯标准库，无网络依赖）",
    )
    parser.add_argument("--version", action="version", version=f"chordlab {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    p_demo = sub.add_parser("demo", help="生成合成键盘小样与参数 manifest")
    p_demo.add_argument("--out", default="samples/demo_keyboard.wav", help="输出 WAV 路径")
    p_demo.add_argument("--manifest", default=None, help="manifest 路径（默认与 WAV 同名 .manifest.json）")
    p_demo.add_argument("--tune-cents", type=float, default=0.0, help="整体调音偏移（音分）")
    p_demo.add_argument("--a4", type=float, default=440.0, help="A4 参考频率（默认 440 Hz）")

    p_an = sub.add_parser("analyze", help="分析一个 16-bit PCM 单声道 WAV")
    p_an.add_argument("input", help="输入 WAV 路径")
    p_an.add_argument("--out", default=None, help="输出目录（默认 output/<文件名>/）")
    p_an.add_argument("--a4", type=float, default=440.0, help="A4 参考频率 Hz（默认 440）")
    p_an.add_argument("--tune-cents", type=float, default=0.0, help="整体调音偏移（音分，如 +8 表示整体偏高 8 音分）")
    p_an.add_argument("--min-stable-ms", type=float, default=450.0, help="最短稳定时间（毫秒，默认 450）")
    p_an.add_argument("--margin", type=float, default=0.08, help="候选分差门限（默认 0.08）")
    p_an.add_argument("--evidence-min", type=float, default=0.60, help="证据不足余弦分门限（默认 0.60）")
    p_an.add_argument("--silence-db", type=float, default=-48.0, help="静音门限 dBFS（默认 -48）")
    p_an.add_argument("--window-ms", type=float, default=190.0, help="分析窗长毫秒（默认 190）")
    p_an.add_argument("--hop-ms", type=float, default=47.0, help="帧跳毫秒（默认 47，约 75%% 重叠）")
    p_an.add_argument("--pad-ms", type=float, default=250.0, help="切样前后留量毫秒（默认 250）")
    p_an.add_argument("--no-cuts", action="store_true", help="不切分短 WAV")
    p_an.add_argument("--no-report", action="store_true", help="不生成 HTML 报告")
    p_an.add_argument("--no-copy-source", action="store_true", help="不把输入 WAV 复制为 out/source.wav")

    p_ver = sub.add_parser("verify", help="生成小样并自动复核（稳定段/转位低音/交接/单音/边界）")
    p_ver.add_argument("--workdir", default="output/verify", help="工作目录（默认 output/verify）")
    p_ver.add_argument("--tune-cents", type=float, default=0.0)
    return parser


def _cmd_demo(args: argparse.Namespace) -> int:
    manifest = generate_demo(args.out, args.manifest, tune_cents=args.tune_cents, a4=args.a4)
    print(f"[demo] 已生成小样: {os.path.abspath(args.out)}")
    print(f"[demo] 合成参数: {os.path.abspath(manifest.get('wav', '')) and os.path.splitext(args.out)[0]}.manifest.json")
    print(f"[demo] 时长 {manifest['total_s']:.1f}s / {manifest['sample_rate']}Hz / "
          f"音符 {len(manifest['notes'])} 个 / 期望区段 {len(manifest['sections'])} 组")
    for s in manifest["sections"]:
        bass = f"低音 {s['bass_name']}" if s["bass_name"] else "静音"
        print(f"  - {s['id']:16s} {s['title']}  [{bass}]")
    return 0


def _cmd_analyze(args: argparse.Namespace) -> int:
    from .analyze import analyze_file

    stem = os.path.splitext(os.path.basename(args.input))[0]
    out_dir = args.out or os.path.join("output", stem)
    os.makedirs(out_dir, exist_ok=True)

    tuning = Tuning(a4=args.a4, tune_cents=args.tune_cents)
    frame_cfg = FrameConfig(
        window_ms=args.window_ms,
        hop_ms=args.hop_ms,
        fund_floor_db=args.silence_db - 4.0,  # 基频门限随静音门限联动
    )
    seg_params = SegmentParams(
        min_stable_ms=args.min_stable_ms,
        margin=args.margin,
        evidence_min=args.evidence_min,
        silence_db=args.silence_db,
    )

    print(f"[analyze] 读取 {args.input}")
    result = analyze_file(args.input, tuning=tuning, frame_cfg=frame_cfg, seg_params=seg_params)
    meta = result["meta"]
    print(f"[analyze] {meta['sample_rate']}Hz / {meta['duration_s']:.2f}s / "
          f"{meta['frame']['n_frames']} 帧；有效 A4={meta['tuning']['a4_effective_hz']:.2f}Hz")

    csv_path = write_intervals_csv(os.path.join(out_dir, "intervals.csv"), result)
    json_path = write_result_json(os.path.join(out_dir, "intervals.json"), result)
    trace_path = write_frame_trace_json(os.path.join(out_dir, "frame_trace.json"), result)
    print(f"[analyze] 写出 {os.path.abspath(csv_path)}")
    print(f"[analyze] 写出 {os.path.abspath(json_path)}")
    print(f"[analyze] 写出 {os.path.abspath(trace_path)}")

    cut_manifest = None
    if not args.no_cuts:
        wav = read_wav(args.input)
        cut_manifest = export_cuts(wav, result, out_dir, pad_ms=args.pad_ms)
        print(f"[analyze] 切出 {len(cut_manifest)} 个试听 WAV -> {os.path.abspath(os.path.join(out_dir, 'cuts'))}")
        for c in cut_manifest:
            flag = ""
            if c["clamped_head"] or c["clamped_tail"]:
                flag = f"  [首尾夹取: head={c['clamped_head']} tail={c['clamped_tail']}]"
            print(f"           {c['interval_id']} {c['file']} "
                  f"实际采样 {c['actual_start_sample']}-{c['actual_end_sample']}{flag}")

    source_ref = None
    if not args.no_report:
        if not args.no_copy_source:
            source_ref = copy_source_wav(args.input, out_dir) or "source.wav"
        else:
            source_ref = os.path.relpath(os.path.abspath(args.input), os.path.abspath(out_dir))
        report_path = write_report(
            os.path.join(out_dir, "report.html"), result, {"cuts": cut_manifest}, source_ref=source_ref
        )
        print(f"[analyze] 报告 {os.path.abspath(report_path)}")

    _print_summary(result)
    return 0


def _print_summary(result: dict) -> None:
    counts = {}
    for iv in result["intervals"]:
        counts[iv["category"]] = counts.get(iv["category"], 0) + 1
    print("[analyze] 区间分组统计:")
    zh = {"chord": "稳定和弦", "ambiguous": "近似候选", "insufficient": "证据不足",
          "single": "单音", "silence": "静音"}
    for cat in ("chord", "ambiguous", "insufficient", "single", "silence"):
        if counts.get(cat):
            print(f"           {zh[cat]:6s} {counts[cat]}")
    print("[analyze] 主要区间:")
    for iv in result["intervals"]:
        if iv["category"] in ("chord", "ambiguous", "single") and iv["stable"]:
            print(f"           {iv['id']} {iv['start_s']:7.2f}-{iv['end_s']:7.2f}s "
                  f"{iv['primary_display']:<28s} 低音={iv['bass_note'] or '-':<5s} "
                  f"分={iv['top_score']:.3f} 差={iv['score_gap']:.3f} {iv['confidence']}")


def _cmd_verify(args: argparse.Namespace) -> int:
    from .verify import run_verification

    report = run_verification(args.workdir, tune_cents=args.tune_cents)
    print("\n[verify] 复核结果:")
    n_pass = 0
    for chk in report["checks"]:
        mark = "PASS" if chk["ok"] else "FAIL"
        if chk["ok"]:
            n_pass += 1
        print(f"  [{mark}] {chk['name']}: {chk['detail']}")
    print(f"\n[verify] {n_pass}/{len(report['checks'])} 项通过；产物目录 {os.path.abspath(args.workdir)}")
    if not report["all_passed"]:
        print("[verify] 存在未通过项，请查看上面的 FAIL 明细与 output/verify/analysis 报告。", file=sys.stderr)
        return 1
    print("[verify] 全部通过 ✅")
    return 0


def main(argv: Optional[List[str]] = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    if args.command == "demo":
        return _cmd_demo(args)
    if args.command == "analyze":
        return _cmd_analyze(args)
    if args.command == "verify":
        return _cmd_verify(args)
    parser.error(f"未知子命令: {args.command}")
    return 2


if __name__ == "__main__":
    sys.exit(main())
