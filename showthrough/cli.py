"""Command-line entry point for the duplex show-through cleaner."""

from __future__ import annotations

import argparse
import sys

from . import clean, geometry, masks, pipeline, pngio


def build_parser():
    parser = argparse.ArgumentParser(
        prog="showthrough",
        description=(
            "离线清理薄纸档案双面扫描中的背面透字；输出保持正页尺寸与位深。"
        ),
    )
    parser.add_argument("--front", required=True, help="正面灰度 PNG (8/16 位)")
    parser.add_argument("--back", required=True, help="反面灰度 PNG (8/16 位)")
    parser.add_argument(
        "--flip",
        required=True,
        choices=geometry.FLIPS,
        help="翻页方向: none / horizontal / vertical / rotate180",
    )
    parser.add_argument("--controls", required=True, help="控制点 JSON")
    parser.add_argument("--annotations", required=True, help="标注 JSON")
    parser.add_argument("--out", required=True, help="输出目录")
    parser.add_argument(
        "--strength", type=float, default=1.0,
        help="透字强度倍数；1.0 为按校准区拟合，可试 0.5–1.5 (默认 1.0)",
    )
    parser.add_argument(
        "--dark-ink-margin", type=float, default=0.55,
        help="比纸底深于该比例、且超出透字模型的像素视为深色正面笔画，"
             "保留且不标存疑 (占满量程的比例, 默认 0.55)",
    )
    parser.add_argument(
        "--uncertain-margin", type=float, default=0.04,
        help="清理后仍比纸底深于该比例的像素标为存疑 (默认 0.04)",
    )
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        report = pipeline.run(
            front_path=args.front,
            back_path=args.back,
            flip=args.flip,
            controls_path=args.controls,
            annotations_path=args.annotations,
            out_dir=args.out,
            strength=args.strength,
            dark_ink_margin=args.dark_ink_margin,
            uncertain_margin=args.uncertain_margin,
        )
    except (pngio.PNGError, geometry.GeometryError, masks.MaskError,
            clean.CleanError, pipeline.PipelineError) as exc:
        print("错误: %s" % exc, file=sys.stderr)
        return 2
    pipeline.print_summary(report, sys.stdout)
    for warning in report.get("warnings", []):
        print("警告: %s" % warning, file=sys.stdout)
    if report["counts"]["uncovered"]:
        print(
            "提示: 有 %d 个像素映射越出背页纸边，已原样保留并标记为越界"
            % report["counts"]["uncovered"],
            file=sys.stdout,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
