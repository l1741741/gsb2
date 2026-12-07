"""inksep 命令行入口。

子命令:
  sample    生成可复现样张 (纸暗角 + 红蓝交叉 + 灰黑擦痕 + 反光过曝)
  separate  从 RGB PNG 分离红蓝笔迹, 输出两路遮罩 / 强度 / 存疑 / 校样
  inspect   按坐标查询任意像素的原始颜色、两路强度与存疑状态
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time

import numpy as np
from PIL import Image

from . import __version__
from .boxes import BoxError, parse_box, parse_point, validate_box
from .reference import estimate_ink, estimate_paper, reference_quality
from .render import build_report, write_all_outputs
from .sample import write_sample
from .unmixing import classify

TEMPLATE_PATH = os.path.join(os.path.dirname(__file__), "proof_template.html")


def load_rgb(path: str) -> np.ndarray:
    """读取 PNG 为 HxWx3 uint8; 带 alpha 时按白底合成, 并给出提示。"""
    img = Image.open(path)
    if img.mode == "RGBA":
        alpha = np.asarray(img.split()[-1], dtype=np.float32) / 255.0
        rgb = np.asarray(img.convert("RGB"), dtype=np.float32)
        rgb = rgb * alpha[..., None] + 255.0 * (1.0 - alpha[..., None])
        print("提示: 输入带透明通道, 已按白底合成后处理", file=sys.stderr)
        return rgb.astype(np.uint8)
    if img.mode != "RGB":
        img = img.convert("RGB")
    return np.asarray(img, dtype=np.uint8)


def _load_boxes(args, width, height):
    if args.boxes_json:
        with open(args.boxes_json, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        raw = data["boxes"] if "boxes" in data else data
        paper = [tuple(b) for b in raw["paper_boxes"]]
        red = tuple(raw["red_box"])
        blue = tuple(raw["blue_box"])
    else:
        if not args.paper_box or not args.red_box or not args.blue_box:
            raise SystemExit(
                "错误: 需要用 --boxes-json 给出参考框, 或同时提供 "
                "--paper-box (可多次) / --red-box / --blue-box"
            )
        paper = [parse_box(b) for b in args.paper_box]
        red = parse_box(args.red_box)
        blue = parse_box(args.blue_box)
    for b in paper:
        validate_box(b, width, height, "纸色")
    validate_box(red, width, height, "红墨")
    validate_box(blue, width, height, "蓝墨")
    return paper, red, blue


def _print_box_stats(paper_stats, red_stats, blue_stats) -> None:
    print("\n[ 参考框像素统计 (RGB, 0-255) ]")
    for i, st in enumerate(paper_stats):
        print(f"  纸框{i + 1}: n={st['n']} 均值={st['mean']} "
              f"中位={st['median']} 标准差={st['std']}")
    print(f"  红墨框: n={red_stats['n']} 均值={red_stats['mean']} "
          f"标准差={red_stats['std']}")
    print(f"  蓝墨框: n={blue_stats['n']} 均值={blue_stats['mean']} "
          f"标准差={blue_stats['std']}")


def cmd_sample(args) -> None:
    os.makedirs(args.out_dir, exist_ok=True)
    png = os.path.join(args.out_dir, "sample.png")
    js = os.path.join(args.out_dir, "sample_boxes.json")
    payload = write_sample(png, js, args.width, args.height, args.seed)
    print(f"已生成样张: {png} ({args.width}x{args.height}, seed={args.seed})")
    print(f"参考框与特征坐标: {js}")
    f = payload["features"]
    print("给定核验坐标:")
    print(f"  红蓝交叉点: {f['crossing']}")
    print(f"  灰黑擦痕中心: {f['smudge']['center']}")
    print(f"  反光过曝中心: {f['glare']['center']}")


def cmd_separate(args) -> None:
    rgb = load_rgb(args.image)
    h, w = rgb.shape[:2]
    paper_boxes, red_box, blue_box = _load_boxes(args, w, h)
    os.makedirs(args.out_dir, exist_ok=True)

    t0 = time.perf_counter()
    paper_field, field_info, paper_stats = estimate_paper(rgb, paper_boxes)
    k_red, red_stats, _ = estimate_ink(rgb, red_box, paper_field)
    k_blue, blue_stats, _ = estimate_ink(rgb, blue_box, paper_field)
    warnings_out = reference_quality(
        paper_stats, red_stats, blue_stats, k_red, k_blue,
        paper_cv_threshold=args.paper_cv_warn,
        cosine_threshold=args.ink_cosine_warn,
    )
    result = classify(
        rgb, paper_field, k_red, k_blue,
        mask_threshold=args.mask_threshold,
        overexposed_below_absorb=args.overexposed_below_absorb,
        black_max_reflectance=args.black_max_reflectance,
        residual_threshold=args.residual_threshold,
    )
    elapsed = time.perf_counter() - t0

    _print_box_stats(paper_stats, red_stats, blue_stats)
    if warnings_out:
        print("\n[ 质量提示 ]")
        for item in warnings_out:
            print(f"  ! {item['message']}")
    else:
        print("\n质量检查: 纸框均匀, 红蓝墨可分性良好")

    report = build_report(rgb, paper_stats, red_stats, blue_stats, field_info,
                          k_red, k_blue, warnings_out, result, elapsed)
    paths = write_all_outputs(args.out_dir, rgb, result, report, TEMPLATE_PATH)

    c = report["counts"]
    print("\n[ 像素统计 ]")
    print(f"  仅红 {c['red_only']} | 仅蓝 {c['blue_only']} | "
          f"交叉 {c['both']} | 存疑 {c['suspect_total']} "
          f"(过曝 {c['suspect_overexposed']}, 黑块 {c['suspect_black']}, "
          f"残差 {c['suspect_residual']})")
    print("\n输出文件:")
    for key, path in paths.items():
        print(f"  {key:14s} -> {path}")


def cmd_inspect(args) -> None:
    rgb = load_rgb(args.image)
    h, w = rgb.shape[:2]
    strength_r = np.asarray(Image.open(args.red_strength).convert("L"),
                            dtype=np.float32) / 255.0
    strength_b = np.asarray(Image.open(args.blue_strength).convert("L"),
                            dtype=np.float32) / 255.0
    suspect_img = np.asarray(Image.open(args.suspect).convert("L"),
                             dtype=np.uint8)
    if strength_r.shape != (h, w) or strength_b.shape != (h, w) \
            or suspect_img.shape != (h, w):
        raise SystemExit("错误: 强度图 / 存疑图与原图尺寸不一致")

    points = []
    for text in args.points:
        points.append(parse_point(text))
    reason_map = {1: "overexposed", 2: "black", 4: "residual"}
    rows = []
    for x, y in points:
        if not (0 <= x < w and 0 <= y < h):
            raise SystemExit(f"错误: 坐标 ({x},{y}) 超出图像 {w}x{h}")
        flags = int(suspect_img[y, x])
        reasons = [name for bit, name in reason_map.items() if flags & bit]
        rows.append({
            "x": x, "y": y,
            "rgb": [int(v) for v in rgb[y, x]],
            "red_strength": round(float(strength_r[y, x]), 4),
            "blue_strength": round(float(strength_b[y, x]), 4),
            "suspect_flags": flags,
            "suspect_reasons": reasons,
        })
    print(json.dumps(rows, ensure_ascii=False, indent=2))


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="inksep",
        description="检修草图红蓝笔迹分离: 一张 RGB PNG -> 两路笔迹遮罩 + 存疑图",
    )
    parser.add_argument("--version", action="version",
                        version=f"inksep {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    sp = sub.add_parser("sample", help="生成可复现样张")
    sp.add_argument("--out-dir", default="sample_out")
    sp.add_argument("--width", type=int, default=640)
    sp.add_argument("--height", type=int, default=480)
    sp.add_argument("--seed", type=int, default=20240817)
    sp.set_defaults(func=cmd_sample)

    sep = sub.add_parser("separate", help="分离红蓝笔迹")
    sep.add_argument("image", help="输入 RGB PNG 路径")
    sep.add_argument("--out-dir", default="inksep_out", help="输出目录")
    sep.add_argument("--boxes-json", help="含 paper_boxes/red_box/blue_box 的 JSON")
    sep.add_argument("--paper-box", action="append", default=[],
                     help="纸色参考框 x0,y0,x1,y1, 可重复提供多个")
    sep.add_argument("--red-box", help="单独红墨参考框 x0,y0,x1,y1")
    sep.add_argument("--blue-box", help="单独蓝墨参考框 x0,y0,x1,y1")
    sep.add_argument("--mask-threshold", type=float, default=0.20,
                     help="强度 >= 该值视为可见笔迹 (默认 0.20)")
    sep.add_argument("--overexposed-below-absorb", type=float, default=0.06,
                     help="过曝判定: 平均反射率距满反射 1.0 的上限 (默认 0.06)")
    sep.add_argument("--black-max-reflectance", type=float, default=0.08,
                     help="黑块判定: 最大通道反射率上限 (默认 0.08)")
    sep.add_argument("--residual-threshold", type=float, default=0.12,
                     help="存疑残差阈值, 越大越宽松 (默认 0.12)")
    sep.add_argument("--paper-cv-warn", type=float, default=0.18,
                     help="纸框变异系数警告门槛 (默认 0.18)")
    sep.add_argument("--ink-cosine-warn", type=float, default=0.85,
                     help="两墨吸收向量夹角余弦警告门槛 (默认 0.85)")
    sep.set_defaults(func=cmd_separate)

    ins = sub.add_parser("inspect", help="按坐标查询像素")
    ins.add_argument("image", help="原始 RGB PNG")
    ins.add_argument("--red-strength", required=True)
    ins.add_argument("--blue-strength", required=True)
    ins.add_argument("--suspect", required=True)
    ins.add_argument("--points", nargs="+", required=True,
                     help="一个或多个 x,y 坐标")
    ins.set_defaults(func=cmd_inspect)
    return parser


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    try:
        args.func(args)
    except BoxError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
