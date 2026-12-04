"""命令行入口: proof 补边校样、mksample 生成测试样例。"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from .geometry import add_trap
from .plate_io import (
    InputValidationError,
    load_binary_png,
    load_optional_mask,
    require_same_shape,
    save_binary_png,
)
from .render import build_preview, parse_hex_color, save_preview
from .samples import generate_sample

DEFAULT_COLOR_A = "#008C95"   # 青
DEFAULT_COLOR_B = "#B5179E"   # 品红


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="proof2c",
        description="两色二值分色版补边(trapping)本地校样工具",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("proof", help="读取两张色版做补边并输出校样")
    p.add_argument("plate_a", help="色版 A 的二值 PNG(黑=着墨)")
    p.add_argument("plate_b", help="色版 B 的二值 PNG(黑=着墨)")
    p.add_argument(
        "--mask", help="可选保护蒙版 PNG(黑=受保护, 该区域禁止新增着墨)"
    )
    p.add_argument(
        "--target", choices=("A", "B"), required=True,
        help="选择哪一张色版做补边(向另一色版方向扩边)",
    )
    p.add_argument("--width", type=int, required=True,
                   help="补边像素宽度(非负整数)")
    p.add_argument("--color-a", default=DEFAULT_COLOR_A,
                   help=f"色版 A 预览颜色, 默认 {DEFAULT_COLOR_A}")
    p.add_argument("--color-b", default=DEFAULT_COLOR_B,
                   help=f"色版 B 预览颜色, 默认 {DEFAULT_COLOR_B}")
    p.add_argument("--order", choices=("A-B", "B-A"), default="A-B",
                   help="套印次序, A-B 表示 A 在下 B 在上, 默认 A-B")
    p.add_argument("--dx", type=int, default=None,
                   help="两版共用的水平套印偏移(像素), 正=向右, 可负")
    p.add_argument("--dy", type=int, default=None,
                   help="两版共用的垂直套印偏移(像素), 正=向下, 可负")
    p.add_argument("--dx-a", type=int, default=0,
                   help="色版 A 单独的水平偏移, 与 --dx 叠加")
    p.add_argument("--dy-a", type=int, default=0,
                   help="色版 A 单独的垂直偏移, 与 --dy 叠加")
    p.add_argument("--dx-b", type=int, default=0,
                   help="色版 B 单独的水平偏移, 与 --dx 叠加")
    p.add_argument("--dy-b", type=int, default=0,
                   help="色版 B 单独的垂直偏移, 与 --dy 叠加")
    p.add_argument("--outdir", default="proof_output",
                   help="输出目录, 默认 proof_output")

    s = sub.add_parser("mksample", help="生成内置测试样例(相邻色边/细白缝/保护内孔)")
    s.add_argument("--outdir", default="examples/sample_input",
                   help="样例输出目录, 默认 examples/sample_input")
    return parser


def run_proof(args: argparse.Namespace) -> int:
    try:
        plate_a = load_binary_png(args.plate_a, "色版A")
        plate_b = load_binary_png(args.plate_b, "色版B")
        mask = load_optional_mask(args.mask)
        shapes = {"色版A": plate_a, "色版B": plate_b}
        if mask is not None:
            shapes["保护蒙版"] = mask
        require_same_shape(shapes)
        try:
            color_a = parse_hex_color(args.color_a)
            color_b = parse_hex_color(args.color_b)
        except ValueError as exc:
            raise InputValidationError(str(exc)) from exc
        if args.width < 0:
            raise InputValidationError("补边宽度必须是非负整数像素")
    except InputValidationError as exc:
        print(f"输入错误: {exc}", file=sys.stderr)
        return 2

    if args.target == "A":
        target, neighbor, target_role = plate_a, plate_b, "A"
    else:
        target, neighbor, target_role = plate_b, plate_a, "B"

    trapped, new_ink = add_trap(target, neighbor, args.width, mask)
    if args.target == "A":
        trapped_a, trapped_b = trapped, plate_b
    else:
        trapped_a, trapped_b = plate_a, trapped

    outdir = Path(args.outdir)
    save_binary_png(outdir / "plate_a_trapped.png", trapped_a)
    save_binary_png(outdir / "plate_b_trapped.png", trapped_b)
    save_binary_png(outdir / "new_ink.png", new_ink)

    common_dx = args.dx or 0
    common_dy = args.dy or 0
    shift_a = (common_dx + args.dx_a, common_dy + args.dy_a)
    shift_b = (common_dx + args.dx_b, common_dy + args.dy_b)

    preview = build_preview(
        plate_a, plate_b, trapped_a, trapped_b, new_ink,
        color_a, color_b, args.order, shift_a, shift_b,
        target_role, args.width,
    )
    save_preview(preview, outdir / "preview_compare.png")

    total_new = int(new_ink.sum())
    print(f"补边完成: 对色版 {target_role} 扩边 {args.width}px, "
          f"新增着墨 {total_new} 像素")
    print(f"输出目录: {outdir.resolve()}")
    print("  - plate_a_trapped.png / plate_b_trapped.png 补边后两版")
    print("  - new_ink.png                 新增着墨位置图(黑=新增)")
    print("  - preview_compare.png         原色版 vs 补边 并排校样")
    return 0


def run_mksample(args: argparse.Namespace) -> int:
    outdir = Path(args.outdir)
    paths = generate_sample(outdir)
    print("样例已生成:")
    for role, path in paths.items():
        print(f"  {role}: {path}")
    print("样例包含: 相邻色边主接缝、3px 细白缝、被保护内孔、")
    print("单像素相接尖角、两版重叠区; 建议用 --width 2 --dx ±3 验证。")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    if args.command == "proof":
        return run_proof(args)
    if args.command == "mksample":
        return run_mksample(args)
    parser.error(f"未知子命令 {args.command}")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
