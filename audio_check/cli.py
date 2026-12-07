"""离线校验命令行入口。

用法::

    python -m audio_check check MASTER.wAV MANIFEST.csv [-o OUTDIR] [选项]
    python -m audio_check make-fixtures OUTDIR

退出码：0 正常且无可疑窗口；2 输入/表错误；3 校验完成但存在可疑区段。
"""

from __future__ import annotations

import argparse
import os
import sys

from .diagnose import compute_windows, diagnose, merge_regions
from .errors import CheckerError
from .manifest import parse_manifest
from .mix import build_remix
from .report import render_report, write_window_csv
from .synth import generate_fixtures
from .wavio import write_float_wav


def _cmd_check(args: argparse.Namespace) -> int:
    specs = parse_manifest(args.manifest)
    result = build_remix(args.master, specs)

    windows = compute_windows(
        result,
        window_sec=args.window_sec,
        silence_db=args.silence_db,
        abs_peak=args.abs_peak,
        rel_db=args.rel_db,
    )
    regions = merge_regions(windows)
    max_lag = max(1, round(args.max_lag_ms * result.sample_rate / 1000.0))
    findings = diagnose(
        result, windows, regions,
        max_lag_samples=max_lag,
        silence_db=args.silence_db,
        r_thresh=args.r_thresh,
    )

    os.makedirs(args.outdir, exist_ok=True)
    mix_path = os.path.join(args.outdir, "remix_float.wav")
    diff_path = os.path.join(args.outdir, "diff_float.wav")
    csv_path = os.path.join(args.outdir, "windows.csv")
    report_path = os.path.join(args.outdir, "report.txt")

    # float 原样落盘：不先各自限幅再相减。
    write_float_wav(mix_path, result.sample_rate, result.mix)
    write_float_wav(diff_path, result.sample_rate, result.diff)
    write_window_csv(csv_path, result, windows)
    report = render_report(
        result, windows, regions, findings,
        master_path=os.path.abspath(args.master),
        manifest_path=os.path.abspath(args.manifest),
        mix_wav=mix_path, diff_wav=diff_path,
        window_sec=args.window_sec, silence_db=args.silence_db,
        abs_peak=args.abs_peak, rel_db=args.rel_db,
    )
    with open(report_path, "w", encoding="utf-8") as fh:
        fh.write(report)
    print(report, end="")
    print(f"窗口明细: {csv_path}")
    return 3 if regions else 0


def _cmd_fixtures(args: argparse.Namespace) -> int:
    masters = generate_fixtures(args.outdir)
    print(f"夹具已生成于 {os.path.abspath(args.outdir)}")
    print(f"交接表: {os.path.join(args.outdir, 'manifest.csv')}")
    for variant, path in masters.items():
        print(f"  {variant:<7} -> {path}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="audio_check",
        description="分轨重混与母带抵消离线校验（纯标准库）",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_check = sub.add_parser("check", help="执行重混抵消校验")
    p_check.add_argument("master", help="立体声母带 PCM WAV")
    p_check.add_argument("manifest", help="分轨交接表 CSV")
    p_check.add_argument("-o", "--outdir", default="audio_check_out",
                         help="输出目录（默认 audio_check_out）")
    p_check.add_argument("--window-sec", type=float, default=0.1,
                         help="统计窗口长度秒数（默认 0.1）")
    p_check.add_argument("--silence-db", type=float, default=-60.0,
                         help="母带静音门限 dBFS（默认 -60）")
    p_check.add_argument("--abs-peak", type=float, default=2.0e-4,
                         help="残差绝对峰值可疑门限，线性值（默认 2e-4，"
                              "约 -74 dBFS）")
    p_check.add_argument("--rel-db", type=float, default=-40.0,
                         help="母带有声时残差/母带 RMS 比门限 dB（默认 -40）")
    p_check.add_argument("--max-lag-ms", type=float, default=50.0,
                         help="错位诊断的最大滞后搜索范围 ms（默认 50）")
    p_check.add_argument("--r-thresh", type=float, default=0.9,
                         help="反相/错位相关性证据门限（默认 0.9）")
    p_check.set_defaults(func=_cmd_check)

    p_fix = sub.add_parser("make-fixtures", help="生成合成测试夹具")
    p_fix.add_argument("outdir", help="夹具输出目录")
    p_fix.set_defaults(func=_cmd_fixtures)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except CheckerError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
