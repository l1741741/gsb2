"""命令行入口。

示例：
  python -m freeze_check scan 视频.mp4 -o 报告目录
  python -m freeze_check scan ./素材 --recursive --config 配置.json
  python -m freeze_check make-tests ./测试视频
  python -m freeze_check selftest ./自测
"""

from __future__ import annotations

import argparse
import datetime as _dt
import os
import sys

from .config import ScanConfig, load_config
from .detector import scan_video
from .errors import ConfigError, FreezeCheckError
from .pipeline import discover_videos, make_contact_sheets, write_json_report
from .report import write_csv_report, write_html_report


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="freeze_check",
        description="展播片静止/卡顿批量核查工具（基于本机 ffmpeg，纯 Python 标准库）",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    scan = sub.add_parser("scan", help="扫描一个或多个视频并输出报告")
    scan.add_argument("inputs", nargs="+", help="MP4 等视频文件或包含视频的目录")
    scan.add_argument("-o", "--output", default="freeze_report",
                      help="报告输出目录（默认 freeze_report）")
    scan.add_argument("-c", "--config", help="JSON 配置文件")
    scan.add_argument("-r", "--recursive", action="store_true",
                      help="递归扫描子目录")
    scan.add_argument("--tolerance", type=float,
                      help="画面差异容忍值 MAD（覆盖配置，0~255，默认 2.0）")
    scan.add_argument("--min-duration", type=float,
                      help="最短可疑时长秒数（覆盖配置，默认 0.5）")
    scan.add_argument("--analysis-width", type=int,
                      help="差异分析画面宽度（默认 96）")
    scan.add_argument("--region",
                      help="检查区域 x0,y0,x1,y1，归一化(0~1)或像素，"
                           "例如 --region 0.2,0.2,0.8,0.8（覆盖配置）")
    scan.add_argument("--no-sheets", action="store_true",
                      help="只出数据报告，不生成三联核对图")

    tests = sub.add_parser("make-tests", help="生成覆盖各类场景的测试视频")
    tests.add_argument("output_dir", help="测试视频输出目录")
    tests.add_argument("--width", type=int, default=176)
    tests.add_argument("--height", type=int, default=144)

    selftest = sub.add_parser("selftest",
                              help="生成测试视频并自动验证检测结果是否符合预期")
    selftest.add_argument("workdir", help="自测工作目录（视频与报告都放这里）")
    return parser


def _apply_overrides(cfg: ScanConfig, args: argparse.Namespace) -> ScanConfig:
    if getattr(args, "tolerance", None) is not None:
        cfg.tolerance = args.tolerance
        if not 0 <= cfg.tolerance <= 255:
            raise ConfigError("tolerance 必须在 0~255 之间")
    if getattr(args, "min_duration", None) is not None:
        cfg.min_duration = args.min_duration
        if cfg.min_duration < 0:
            raise ConfigError("min-duration 不能为负")
    if getattr(args, "analysis_width", None) is not None:
        cfg.analysis_width = args.analysis_width
    if getattr(args, "region", None):
        from .config import _parse_region
        cfg.region, cfg.region_is_normalized = _parse_region(args.region)
    return cfg


def cmd_scan(args: argparse.Namespace) -> int:
    cfg = _apply_overrides(load_config(args.config), args)
    try:
        videos = discover_videos(args.inputs, args.recursive)
    except FileNotFoundError as exc:
        print(f"[错误] {exc}", file=sys.stderr)
        return 2
    if not videos:
        print("[警告] 没有找到可检查的视频文件", file=sys.stderr)
        return 2

    os.makedirs(args.output, exist_ok=True)
    sheet_dir = os.path.join(args.output, "contact_sheets")
    results = []
    for idx, path in enumerate(videos, 1):
        print(f"[{idx}/{len(videos)}] {path}", flush=True)
        result = scan_video(path, cfg)
        if result.error:
            print(f"    失败：{result.error}", file=sys.stderr, flush=True)
        else:
            print(
                f"    {result.width}x{result.height} "
                f"{'VFR' if result.is_vfr else 'CFR'} "
                f"{result.frame_count} 帧，候选 {len(result.candidates)} 段",
                flush=True,
            )
            if not args.no_sheets and result.candidates:
                n = make_contact_sheets(result, cfg, sheet_dir)
                print(f"    核对图 {n} 张 → {sheet_dir}", flush=True)
        results.append(result)

    json_path = os.path.join(args.output, "report.json")
    csv_path = os.path.join(args.output, "report.csv")
    html_path = os.path.join(args.output, "report.html")
    write_json_report(results, cfg, json_path)
    write_csv_report(results, csv_path)
    generated = _dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    write_html_report(results, cfg, generated, html_path)

    failed = sum(1 for r in results if r.error)
    cands = sum(len(r.candidates) for r in results)
    print("\n==== 汇总 ====")
    print(f"视频 {len(results)} 个，失败 {failed} 个，候选静止段 {cands} 段")
    print(f"HTML 报告：{html_path}")
    print(f"CSV 报告： {csv_path}")
    print(f"JSON 报告：{json_path}")
    return 0


def cmd_make_tests(args: argparse.Namespace) -> int:
    from .test_videos import generate_all
    paths = generate_all(args.output_dir, args.width, args.height)
    print("已生成测试视频：")
    for key, path in paths.items():
        print(f"  {key:24s} {path}")
    return 0


def cmd_selftest(args: argparse.Namespace) -> int:
    from .test_videos import generate_all
    from .selftest import run_selftest
    video_dir = os.path.join(args.workdir, "videos")
    os.makedirs(video_dir, exist_ok=True)
    paths = generate_all(video_dir)
    ok = run_selftest(paths, args.workdir)
    return 0 if ok else 1


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "scan":
            return cmd_scan(args)
        if args.command == "make-tests":
            return cmd_make_tests(args)
        if args.command == "selftest":
            return cmd_selftest(args)
    except FreezeCheckError as exc:
        print(f"[错误] {exc}", file=sys.stderr)
        return 2
    parser.error(f"未知命令 {args.command}")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
