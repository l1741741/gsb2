"""命令行入口：

python -m bayer_repair repair   ...   # 修补坏点
python -m bayer_repair generate ...   # 生成合成图样
python -m bayer_repair inspect  ...   # 只生成报告不写图（dry-run 核对坐标）
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from .bayer import PATTERNS
from .io_utils import (
    read_defect_csv,
    read_png16,
    write_png16,
    write_report_csv,
    write_unprocessed_csv,
)
from .preview import build_preview, save_preview
from .repair import (
    DEFAULT_EDGE_THRESHOLD_FRAC,
    DEFAULT_MAX_RING,
    DEFAULT_MIN_REFERENCES,
    repair_defects,
)
from .samplegen import generate_sample


def _add_common_repair_args(p: argparse.ArgumentParser) -> None:
    p.add_argument(
        "--pattern",
        required=True,
        choices=PATTERNS,
        help="裁片左上角对应的 Bayer 排列（真实色位由起点奇偶共同决定）",
    )
    p.add_argument(
        "--origin",
        default="0,0",
        help="裁片左上角在原传感器上的 row,col，允许奇数，默认 0,0",
    )
    p.add_argument(
        "--frame",
        choices=("sensor", "crop"),
        default="sensor",
        help="坏点表坐标所在坐标系，默认 sensor（原传感器坐标）",
    )
    p.add_argument(
        "--max-ring",
        type=int,
        default=DEFAULT_MAX_RING,
        help=f"同色晶格搜索环数（1环=2像素），默认 {DEFAULT_MAX_RING}",
    )
    p.add_argument(
        "--min-references",
        type=int,
        default=DEFAULT_MIN_REFERENCES,
        help=f"充足参考的同色位数下限，默认 {DEFAULT_MIN_REFERENCES}",
    )
    p.add_argument(
        "--edge-threshold",
        type=float,
        default=DEFAULT_EDGE_THRESHOLD_FRAC,
        help="方向轴跨差阈值（占满量程比例），默认 0.04",
    )
    p.add_argument(
        "--max-value",
        type=int,
        default=None,
        help="满量程 DN，默认取图像 dtype 最大值（uint16=65535）",
    )


def _parse_origin(text: str) -> tuple[int, int]:
    try:
        r_text, c_text = text.split(",")
        origin = (int(r_text), int(c_text))
    except ValueError as exc:
        raise argparse.ArgumentTypeError(
            f"--origin 需形如 row,col，得到 {text!r}"
        ) from exc
    if origin[0] < 0 or origin[1] < 0:
        raise argparse.ArgumentTypeError("--origin 坐标不能为负")
    return origin


def _cmd_repair(args: argparse.Namespace) -> int:
    origin = _parse_origin(args.origin)
    image = read_png16(args.input)
    points, _ = read_defect_csv(args.defects, frame=args.frame, crop_origin=origin)

    result = repair_defects(
        image,
        points,
        pattern=args.pattern,
        crop_origin=origin,
        max_ring=args.max_ring,
        min_references=args.min_references,
        edge_threshold_frac=args.edge_threshold,
        max_value=args.max_value,
    )

    n_repair = sum(r.status == "repaired" for r in result.records)
    n_un = len(result.unprocessed)
    n_out = sum(r.status == "out_of_crop" for r in result.records)

    if not args.dry_run:
        write_png16(args.output, result.image)
    write_report_csv(args.report, result.records)
    write_unprocessed_csv(args.unprocessed, result.records)

    if args.preview and not args.dry_run:
        preview = build_preview(
            image, result.image, result.records, args.pattern, origin
        )
        save_preview(args.preview, preview)

    print(f"输入坏点坐标 {len(result.records)} 个（去重后）")
    print(f"  已修补            : {n_repair}")
    print(f"  保留/未处理       : {n_un}（清单 {args.unprocessed}）")
    print(f"  其中裁片外坐标    : {n_out}")
    print(f"逐点报告: {args.report}")
    if not args.dry_run:
        print(f"16 位结果: {args.output}")
        if args.preview:
            print(f"对照预览: {args.preview}")
    else:
        print("dry-run：未写出图像与预览")
    # 未处理点属于正常分支（工具的设计行为），仅在全部失败时返回非零。
    return 0 if result.records else 2


def _cmd_generate(args: argparse.Namespace) -> int:
    paths = generate_sample(args.outdir, pattern=args.pattern, seed=args.seed)
    print(f"合成图样已写入 {Path(args.outdir).resolve()}")
    for key, path in paths.items():
        print(f"  {key:24s} {path}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="bayer_repair",
        description="Bayer 去马赛克前坏点离线修补（仅用同色位参考，边缘感知）",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    pr = sub.add_parser("repair", help="按坏点坐标表修补一张 16 位灰度裁片")
    pr.add_argument("input", help="输入 16 位灰度 PNG")
    pr.add_argument("defects", help="坏点坐标 CSV（含 row/col 列）")
    pr.add_argument("-o", "--output", required=True, help="输出 16 位 PNG")
    pr.add_argument("--report", required=True, help="逐点处置报告 CSV")
    pr.add_argument(
        "--unprocessed", required=True, help="未处理清单 CSV（保留原值的点）"
    )
    pr.add_argument("--preview", help="可选：三栏对照预览 PNG 路径")
    pr.add_argument("--dry-run", action="store_true", help="只出报告，不写结果图/预览")
    _add_common_repair_args(pr)
    pr.set_defaults(func=_cmd_repair)

    pg = sub.add_parser("generate", help="生成带斜边/近饱和/边缘坏点的合成图样")
    pg.add_argument("outdir", help="图样输出目录")
    pg.add_argument("--pattern", default="RGGB", choices=PATTERNS)
    pg.add_argument("--seed", type=int, default=48307)
    pg.set_defaults(func=_cmd_generate)

    pi = sub.add_parser("inspect", help="dry-run 修补，只核对坐标与参考充分性")
    pi.add_argument("input")
    pi.add_argument("defects")
    pi.add_argument("--report", required=True)
    pi.add_argument("--unprocessed", required=True)
    pi.add_argument(
        "--preview", default=None, help="dry-run 下忽略，仅为参数兼容而保留"
    )
    pi.add_argument(
        "-o", "--output", default=None, help="dry-run 下忽略，仅为参数兼容而保留"
    )
    pi.add_argument("--dry-run", action="store_true", default=True)
    _add_common_repair_args(pi)
    pi.set_defaults(func=_cmd_repair)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
