"""grainmeter 命令行入口。

子命令：
  generate-samples  生成五组合成小图
  auto-seeds        从前景形状提取自动种子并写 JSON
  run               对一对灰度/遮罩 PNG 做完整分粒计量
  merge             在某次 run 上合并指定一对区域（局部补丁）
  add-seed          在某次 run 的指定连通区补人工种子并重分（局部补丁）
  compare           对照两个 run 的数量/面积/邻区标签
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from typing import List, Optional

from . import __version__
from .engine import (EngineError, apply_add_seed, apply_merge, build_bundle,
                     compare_runs, load_gray_and_mask, load_run_state)
from .geom import edt_squared_to_background, find_auto_seeds, label_components
from .metrics import Calibration
from .outputs import write_compare_outputs, write_run
from .samplegen import generate_samples
from .seeds import load_seed_file, make_registry, write_seed_file


def _add_cal_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--length-per-pixel", type=float, default=1.0,
                   help="每像素对应的实际长度（如 0.02 表示 1 px = 0.02 mm），默认 1")
    p.add_argument("--unit", default="mm", help="长度单位名，如 mm / um / cm（默认 mm）")
    p.add_argument("--calibration", default="",
                   help="标定 JSON（含 length_per_pixel 或 pixels_per_unit 与 unit）；"
                        "给出后覆盖 --length-per-pixel/--unit")


def _cal_from_args(args: argparse.Namespace) -> Calibration:
    if getattr(args, "calibration", "") and os.path.isfile(args.calibration):
        with open(args.calibration, "r", encoding="utf-8") as f:
            return Calibration.from_dict(json.load(f))
    return Calibration(length_per_pixel=args.length_per_pixel, unit=args.unit)


def _detect_auto(mask, w, h, peak_frac: float, min_peak_d: float):
    comp_of, components = label_components(mask, w, h)
    dist2 = edt_squared_to_background(mask, w, h)
    auto = find_auto_seeds(mask, w, h, comp_of, components, dist2,
                           peak_frac=peak_frac, min_peak_d=min_peak_d)
    return auto, comp_of, components, dist2


def _cmd_generate_samples(args: argparse.Namespace) -> int:
    dirs = generate_samples(args.dir, ss=args.ss)
    print(f"已生成 {len(dirs)} 组样图到 {os.path.abspath(args.dir)}：")
    for d in dirs:
        print("  -", os.path.relpath(d, args.dir))
    print("每组含 gray.png / mask.png / truth.json")
    return 0


def _cmd_auto_seeds(args: argparse.Namespace) -> int:
    if args.gray:
        _, mask, w, h, _ = load_gray_and_mask(args.gray, args.mask)
    else:
        w, h = _mask_dims(args.mask)
        mask = _load_mask_only(args.mask)
    auto, _, _, _ = _detect_auto(mask, w, h, args.peak_frac, args.min_peak_d)
    seeds = make_registry([], auto_seeds=auto)
    write_seed_file(args.out, seeds, fmt="json")
    print(f"自动种子 {len(seeds)} 个 -> {os.path.abspath(args.out)}")
    for s in seeds:
        print(f"  {s.seed_id}: ({s.x},{s.y}) {s.origin} {s.note}")
    return 0


def _load_mask_only(path: str):
    from .pngcodec import read_png
    img = read_png(path)
    raw = img.gray8()
    mask = bytearray(img.width * img.height)
    for i, v in enumerate(raw):
        mask[i] = 1 if v >= 128 else 0
    return mask


def _mask_dims(path: str):
    from .pngcodec import read_png
    img = read_png(path)
    return img.width, img.height


def _cmd_run(args: argparse.Namespace) -> int:
    gray, mask, w, h, hashes = load_gray_and_mask(args.gray, args.mask)
    cal = _cal_from_args(args)

    raw_entries = load_seed_file(args.seeds) if args.seeds else []
    auto = []
    if args.auto:
        auto, _, _, _ = _detect_auto(mask, w, h, args.peak_frac, args.min_peak_d)
    if args.auto_seeds_file:
        # 载入 auto-seeds 产物（条目自带 source=auto/来历）；人工种子排在前面，
        # 同像素重复时人工记录优先保留。
        auto_file_entries = load_seed_file(args.auto_seeds_file)
        raw_entries = raw_entries + auto_file_entries
    seeds = make_registry(raw_entries, auto_seeds=auto)

    params = {
        "connectivity": "4-neighbor",
        "watershed": "deterministic marker-controlled watershed on -EDT2 (own-terrain heap)",
        "tie_break": "(terrain_h, y, x, basin_key ascending)",
        "peak_frac": args.peak_frac,
        "min_peak_d_px": args.min_peak_d,
        "auto_seed_count": len(auto),
        "seed_file": args.seeds or "",
        "auto_seeds_file": args.auto_seeds_file or "",
        "auto_flag": bool(args.auto),
    }
    bundle = build_bundle(
        gray, mask, w, h, cal, seeds, params=params,
        source_paths={"gray": os.path.abspath(args.gray), "mask": os.path.abspath(args.mask)},
        hashes=hashes)
    rep_path = write_run(bundle, args.out, gray_src=args.gray, mask_src=args.mask,
                         seed_src=args.seeds or "")
    rep = json.load(open(rep_path, encoding="utf-8"))
    c = rep["counts"]
    rec = rep["reconciliation"]
    print(f"运行完成 -> {os.path.abspath(args.out)}")
    print(f"  连通区 {c['components']} | 区域 {c['labels']} "
          f"(已分配 {c['allocated_regions']} / 待确认 {c['pending_regions']})")
    print(f"  种子 {c['seeds_total']} 个，采用 {c['seeds_used']}，未采用 {c['seeds_rejected']}")
    print(f"  前景对账: mask={rec['mask_foreground_px']}px, "
          f"已分配={rec['allocated_px']}, 待确认={rec['pending_px']}, "
          f"差异={rec['difference_px']}")
    warn_codes = {}
    for wn in bundle.warnings:
        warn_codes[wn["code"]] = warn_codes.get(wn["code"], 0) + 1
    if warn_codes:
        print("  提示: " + ", ".join(f"{k}×{v}" for k, v in sorted(warn_codes.items())))
    print(f"  报告: {os.path.abspath(os.path.join(args.out, 'report.md'))}")
    return 0


def _cmd_merge(args: argparse.Namespace) -> int:
    state = load_run_state(args.run)
    bundle = apply_merge(state, args.label_a, args.label_b)
    out = args.out
    write_run(bundle, out,
              gray_src=os.path.join(state.run_dir, "inputs", "gray.png"),
              mask_src=os.path.join(state.run_dir, "inputs", "mask.png"))
    print(f"合并标签 {args.label_a} + {args.label_b} -> 保留标签 "
          f"{min(args.label_a, args.label_b)}；新 run -> {os.path.abspath(out)}")
    print(_brief(bundle))
    return 0


def _cmd_add_seed(args: argparse.Namespace) -> int:
    state = load_run_state(args.run)
    bundle = apply_add_seed(state, args.x, args.y, source=args.source, note=args.note or "")
    write_run(bundle, args.out,
              gray_src=os.path.join(state.run_dir, "inputs", "gray.png"),
              mask_src=os.path.join(state.run_dir, "inputs", "mask.png"))
    new_code = bundle.lineage["new_label"]
    print(f"已在 {bundle.lineage['component_id']} 补种子 ({args.x:g},{args.y:g})，"
          f"新标签号 {new_code}；仅重分该连通区，其余标签像素不变")
    print(f"新 run -> {os.path.abspath(args.out)}")
    print(_brief(bundle))
    return 0


def _cmd_compare(args: argparse.Namespace) -> int:
    comp = compare_runs(args.a, args.b)
    md_path = args.out_md or "compare.md"
    json_path = args.out_json or os.path.splitext(md_path)[0] + ".json"
    write_compare_outputs(comp, md_path, json_path)
    d = comp["delta"]
    print(f"对照报告 -> {os.path.abspath(md_path)} / {os.path.abspath(json_path)}")
    print(f"  区域数 {comp['a_summary']['n_labels']} -> {comp['b_summary']['n_labels']} "
          f"(Δ{d['n_labels']:+d})；"
          f"已分配 {comp['a_summary']['n_allocated']} -> {comp['b_summary']['n_allocated']}；"
          f"待确认 {comp['a_summary']['n_pending']} -> {comp['b_summary']['n_pending']}")
    print(f"  前景面积 {comp['a_summary']['foreground_px']} -> "
          f"{comp['b_summary']['foreground_px']} px（Δ{d['foreground_px']:+d}）")
    ev = comp["events"]
    print(f"  分裂组 {len(ev['splits'])}，合并组 {len(ev['merges'])}，"
          f"新增 {len(ev['new_labels'])}，退役 {len(ev['retired_labels'])}，"
          f"邻区变化行 {len(comp['adjacency_diff'])}")
    return 0


def _brief(bundle) -> str:
    rec = bundle.recon
    return (f"  区域 {len(bundle.stats)}（已分配 "
            f"{sum(1 for m in bundle.region_meta.values() if m['status']=='allocated')} / "
            f"待确认 {sum(1 for m in bundle.region_meta.values() if m['status']=='pending')}）；"
            f"对账差异 {rec['difference_px']} px")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="grainmeter",
        description="本地染色试片分粒计量工具：种子分水、局部修正、面积/当量径与对账。",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter)
    p.add_argument("--version", action="version", version=f"grainmeter {__version__}")
    sub = p.add_subparsers(dest="cmd", required=True)

    sp = sub.add_parser("generate-samples", help="生成双粒/三粒/不等大/截断/带孔样图")
    sp.add_argument("--dir", default="samples", help="输出目录")
    sp.add_argument("--ss", type=int, default=4, help="超采样倍数（抗锯齿）")
    sp.set_defaults(func=_cmd_generate_samples)

    sp = sub.add_parser("auto-seeds", help="从前景遮罩形状提取自动种子")
    sp.add_argument("--mask", required=True)
    sp.add_argument("--gray", default="", help="可选灰度图（当前算法只使用遮罩）")
    sp.add_argument("--out", required=True, help="输出 seeds JSON")
    sp.add_argument("--peak-frac", type=float, default=0.45,
                    help="峰候选阈值 = max(min_peak_d, peak_frac*区内最大距离)")
    sp.add_argument("--min-peak-d", type=float, default=3.0, help="最小峰距离 px")
    sp.set_defaults(func=_cmd_auto_seeds)

    sp = sub.add_parser("run", help="执行完整分粒计量并写出 run 目录")
    sp.add_argument("--gray", required=True, help="同尺寸灰度 PNG")
    sp.add_argument("--mask", required=True, help="二值前景 PNG")
    _add_cal_args(sp)
    sp.add_argument("--seeds", default="", help="人工种子文件（.json/.csv），坐标为原图 0 基像素")
    sp.add_argument("--auto", action="store_true", help="同时从形状提取自动种子")
    sp.add_argument("--auto-seeds-file", default="", help="自动种子 JSON 文件（如 auto-seeds 产物）")
    sp.add_argument("--peak-frac", type=float, default=0.45)
    sp.add_argument("--min-peak-d", type=float, default=3.0)
    sp.add_argument("--out", required=True, help="run 输出目录")
    sp.set_defaults(func=_cmd_run)

    sp = sub.add_parser("merge", help="合并指定一对区域（局部补丁，其他连通区不变）")
    sp.add_argument("--run", required=True, help="父 run 目录（含 report.json/labels.png）")
    sp.add_argument("--label-a", type=int, required=True)
    sp.add_argument("--label-b", type=int, required=True)
    sp.add_argument("--out", required=True, help="新 run 输出目录")
    sp.set_defaults(func=_cmd_merge)

    sp = sub.add_parser("add-seed", help="为指定连通区补种子并只重分该连通区")
    sp.add_argument("--run", required=True)
    sp.add_argument("--x", type=float, required=True, help="新种子原图 x（列）")
    sp.add_argument("--y", type=float, required=True, help="新种子原图 y（行）")
    sp.add_argument("--source", default="manual")
    sp.add_argument("--note", default="")
    sp.add_argument("--out", required=True)
    sp.set_defaults(func=_cmd_add_seed)

    sp = sub.add_parser("compare", help="对照两个 run 的数量/总面积/邻区标签")
    sp.add_argument("--a", required=True, help="修改前 run 目录")
    sp.add_argument("--b", required=True, help="修改后 run 目录")
    sp.add_argument("--out-md", default="", help="Markdown 对照报告路径（默认 compare.md）")
    sp.add_argument("--out-json", default="", help="JSON 对照路径（默认与 md 同茎 .json）")
    sp.set_defaults(func=_cmd_compare)

    return p


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except EngineError as e:
        print(f"错误[{e.code}]: {e}", file=sys.stderr)
        return e.exit_code
    except (FileNotFoundError, ValueError, KeyError) as e:
        print(f"错误: {type(e).__name__}: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
