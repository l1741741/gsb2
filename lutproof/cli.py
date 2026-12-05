"""lutproof 命令行：本地 3D LUT 校样工具。

用法示例（在仓库根目录）：

    python3 -m lutproof.cli assets                      # 生成内置表/色卡/样图
    python3 -m lutproof.cli info assets/luts/identity.cube
    python3 -m lutproof.cli apply assets/samples/still-gradient-16.png \\
        --lut assets/luts/identity.cube --depth 16 -o out.png --probe 192,128
    python3 -m lutproof.cli compare assets/samples/product-transparent-16.png \\
        --lut assets/luts/warm-tint-17.cube --lut assets/luts/rb-swap-2.cube \\
        --at 128,140 --at 97,140 --sheet compare.png -o graded.png --report r.json
    python3 -m lutproof.cli probe assets/cards/boundary-card-8.png \\
        --lut assets/luts/warm-bias-2.cube --at 0,0
    python3 -m lutproof.cli selftest
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import List, Optional, Sequence, Tuple

from . import DEFAULT_OOR_MODE, OOR_MODES, __version__
from .compare import build_comparison_sheet
from .fixtures import write_assets
from .interp import InterpError
from .lut import LUTError
from .pipeline import PointProbe, process_image, load_chain
from .pngcodec import PNGError, read_png

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_ASSETS = REPO_ROOT / "assets"


# ---------------------------------------------------------------------------
# 辅助
# ---------------------------------------------------------------------------

def parse_xy(text: str) -> Tuple[int, int]:
    parts = text.replace("，", ",").split(",")
    if len(parts) != 2:
        raise argparse.ArgumentTypeError(f"坐标格式应为 X,Y，收到 {text!r}")
    try:
        x, y = int(parts[0].strip()), int(parts[1].strip())
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"坐标必须是整数: {text!r}") from exc
    if x < 0 or y < 0:
        raise argparse.ArgumentTypeError(f"坐标不能为负: {text!r}")
    return x, y


def add_transform_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--lut", dest="luts", action="append", default=[],
                   metavar="LUT.cube", required=True,
                   help="三维 .cube 表；可重复传入，按命令行顺序串接（先传先做）")
    p.add_argument("--mode", choices=OOR_MODES, default=DEFAULT_OOR_MODE,
                   help="超出 LUT 输入范围的处理：clamp 夹到最外层(默认) / "
                        "mirror 三角反射 / repeat 周期重复")
    p.add_argument("--depth", type=int, choices=(8, 16), default=None,
                   help="输出 PNG 位深；默认与输入一致。处理全程 float64，仅此步量化")


def _parse_probe_args(values: Optional[Sequence[str]]) -> List[Tuple[int, int]]:
    return [parse_xy(v) for v in (values or [])]


def format_probe(p: PointProbe) -> str:
    lines: List[str] = []
    codes = p.input_codes
    in_str = "(" + ", ".join(str(v) for v in codes[:3])
    if len(codes) == 4:
        in_str += f", alpha={codes[3]}"
    in_str += ")"
    lines.append(f"● 像素坐标 ({p.x}, {p.y})｜输入 {p.input_depth} 位原始码值 {in_str}")
    for i, tr in enumerate(p.traces, start=1):
        lut_info = tr["lut"]
        lines.append(
            f"  ├─ 表{i}: {lut_info['title'] or lut_info['source'] or lut_info['size']} "
            f"[N={lut_info['size']}, 越界处理={tr['mode']}]"
        )
        for co in tr["coordinates"]:
            oor = f"  ⚠越界({co['oor_side']})" if co["oor_side"] else ""
            lines.append(
                f"  │    {co['channel']}: 归一化输入={co['value_in']:.9f}  "
                f"格坐标 u_raw={co['lattice_u_raw']:.9f}{oor}\n"
                f"  │        → 实际落点 u={co['lattice_u_used']:.9f}  "
                f"下格索引 i0={co['lower_index']}  向上权重 f={co['frac_to_upper']:.9f}"
            )
        cell = tr["grid_lower_indices"]
        w = tr["interp_weights"]
        lines.append(
            f"  │    格单元下角索引 (ir0,ig0,ib0)=({cell[0]},{cell[1]},{cell[2]})  "
            f"权重 (fr,fg,fb)=({w[0]:.6f},{w[1]:.6f},{w[2]:.6f})"
        )
        vo = tr["value_out_float"]
        lines.append(
            f"  │    三线性插值输出 float64 = "
            f"({vo[0]:.12g}, {vo[1]:.12g}, {vo[2]:.12g})"
            + ("   〔该像素在本表越界〕" if tr["oor_pixel"] else "")
        )
    out = f"({p.final_rgb_codes[0]}, {p.final_rgb_codes[1]}, {p.final_rgb_codes[2]}"
    if p.final_alpha_code is not None:
        out += f", alpha={p.final_alpha_code}"
    out += ")"
    lines.append(f"  └─ 末端量化为 {p.out_depth} 位输出码值 {out}")
    return "\n".join(lines)


def print_stage_stats(result) -> None:
    print("串接顺序与越界统计（处理中不量化）：")
    for i, (lut, st) in enumerate(zip(result.luts, result.stage_stats), start=1):
        src = Path(lut.source).name if lut.source else "(内存表)"
        oor = st["oor"]
        detail = " ".join(
            f"{c} 低{oor[c]['low']}/高{oor[c]['high']}" for c in ("R", "G", "B")
        )
        print(
            f"  表{i} {src} [{lut.title or ''}] N={st['size']} mode={st['mode']} "
            f"像素={st['pixels']} 越界像素={st['oor_pixels']} "
            f"越界通道次数={st['oor_channel_hits']}（{detail}）"
        )


# ---------------------------------------------------------------------------
# 子命令
# ---------------------------------------------------------------------------

def cmd_info(args: argparse.Namespace) -> int:
    for path in args.luts:
        lut = load_chain([path])[0]
        print(lut.summary())
        if lut.notes:
            for n in lut.notes:
                print(f"  注: {n}")
        print()
    return 0


def _build_result(args: argparse.Namespace, probe_coords: Sequence[Tuple[int, int]]):
    img = read_png(args.input)
    luts = load_chain(args.luts)
    result = process_image(
        img, luts, mode=args.mode, out_depth=args.depth,
        probe_coords=probe_coords,
    )
    return result


def cmd_apply(args: argparse.Namespace) -> int:
    probe_coords = _parse_probe_args(args.probe)
    result = _build_result(args, probe_coords)
    out_path = Path(args.output)
    from .pngcodec import write_png
    write_png(
        out_path, result.src.width, result.src.height,
        result.out_depth, result.out_color_type, result.out_pixels,
    )
    result.output_path = out_path
    print(f"已写出结果 PNG: {out_path} "
          f"({result.src.width}x{result.src.height}, {result.out_depth}bit, "
          f"{'RGBA' if result.out_color_type == 6 else 'RGB'})")
    print_stage_stats(result)
    for p in result.probes:
        print()
        print(format_probe(p))
    if args.report:
        rp = result.write_report(args.report)
        print(f"\n已写出 JSON 报告: {rp}")
    if args.sheet:
        canvas, _layout = build_comparison_sheet(result, bg=args.bg, zoom=args.zoom,
                                                marker_coords=probe_coords or None)
        canvas.write_png(args.sheet)
        print(f"已写出同坐标比较图: {args.sheet}")
    return 0


def cmd_compare(args: argparse.Namespace) -> int:
    coords = _parse_probe_args(args.at)
    result = _build_result(args, coords)
    if args.output:
        from .pngcodec import write_png
        out_path = Path(args.output)
        write_png(
            out_path, result.src.width, result.src.height,
            result.out_depth, result.out_color_type, result.out_pixels,
        )
        result.output_path = out_path
        print(f"已写出分级结果 PNG: {out_path}")
    if args.report:
        rp = result.write_report(args.report)
        print(f"已写出 JSON 报告: {rp}")
    canvas, layout = build_comparison_sheet(
        result, bg=args.bg, zoom=args.zoom,
        marker_coords=coords or None,
        sheet_title=args.title,
    )
    sheet_path = Path(args.sheet)
    sheet_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.write_png(sheet_path)
    print(f"已写出同坐标比较图: {sheet_path} ({canvas.width}x{canvas.height})")
    print_stage_stats(result)
    for p in result.probes:
        print()
        print(format_probe(p))
    if not coords:
        print("\n提示: 用 --at X,Y 可在比较图上标记并核对指定像素（可重复）。")
    return 0


def cmd_probe(args: argparse.Namespace) -> int:
    coords = _parse_probe_args(args.at)
    if not coords:
        raise ValueError("probe 需要至少一个 --at X,Y")
    img = read_png(args.input)
    luts = load_chain(args.luts)
    from .pipeline import probe_image_point
    probes = [probe_image_point(img, luts, x, y, mode=args.mode,
                                out_depth=args.depth) for x, y in coords]
    if args.json:
        print(json.dumps({
            "tool": "lutproof",
            "version": __version__,
            "convention": (
                "sRGB 编码码值域；归一化 8bit /255、16bit /65535；"
                "float64 串接与插值；输出按指定位深量化；alpha 直通。"
            ),
            "input": {"path": img.source, "width": img.width, "height": img.height,
                      "bit_depth": img.bit_depth, "color_type": img.color_type},
            "chain": [{"path": p, "title": lut.title} for p, lut in zip(args.luts, luts)],
            "probes": [p.to_dict() for p in probes],
        }, ensure_ascii=False, indent=2))
        return 0
    print(f"输入: {img.source} ({img.width}x{img.height}, {img.bit_depth}bit, "
          f"{'RGBA' if img.color_type == 6 else 'RGB'})")
    for p in probes:
        print()
        print(format_probe(p))
    return 0


def cmd_assets(args: argparse.Namespace) -> int:
    root = Path(args.dir) if args.dir else DEFAULT_ASSETS
    paths = write_assets(root)
    print(f"已在 {root} 生成可重建校样资产：")
    for key, p in sorted(paths.items()):
        print(f"  {key:16s} {p}")
    print("\n建议先运行: python3 -m lutproof.cli selftest")
    return 0


def cmd_selftest(args: argparse.Namespace) -> int:
    from .selftest import run_selftest
    return run_selftest(keep_dir=args.keep)


# ---------------------------------------------------------------------------
# 解析器与入口
# ---------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="lutproof",
        description="本地 Python 3D LUT 校样工具：导入 .cube 颜色格与输入范围，"
                    "处理 8/16 位 RGB/RGBA PNG，串接两张表，出同坐标比较图与像素读数。"
                    "零第三方依赖（仅标准库）。",
        epilog="颜色空间约定见 lutproof/__init__.py 与 lutproof/README.md："
               "PNG 按 sRGB 编码码值、LUT 同一归一化编码域、float64 处理、末端量化、alpha 直通。",
    )
    parser.add_argument("--version", action="version", version=f"lutproof {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    p_info = sub.add_parser("info", help="打印 LUT 格尺寸、输入范围与输出范围")
    p_info.add_argument("luts", nargs="+", metavar="LUT.cube")
    p_info.set_defaults(func=cmd_info)

    p_apply = sub.add_parser("apply", help="对 PNG 应用一张或串接两张 LUT，写出结果 PNG")
    p_apply.add_argument("input", help="输入 PNG（8/16 位 RGB/RGBA）")
    p_apply.add_argument("-o", "--output", required=True, help="输出 PNG 路径")
    add_transform_args(p_apply)
    p_apply.add_argument("--probe", action="append", default=[], metavar="X,Y",
                          help="核对并打印该像素（可重复）")
    p_apply.add_argument("--report", metavar="JSON", help="把完整报告写入 JSON")
    p_apply.add_argument("--sheet", metavar="PNG", help="同时生成原图/结果同坐标比较图")
    p_apply.add_argument("--bg", choices=("checker", "white", "black", "gray"),
                         default="checker", help="比较图透明区域底色（默认棋盘）")
    p_apply.add_argument("--zoom", type=int, default=1, help="比较图面板整数放大倍数")
    p_apply.set_defaults(func=cmd_apply)

    p_cmp = sub.add_parser("compare", help="生成原图与结果的同坐标比较图")
    p_cmp.add_argument("input", help="输入 PNG")
    p_cmp.add_argument("--sheet", required=True, metavar="PNG", help="比较图输出路径")
    p_cmp.add_argument("-o", "--output", metavar="PNG", help="同时写出分级结果 PNG")
    add_transform_args(p_cmp)
    p_cmp.add_argument("--at", action="append", default=[], metavar="X,Y",
                       help="标记并核对的像素坐标（可重复）")
    p_cmp.add_argument("--bg", choices=("checker", "white", "black", "gray"),
                       default="checker", help="透明区域合成底色（默认棋盘）")
    p_cmp.add_argument("--zoom", type=int, default=1, help="面板整数放大倍数")
    p_cmp.add_argument("--title", default=None, help="比较图标题")
    p_cmp.add_argument("--report", metavar="JSON", help="把完整报告写入 JSON")
    p_cmp.set_defaults(func=cmd_compare)

    p_probe = sub.add_parser("probe", help="只核对指定像素的原值/格位置/输出值")
    p_probe.add_argument("input", help="输入 PNG")
    add_transform_args(p_probe)
    p_probe.add_argument("--at", action="append", default=[], metavar="X,Y",
                         help="像素坐标 X,Y（可重复）")
    p_probe.add_argument("--json", action="store_true", help="以 JSON 输出完整轨迹")
    p_probe.set_defaults(func=cmd_probe)

    p_assets = sub.add_parser("assets", help="生成内置恒等表/偏色表/边界色卡/样图")
    p_assets.add_argument("dir", nargs="?", default=None, help="资产目录（默认仓库 assets/）")
    p_assets.set_defaults(func=cmd_assets)

    p_test = sub.add_parser("selftest", help="运行内置数值与透明度核对（退出码 0=全部通过）")
    p_test.add_argument("--keep", metavar="DIR", default=None,
                        help="保留临时产物到指定目录以便检查")
    p_test.set_defaults(func=cmd_selftest)

    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except (PNGError, LUTError, InterpError, ValueError, OSError) as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
