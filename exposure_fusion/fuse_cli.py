"""命令行入口：双曝光 PNG 融合。

示例：
  python -m exposure_fusion.fuse_cli \
      --a shot_long.png --exposure-a 1.0 \
      --b shot_short.png --exposure-b 0.25 \
      --reference A --out-dir output/

  python -m exposure_fusion.fuse_cli --make-test-images testdata/
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

import numpy as np

from . import testimages
from .fusion import FusionConfig, fuse, save_fused
from .imaging import InputError, check_pair, load_png
from .report import build_reports, render_overlay, render_region_map


def _parse_exposure(text: str, flag: str) -> float:
    try:
        value = float(text)
    except (TypeError, ValueError):
        raise InputError(f"{flag} 曝光时间无法解析为数字：{text!r}")
    if not np.isfinite(value) or value <= 0:
        raise InputError(f"{flag} 曝光时间必须为正数，当前为 {text!r}")
    return value


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="exposure_fusion",
        description="固定机位双曝光 PNG 本地融合工具（输出成品、区域图与核对报告）",
    )
    p.add_argument("--a", dest="path_a", help="图 A 的 PNG 路径")
    p.add_argument("--b", dest="path_b", help="图 B 的 PNG 路径")
    p.add_argument("--exposure-a", help="图 A 曝光时间（与 B 同单位）")
    p.add_argument("--exposure-b", help="图 B 曝光时间（与 A 同单位）")
    p.add_argument(
        "--reference",
        choices=["A", "B"],
        help="移动区域以哪张为参考（移动物体保留该图中的位置）",
    )
    p.add_argument("--out-dir", default="fusion_output", help="输出目录")
    p.add_argument(
        "--make-test-images",
        metavar="DIR",
        help="生成含亮暗阶梯和换位彩块的合成测试图后退出",
    )
    p.add_argument("--diff-threshold", type=float, default=0.06,
                   help="运动检测的辐照度差异阈值（默认 0.06）")
    p.add_argument("--min-component-area", type=int, default=64,
                   help="运动连通域最小面积，小于该值视为噪点（默认 64）")
    p.add_argument("--motion-dilate-radius", type=int, default=6)
    p.add_argument("--motion-feather-radius", type=int, default=5)
    p.add_argument("--unreliable-min-area", type=int, default=64)
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    if args.make_test_images:
        truth = testimages.generate(args.make_test_images)
        print("已生成测试图：")
        for tag, path in truth["files"].items():
            print(f"  {tag}: {path}")
        print(f"  真值: {Path(args.make_test_images) / 'truth.json'}")
        return 0

    missing = [
        name
        for name, val in (
            ("--a", args.path_a),
            ("--b", args.path_b),
            ("--exposure-a", args.exposure_a),
            ("--exposure-b", args.exposure_b),
            ("--reference", args.reference),
        )
        if not val
    ]
    if missing:
        print(f"参数缺项：{', '.join(missing)}。使用 -h 查看完整参数。", file=sys.stderr)
        return 2

    try:
        t_a = _parse_exposure(args.exposure_a, "--exposure-a")
        t_b = _parse_exposure(args.exposure_b, "--exposure-b")
        img_a = load_png(args.path_a, t_a, "A")
        img_b = load_png(args.path_b, t_b, "B")
        check_pair(img_a, img_b)
    except InputError as exc:
        print(f"输入错误：{exc}", file=sys.stderr)
        return 2

    cfg = FusionConfig(
        diff_threshold=args.diff_threshold,
        min_component_area=args.min_component_area,
        motion_dilate_radius=args.motion_dilate_radius,
        motion_feather_radius=args.motion_feather_radius,
        unreliable_min_area=args.unreliable_min_area,
    )
    result = fuse(img_a, img_b, args.reference, cfg)

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    fused_path = out_dir / "fused.png"
    region_path = out_dir / "regions.png"
    overlay_path = out_dir / "overlay.png"

    save_fused(result, str(fused_path))
    render_region_map(result, str(region_path))
    ref_u8 = img_a.rgb_u8 if args.reference == "A" else img_b.rgb_u8
    render_overlay(result, ref_u8, str(overlay_path))
    summary = build_reports(
        result,
        ref_u8,
        out_dir,
        path_a=args.path_a,
        path_b=args.path_b,
        fused_filename=fused_path.name,
        region_map_filename=region_path.name,
        overlay_filename=overlay_path.name,
    )

    print(f"融合完成（参考图 {args.reference}）：")
    print(f"  成品图:   {fused_path}")
    print(f"  区域图:   {region_path}")
    print(f"  叠加图:   {overlay_path}")
    print(f"  JSON报告: {out_dir / 'report.json'}")
    print(f"  HTML报告: {out_dir / 'report.html'}")
    af = summary["area_fraction"]
    print(
        "  面积占比: "
        f"移动 {af['motion']:.2%}｜无可靠高光 {af['unreliable_highlight']:.2%}"
        f"｜无可靠暗部 {af['unreliable_shadow']:.2%}"
    )
    print(f"  区域数量: {len(summary['regions'])}（详见报告，按区域列出位置与所用源图）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
