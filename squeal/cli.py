"""命令行入口。

子命令:

- ``scan``        对一个 WAV 做窄带声纹检查,输出区间表,可选导出报告与短样
- ``make-sample`` 生成带标注的合成样例(含配套参考文件)
- ``version``     打印版本

源文件始终以只读方式打开;所有写出动作只落在用户指定的报告/短样目录。
"""

from __future__ import annotations

import argparse
import os
import sys

from . import __version__
from .detect import DetectConfig, run_detection
from .refs import collect_refs
from .report import (
    export_clips,
    format_text_table,
    write_json_report,
    write_manifest_csv,
)
from .synth import demo_reference_text, write_demo_wav
from .wavio import WavFormatError, load_wav


def _add_gate_args(p: argparse.ArgumentParser) -> None:
    g = p.add_argument_group("检出门限(均可改)")
    g.add_argument("--strength-db", type=float, default=14.0,
                   help="相对邻近频带的强度门限 dB(默认 14)")
    g.add_argument("--abs-dbfs", type=float, default=-60.0,
                   help="绝对电平门限 dBFS(默认 -60)")
    g.add_argument("--max-gap", type=float, default=0.12,
                   help="允许合并的最长间断秒数(默认 0.12)")
    g.add_argument("--min-duration", type=float, default=0.2,
                   help="最短持续时间秒数(默认 0.2;孤立尖峰不受此限,始终列出)")
    g.add_argument("--freq-tol", type=float, default=0.05,
                   help="跨窗续接的频率相对容差(默认 0.05)")
    g.add_argument("--min-freq", type=float, default=200.0,
                   help="分析频率下限 Hz(默认 200)")
    g.add_argument("--max-freq", type=float, default=None,
                   help="分析频率上限 Hz(默认奈奎斯特)")
    g.add_argument("--nfft", type=int, default=4096, help="FFT 窗长(默认 4096)")
    g.add_argument("--hop", type=int, default=1024, help="窗移采样数(默认 1024)")
    g.add_argument("--keep-submin", action="store_true",
                   help="保留不达最短时长的非尖峰段(默认丢弃)")
    g.add_argument("--ref", action="append", default=[], metavar="START:END:MIN:MAX[:NOTE]",
                   help="乐器试音参考区间,可重复")
    g.add_argument("--ref-file", action="append", default=[],
                   help="参考区间文本文件,可重复")


def _config_from_args(args: argparse.Namespace) -> DetectConfig:
    return DetectConfig(
        nfft=args.nfft,
        hop=args.hop,
        min_freq=args.min_freq,
        max_freq=args.max_freq,
        strength_db=args.strength_db,
        abs_dbfs=args.abs_dbfs,
        max_gap=args.max_gap,
        min_duration=args.min_duration,
        freq_tol=args.freq_tol,
        keep_submin=args.keep_submin,
    )


def cmd_scan(args: argparse.Namespace) -> int:
    cfg = _config_from_args(args)
    try:
        cfg.validate()
        wav = load_wav(args.wav)
        references = collect_refs(args.ref, args.ref_file)
    except (WavFormatError, ValueError, OSError) as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 2

    signals = [wav.mono_float(ch) for ch in range(wav.n_channels)]
    _tracks, events = run_detection(signals, wav.sample_rate, cfg, references)

    if not events:
        print("未检出超过门限的窄带持续声纹。")
    else:
        print(format_text_table(events, wav.sample_rate))
        print(f"\n共 {len(events)} 个事件"
              f"(priority=建议优先回听,ambiguous=仍有歧义,需结合短样判断)。")

    clip_rows = None
    pad = args.pad
    if args.export_dir:
        clip_rows = export_clips(wav, events, args.export_dir, pad)
        manifest = os.path.join(args.export_dir, "clips_manifest.csv")
        write_manifest_csv(manifest, clip_rows, wav.sample_rate)
        print(f"已导出 {len(clip_rows)} 个短样与清单: {manifest}")

    if args.report_dir:
        os.makedirs(args.report_dir, exist_ok=True)
        json_path = os.path.join(args.report_dir, "report.json")
        write_json_report(
            json_path, wav, cfg, references, events, clip_rows,
            pad if args.export_dir else None,
        )
        print(f"JSON 报告: {json_path}")
        if clip_rows is None:
            csv_path = os.path.join(args.report_dir, "events.csv")
            # 无短样时仍给一份只含事件/声道的清单(边界列填事件本身)。
            standalone = [
                {
                    "event_id": ev.event_id,
                    "clip_file": "",
                    "verdict": ev.verdict,
                    "labels": "|".join(ev.labels),
                    "clip_start_sample": ev.start_sample,
                    "clip_end_sample": ev.end_sample,
                    "clip_start_time": ev.start_sample / wav.sample_rate,
                    "clip_end_time": ev.end_sample / wav.sample_rate,
                    "pad_seconds": 0.0,
                    "channels": _channel_view(ev),
                }
                for ev in events
            ]
            write_manifest_csv(csv_path, standalone, wav.sample_rate)
            print(f"区间清单: {csv_path}")
    return 0


def _channel_view(ev):
    # 复用 report 里的行结构,延迟导入避免循环。
    from .report import _channel_rows

    return _channel_rows(ev, ev.channels()[0].sample_rate if ev.channels() else 1)


def cmd_make_sample(args: argparse.Namespace) -> int:
    if args.rate not in (44100, 48000):
        print("错误: 样例采样率仅支持 44100/48000", file=sys.stderr)
        return 2
    out_dir = os.path.dirname(os.path.abspath(args.out))
    os.makedirs(out_dir, exist_ok=True)
    truth = write_demo_wav(args.out, args.rate)
    ref_path = os.path.splitext(args.out)[0] + "_refs.txt"
    with open(ref_path, "w", encoding="utf-8") as fh:
        fh.write(demo_reference_text())

    print(f"样例 WAV: {args.out} ({args.rate} Hz, 立体声, 16 bit)")
    print(f"参考区间: {ref_path}")
    print("内置已知答案(验收用):")
    for gt in truth:
        ch = "/".join("LR"[c] for c in gt.channels)
        print(f"  - {gt.name:<24} {gt.start:6.2f}-{gt.end:6.2f}s "
              f"[{ch}] {gt.freq_min:7.0f}-{gt.freq_max:<7.0f}Hz "
              f"标签={','.join(gt.expect_labels)}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="squeal-check",
        description="排练录音窄带尖声/啸叫检查: 给出值得回听的区间表与短样(只读源文件)。",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_scan = sub.add_parser("scan", help="检查一个 WAV")
    p_scan.add_argument("wav", help="输入 16 位 PCM WAV(单/双声道,44.1k/48k)")
    _add_gate_args(p_scan)
    p_scan.add_argument("--report-dir", help="写出 JSON/CSV 报告的目录")
    p_scan.add_argument("--export-dir", help="导出试听短样的目录")
    p_scan.add_argument("--pad", type=float, default=0.3,
                        help="短样前后留量秒数(默认 0.3,靠近首尾自动收在源文件内)")
    p_scan.set_defaults(func=cmd_scan)

    p_demo = sub.add_parser("make-sample", help="生成带标注的合成样例")
    p_demo.add_argument("out", help="输出 WAV 路径")
    p_demo.add_argument("--rate", type=int, default=48000, choices=(44100, 48000))
    p_demo.set_defaults(func=cmd_make_sample)

    p_ver = sub.add_parser("version", help="打印版本")
    p_ver.set_defaults(func=lambda _a: (print(__version__), 0)[1])
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)
