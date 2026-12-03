"""命令行入口。

  python3 -m displaycrop probe   SRC
  python3 -m displaycrop preview SRC --rect X,Y,W,H [--time T] -o OUT.png
  python3 -m displaycrop crop    SRC --rect X,Y,W,H -o OUT.mp4
                                 [--mode intersect|pad] [--pad-color C]
  python3 -m displaycrop batch   TASKS.json [--report REPORT.json]
"""
from __future__ import annotations

import argparse
import json
import sys

from .batch import run_batch
from .core import (CONVENTIONS, CropError, build_plan, make_preview,
                   plan_report, run_crop)
from .probe import ProbeError, UnsupportedTransform, probe


def _parse_rect(text: str) -> tuple[int, int, int, int]:
    parts = text.replace(" ", "").split(",")
    if len(parts) != 4:
        raise argparse.ArgumentTypeError("矩形格式为 x,y,w,h")
    try:
        vals = [round(float(p)) for p in parts]
    except ValueError:
        raise argparse.ArgumentTypeError("矩形坐标必须是数字")
    return tuple(vals)  # type: ignore[return-value]


def _print_info(info) -> dict:
    return {
        "src": info.path,
        "codec": info.codec, "pix_fmt": info.pix_fmt,
        "coded": {"width": info.coded_width, "height": info.coded_height,
                  "sar": f"{info.sar.numerator}:{info.sar.denominator}"},
        "rotation": {"raw_ccw_deg": info.rotation_raw,
                     "normalized_ccw_deg": info.rotation},
        "display": {"width": info.display_width, "height": info.display_height},
        "conventions": CONVENTIONS,
    }


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="displaycrop",
                                 description="显示坐标系下的视频核图与裁剪工具")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("probe", help="探测编码尺寸/SAR/旋转与显示尺寸")
    p.add_argument("src")

    p = sub.add_parser("preview", help="输出单帧核对图（红框=请求矩形，绿框=实际裁剪）")
    p.add_argument("src")
    p.add_argument("--rect", type=_parse_rect, required=True)
    p.add_argument("--time", type=float, default=None)
    p.add_argument("-o", "--out", required=True)
    p.add_argument("--mode", choices=["intersect", "pad"], default="intersect")
    p.add_argument("--pad-color", default="black")

    p = sub.add_parser("crop", help="按显示方向摆正、方形像素裁剪导出")
    p.add_argument("src")
    p.add_argument("--rect", type=_parse_rect, required=True)
    p.add_argument("-o", "--out", required=True)
    p.add_argument("--mode", choices=["intersect", "pad"], default="intersect")
    p.add_argument("--pad-color", default="black")
    p.add_argument("--report", default=None, help="同时写出 JSON 报告")

    p = sub.add_parser("batch", help="批量任务（JSON 任务表）")
    p.add_argument("tasks")
    p.add_argument("--report", default=None)

    args = ap.parse_args(argv)
    try:
        if args.cmd == "probe":
            print(json.dumps(_print_info(probe(args.src)),
                             ensure_ascii=False, indent=2))
            return 0

        if args.cmd in ("preview", "crop"):
            info = probe(args.src)
            plan = build_plan(info, args.rect, mode=args.mode,
                              pad_color=args.pad_color)
            if args.cmd == "preview":
                make_preview(plan, args.out, time=args.time)
            else:
                run_crop(plan, args.out)
            rep = plan_report(plan, out_path=args.out)
            if args.cmd == "crop" and args.report:
                with open(args.report, "w", encoding="utf-8") as f:
                    json.dump(rep, f, ensure_ascii=False, indent=2)
            print(json.dumps(rep, ensure_ascii=False, indent=2))
            return 0

        if args.cmd == "batch":
            results, ok = run_batch(args.tasks, report_path=args.report)
            print(json.dumps({"all_ok": ok, "tasks": results},
                             ensure_ascii=False, indent=2))
            return 0 if ok else 1
    except (CropError, ProbeError, UnsupportedTransform, OSError) as e:
        print(f"错误: {e}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
