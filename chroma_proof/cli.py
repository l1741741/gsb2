"""chroma_proof 命令行入口。

子命令:
  synth   生成合成校样图(samples/)与演示作业 job.demo.json
  run     执行一份作业 JSON(多图/多选区/多像素线, 坏输入隔离)
  proof   单张原图 + 若干 --box 的快捷校样(自动加框中心像素线)
  line    单张图上查一条水平/垂直像素线(三种采样的原值/回读/误差)
  inspect 直接打印某个 JPEG 文件从 SOF 回读的分量采样因子
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

from . import __version__
from .report import write_reports
from .runner import JobRunner, run_job_file
from .synth import build_demo_job
from .jpegio import pillow_layer_factors, read_jpeg_info


def _print_summary(manifest: dict[str, Any], out_dir: Path) -> None:
    t = manifest["totals"]
    print("=" * 72)
    print(f"作业 {manifest.get('job')} 完成  quality={manifest['quality']}  "
          f"共享差异量程 ±{manifest['diff_range_used']}")
    for im in manifest["images"]:
        if im["status"] != "ok":
            print(f"  [失败] #{im['index']} {im['name']}: {im.get('error_type')}: {im.get('error')}")
            continue
        enc = " | ".join(
            f"{e['chain_id']}={e['sampling_label_from_file']} {e['bytes']}B" for e in im["encodings"]
        )
        print(f"  [成功] #{im['index']} {im['name']} {im['width']}x{im['height']}")
        print(f"         {enc}")
        for b in im["boxes"]:
            chains = ", ".join(
                f"{c['chain_id']}:MAE Y{c['metrics']['Y']['mae']:.2f}/"
                f"Cb{c['metrics']['Cb']['mae']:.2f}/Cr{c['metrics']['Cr']['mae']:.2f}"
                for c in b["chains"]
            )
            print(f"    框 {b['name']} @({b['rect']['x']},{b['rect']['y']}) "
                  f"{b['rect']['w']}x{b['rect']['h']}  {chains}")
    print("-" * 72)
    print(f"统计: 图片 {t['images_ok']} 成功 / {t['images_failed']} 失败; "
          f"选框 {t['boxes_analyzed']}; 像素线 {t['line_probes']}; "
          f"JPEG {t['jpeg_files_written']} 个 / {t['jpeg_total_bytes']} 字节(只计实际输出)")
    print(f"清单:   {out_dir / 'manifest.json'}")
    print(f"报告:   {out_dir / 'report.md'}")
    print(f"网页:   {out_dir / 'index.html'}")
    print("在浏览器打开上面的 index.html 查看放大对照图与差异图(沙箱内无法代为打开)。")
    print("=" * 72)


def _run_manifest(manifest: dict[str, Any], out_dir: Path) -> None:
    write_reports(out_dir, manifest)
    _print_summary(manifest, out_dir)


def cmd_synth(args: argparse.Namespace) -> int:
    build_demo_job(args.dir)
    return 0


def cmd_run(args: argparse.Namespace) -> int:
    dr: str | float = args.diff_range
    if dr != "auto":
        try:
            dr = float(dr)
        except ValueError:
            print(f"--diff-range 必须是 auto 或数字, 收到 {args.diff_range!r}", file=sys.stderr)
            return 2
    manifest = run_job_file(args.job, out_override=args.out,
                            quality_override=args.quality, diff_range_override=dr)
    job_path = Path(args.job).resolve()
    if args.out:
        out_dir = Path(args.out).resolve()
    else:
        job_data = json.loads(job_path.read_text(encoding="utf-8"))
        out_dir = (job_path.parent / job_data.get("output", "proof_out")).resolve()
    _run_manifest(manifest, out_dir)
    return 0


def _parse_box(spec: str, i: int) -> dict[str, Any]:
    name = f"box_{i}"
    coords = spec
    if "=" in spec:
        left, right = spec.split("=", 1)
        if re.fullmatch(r"[A-Za-z0-9_.-]+", left):
            name, coords = left, right
    parts = [p.strip() for p in coords.split(",")]
    if len(parts) != 4:
        raise argparse.ArgumentTypeError(f"--box 需要 x,y,w,h(或 name=x,y,w,h): {spec!r}")
    try:
        x, y, w, h = (int(p) for p in parts)
    except ValueError as e:
        raise argparse.ArgumentTypeError(f"--box 坐标必须是整数: {spec!r}") from e
    return {"name": name, "x": x, "y": y, "w": w, "h": h}


def cmd_proof(args: argparse.Namespace) -> int:
    image = Path(args.image).resolve()
    if not image.exists():
        print(f"图片不存在: {image}", file=sys.stderr)
        return 2
    boxes = [_parse_box(b, i) for i, b in enumerate(args.box)]
    if not boxes:
        print("proof 至少需要一个 --box x,y,w,h", file=sys.stderr)
        return 2
    lines = []
    for b in boxes:
        lines.append({"name": f"{b['name']}_center_h", "box": b["name"],
                      "orient": "h", "at": b["h"] // 2})
        lines.append({"name": f"{b['name']}_center_v", "box": b["name"],
                      "orient": "v", "at": b["w"] // 2})
    stem = image.stem
    out_dir = Path(args.out).resolve() if args.out else Path.cwd() / "proof_out" / stem
    job = {
        "job": f"proof-{stem}",
        "quality": args.quality,
        "diff_range": args.diff_range,
        "notes": f"快捷校样: {image.name}; 每个框自动加中心水平/垂直像素线。",
        "images": [{"name": stem, "path": str(image), "boxes": boxes, "lines": lines}],
    }
    runner = JobRunner(job, image, out_dir, args.quality,
                       args.diff_range if args.diff_range == "auto" else float(args.diff_range))
    manifest = runner.run()
    _run_manifest(manifest, out_dir)
    return 0


def cmd_line(args: argparse.Namespace) -> int:
    image = Path(args.image).resolve()
    if not image.exists():
        print(f"图片不存在: {image}", file=sys.stderr)
        return 2
    orient = args.orient.lower()
    line: dict[str, Any] = {"name": f"line_{orient}{args.at}", "orient": orient, "pos": args.at}
    if args.start is not None or args.end is not None:
        if args.start is None or args.end is None:
            print("--start 和 --end 必须同时给出(半开区间)", file=sys.stderr)
            return 2
        if orient == "h":
            line["x0"], line["x1"] = args.start, args.end
        else:
            line["y0"], line["y1"] = args.start, args.end
    stem = image.stem
    out_dir = Path(args.out).resolve() if args.out else Path.cwd() / "proof_line" / stem
    job = {
        "job": f"line-{stem}-{orient}{args.at}",
        "quality": args.quality,
        "diff_range": "auto",
        "notes": f"单像素线探测: {image.name} {orient} at {args.at}",
        "images": [{"name": stem, "path": str(image), "boxes": [], "lines": [line]}],
    }
    runner = JobRunner(job, image, out_dir, args.quality, "auto")
    manifest = runner.run()
    _run_manifest(manifest, out_dir)
    return 0


def cmd_inspect(args: argparse.Namespace) -> int:
    p = Path(args.jpeg)
    info = read_jpeg_info(p)
    print(f"文件: {p}")
    print(f"大小: {p.stat().st_size} 字节")
    print(f"帧: {info.marker} {info.width}x{info.height} precision={info.precision}")
    for c in info.components:
        print(f"  分量 id={c.component_id} {c.name}: 采样 H={c.h} V={c.v} 量化表={c.quant_table}")
    print(f"读到的采样判定: {info.sampling_label()}")
    layer = pillow_layer_factors(p)
    print(f"Pillow layer 交叉核对: {layer}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="chroma_proof",
        description="本地 JPEG 色度采样(4:4:4/4:2:2/4:2:0)校样命令: 采样回读、像素放大、差异图、像素线、双交付方式对比、多图作业。",
    )
    parser.add_argument("--version", action="version", version=f"chroma_proof {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    p_synth = sub.add_parser("synth", help="生成合成样图与演示作业")
    p_synth.add_argument("--dir", default="samples", help="输出目录(默认 samples)")
    p_synth.set_defaults(func=cmd_synth)

    p_run = sub.add_parser("run", help="执行作业 JSON")
    p_run.add_argument("job", help="作业 JSON 路径(如 samples/job.demo.json)")
    p_run.add_argument("--out", help="输出目录(覆盖 job.output)")
    p_run.add_argument("--quality", type=int, help="统一 JPEG 质量(覆盖作业)")
    p_run.add_argument("--diff-range", default="auto", help="差异图共享量程: auto 或整数(默认 auto=全局最大误差)")
    p_run.set_defaults(func=cmd_run)

    p_proof = sub.add_parser("proof", help="单图 + 选框快捷校样(自动中心像素线)")
    p_proof.add_argument("image", help="定稿 RGB PNG")
    p_proof.add_argument("--box", action="append", default=[],
                        help="选框 x,y,w,h 或 name=x,y,w,h; 可重复(等大选框组)")
    p_proof.add_argument("--quality", type=int, default=80)
    p_proof.add_argument("--diff-range", default="auto")
    p_proof.add_argument("--out")
    p_proof.set_defaults(func=cmd_proof)

    p_line = sub.add_parser("line", help="查一条水平/垂直像素线的原值/回读/误差")
    p_line.add_argument("image")
    p_line.add_argument("--orient", choices=["h", "v"], required=True, help="h=水平线(固定 y); v=垂直线(固定 x)")
    p_line.add_argument("--at", type=int, required=True, help="固定坐标: h 时为 y, v 时为 x(原图坐标)")
    p_line.add_argument("--start", type=int, help="沿线起点坐标(半开, h 为 x0 / v 为 y0)")
    p_line.add_argument("--end", type=int, help="沿线终点坐标(半开, h 为 x1 / v 为 y1)")
    p_line.add_argument("--quality", type=int, default=80)
    p_line.add_argument("--out")
    p_line.set_defaults(func=cmd_line)

    p_inspect = sub.add_parser("inspect", help="回读 JPEG 文件的 SOF 采样因子")
    p_inspect.add_argument("jpeg")
    p_inspect.set_defaults(func=cmd_inspect)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except Exception as e:
        print(f"[chroma_proof] 执行失败: {type(e).__name__}: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
