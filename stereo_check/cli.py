"""命令行入口: python -m stereo_check <inspect|make-samples> ...

退出码:
  0 成功(含"待人工确认"这类非阻断结论)
  1 参数/用法错误
  2 视频布局/解码失败(LayoutError)
  3 画面测不出来(MeasurementError)
  4 结论置信度不足, 需人工确认
  5 运行环境错误(ffmpeg 缺失等)
"""

from __future__ import annotations

import argparse
import os
import sys

from .errors import LayoutError, MeasurementError
from .ffmpeg_io import read_frame_eyes
from .make_samples import generate_all
from .pipeline import export_proof, inspect_frame
from .regions import load_region_file
from .report import format_json_report, format_text_report


def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="stereo_check",
        description="离线立体左右并排(SbS)视频查验: 对应点、竖向偏差、眼序诊断",
    )
    sub = p.add_subparsers(dest="command", required=True)

    ins = sub.add_parser("inspect", help="查验指定帧并导出校样")
    ins.add_argument("video", help="本地固定帧率左右并排视频")
    ins.add_argument("--frame", type=int, default=0,
                     help="帧号(解码顺序, 从 0 计), 默认 0")
    ins.add_argument("--compressed", action="store_true",
                     help="输入为横向压缩并排, 配合 --mono-width 还原")
    ins.add_argument("--mono-width", type=int, default=0,
                     help="压缩模式下单眼原始宽度(还原尺度)")
    ins.add_argument("--regions", help="区域/用户点/视差符号 JSON 文件")
    ins.add_argument("--proof-png", help="校样 PNG 输出路径")
    ins.add_argument("--csv", dest="csv_path", help="逐点 CSV 输出路径")
    ins.add_argument("--analysis-width", type=int, default=None,
                     help="分析用单眼宽度(内部缩小加速, 报告仍按还原尺度)")
    ins.add_argument("--win", type=int, default=9, help="NCC 模板边长(奇数)")
    ins.add_argument("--max-disp", type=int, default=60,
                     help="水平搜索半径(还原尺度像素)")
    ins.add_argument("--max-dy", type=int, default=20,
                     help="竖向搜索半径(还原尺度像素)")
    ins.add_argument("--json", action="store_true",
                     help="输出机器可读 JSON 而非文本报告")

    gen = sub.add_parser("make-samples", help="生成两段合成样片与区域文件")
    gen.add_argument("out_dir", help="样片输出目录")
    return p


def _run_inspect(args: argparse.Namespace) -> int:
    if args.win % 2 == 0 or args.win < 3:
        raise LayoutError("--win 必须是不小于 3 的奇数")
    if args.compressed and args.mono_width <= 0:
        raise LayoutError("压缩并排模式必须提供正的 --mono-width")
    if args.analysis_width is not None and args.analysis_width < 16:
        raise LayoutError("--analysis-width 过小(至少 16)")
    if not os.path.isfile(args.video):
        raise FileNotFoundError(f"输入视频不存在: {args.video}")

    spec = load_region_file(args.regions) if args.regions else None
    result = inspect_frame(
        args.video, args.frame,
        mono_width=args.mono_width,
        compressed=args.compressed,
        spec=spec,
        analysis_width=args.analysis_width,
        win=args.win, max_disp=args.max_disp, max_dy=args.max_dy,
    )

    if args.proof_png or args.csv_path:
        # 校样使用还原尺度原始帧, 重新精确取同一帧(验证帧号可往返)。
        _, left_full, right_full = read_frame_eyes(
            args.video, args.frame,
            mono_width=result.mono_width,
            compressed=args.compressed,
        )
        png = args.proof_png or os.path.splitext(
            args.csv_path or "proof.csv")[0] + ".png"
        csvp = args.csv_path or os.path.splitext(png)[0] + ".csv"
        export_proof(result, left_full, right_full, png, csvp,
                     result.spec)

    print(format_json_report(result) if args.json
          else format_text_report(result))
    if args.proof_png:
        print(f"\n校样已导出: {args.proof_png}")
    if args.csv_path:
        print(f"逐点 CSV  : {args.csv_path}")

    needs_manual = (
        (result.eye_order and result.eye_order.verdict == "manual")
        or (result.vertical and result.vertical.kind == "inconclusive")
    )
    return 4 if needs_manual else 0


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    try:
        if args.command == "make-samples":
            paths = generate_all(args.out_dir)
            for key, value in sorted(paths.items()):
                print(f"{key}: {value}")
            return 0
        if args.command == "inspect":
            return _run_inspect(args)
    except MeasurementError as exc:
        print(f"[测量失败] {exc}", file=sys.stderr)
        return 3
    except LayoutError as exc:
        print(f"[布局失败] {exc}", file=sys.stderr)
        return 2
    except FileNotFoundError as exc:
        # 输入视频/区域文件等用户给出的路径不存在。
        print(f"[用法错误] {exc}", file=sys.stderr)
        return 1
    except OSError as exc:  # ffmpeg/ffprobe 调用层面的运行环境问题
        print(f"[运行错误] {exc}", file=sys.stderr)
        return 5
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
