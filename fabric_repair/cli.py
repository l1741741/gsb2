"""fabric_repair 命令行：

单图：
    python -m fabric_repair.cli repair \
        --image photo.png --mask scratch_mask.png \
        [--ref 100,120,120,120] [--ref 500,200,140,140] \
        --out out/result.png --candidates 4 \
        [--truth reference.png] [--patch-size 0] [--seed 20261206]

批量：
    python -m fabric_repair.cli batch --jobs jobs.json --outdir out/batch

jobs.json:
    {"jobs": [{"name": "job1", "image": "a.png", "mask": "a_mask.png",
               "refs": ["x,y,w,h", ...], "truth": "a_ref.png"}]}
路径相对于 jobs.json 所在目录。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

from . import __version__
from .engine import RepairConfig, repair_image
from .imaging import load_rgb, load_mask, parse_boxes, save_rgb, save_mask
from .report import (
    build_report_dict,
    compute_metrics,
    make_annotated,
    make_candidates_sheet,
    make_compare_sheet,
    summarize_references,
    write_report_json,
    write_report_markdown,
)


def _sidecar(out: Path, tag: str, ext: str = ".png") -> Path:
    """与主结果同目录、同主名加 tag 的旁路文件，如 result.png -> result_compare.png。"""
    return out.with_name(f"{out.stem}{tag}{ext}")


def _run_one(
    image_path: Path,
    mask_path: Path,
    ref_texts: list[str],
    out_path: Path,
    cfg: RepairConfig,
    truth_path: Path | None = None,
    compare_path: Path | None = None,
    unfilled_path: Path | None = None,
    report_json_path: Path | None = None,
    report_md_path: Path | None = None,
    annotate_path: Path | None = None,
    candidates_sheet_path: Path | None = None,
    log=print,
) -> dict:
    rgb = load_rgb(image_path)
    mask = load_mask(mask_path, shape=rgb.shape[:2])
    refs = parse_boxes(ref_texts)

    def progress(msg: str) -> None:
        if cfg.verbose:
            log(msg)

    outcome = repair_image(rgb, mask, refs=refs, cfg=cfg, progress=progress)
    primary = outcome.results[0]

    out_path.parent.mkdir(parents=True, exist_ok=True)
    save_rgb(out_path, primary.rgb)

    unfilled_path = unfilled_path or _sidecar(out_path, "_unfilled")
    save_mask(unfilled_path, primary.unfilled)

    compare_path = compare_path or _sidecar(out_path, "_compare")
    truth = load_rgb(truth_path) if truth_path else None
    if truth is not None and truth.shape != rgb.shape:
        raise ValueError(f"真值参考尺寸 {truth.shape[:2]} 与输入 {rgb.shape[:2]} 不一致")
    make_compare_sheet(rgb, mask, primary.rgb, outcome.components, compare_path, truth=truth)

    annotate_path = annotate_path or _sidecar(out_path, "_annotated")
    make_annotated(rgb, mask, outcome.components, refs, outcome.lines, annotate_path)

    if cfg.candidates > 1:
        candidates_sheet_path = candidates_sheet_path or _sidecar(out_path, "_candidates")
        make_candidates_sheet(outcome.results, candidates_sheet_path)
        for res in outcome.results[1:]:
            cand_out = out_path.with_name(f"{out_path.stem}_c{res.candidate_index + 1}{out_path.suffix}")
            save_rgb(cand_out, res.rgb)

    metrics = None
    if truth is not None:
        metrics = compute_metrics(primary.rgb, truth, mask)

    ref_summary = summarize_references(outcome, primary)
    report_json_path = report_json_path or _sidecar(out_path, "_report", ".json")
    report_md_path = report_md_path or _sidecar(out_path, "_report", ".md")
    input_paths = {
        "image": str(image_path),
        "mask": str(mask_path),
        "refs": list(ref_texts),
        "truth": str(truth_path) if truth_path else None,
        "_outputs": {
            "result": str(out_path),
            "compare": str(compare_path),
            "unfilled_mask": str(unfilled_path),
            "report_json": str(report_json_path),
            "report_markdown": str(report_md_path),
            "annotated": str(annotate_path),
            "candidates_sheet": str(candidates_sheet_path) if cfg.candidates > 1 else None,
        },
    }
    report = build_report_dict(
        outcome, primary, ref_summary, input_paths,
        str(truth_path) if truth_path else None, metrics, cfg,
    )
    write_report_json(report, report_json_path)
    write_report_markdown(report, report_md_path)

    summary = {
        "out": str(out_path),
        "compare": str(compare_path),
        "unfilled_mask": str(unfilled_path),
        "report_json": str(report_json_path),
        "report_markdown": str(report_md_path),
        "annotated": str(annotate_path),
        "mask_px": report["totals"]["mask_pixels"],
        "filled_px": report["totals"]["filled_pixels"],
        "unfilled_px": report["totals"]["unfilled_pixels"],
        "components": len(outcome.components),
        "lines": len(outcome.lines),
        "zones": [(z["zone"], z["orientation_deg"], z["weave_period_px"])
                  for z in report["texture_zones"]],
        "metrics": metrics,
    }
    return summary


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="fabric-repair",
        description="本地织物划痕/细条遮罩补图：分区纹理感知的 exemplar 补图，支持参考框与批量候选。",
    )
    parser.add_argument("--version", action="version", version=f"fabric_repair {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("repair", help="对单张图像执行补图")
    p.add_argument("--image", required=True, type=Path, help="输入 RGB PNG")
    p.add_argument("--mask", required=True, type=Path, help="同尺寸二值修补遮罩 PNG（非零=修补）")
    p.add_argument("--ref", action="append", default=[], metavar="X,Y,W,H",
                   help="同图纹理参考框（可重复，给两块不同调子各一个）；不给则从遮罩外找素材")
    p.add_argument("--out", required=True, type=Path, help="主结果 PNG 路径（候选 1）")
    p.add_argument("--compare", type=Path, default=None, help="同坐标局部对照图路径")
    p.add_argument("--unfilled-mask", type=Path, default=None, help="未补位置遮罩输出路径")
    p.add_argument("--report", type=Path, default=None, help="JSON 报告路径")
    p.add_argument("--report-md", type=Path, default=None, help="Markdown 报告路径")
    p.add_argument("--annotate", type=Path, default=None, help="标注图（分区线/参考框/区域编号）")
    p.add_argument("--candidates-sheet", type=Path, default=None, help="多候选总览图")
    p.add_argument("--truth", type=Path, default=None, help="未受损参考图（仅用于报告内指标）")
    p.add_argument("--candidates", type=int, default=1, help="批量生成候选数（默认 1）")
    p.add_argument("--seed", type=int, default=20261206)
    p.add_argument("--patch-size", type=int, default=0, help="块大小奇数；0=按织距自动")
    p.add_argument("--max-rgb-mse", type=float, default=0.30,
                   help="匹配质量闸门（归一化 MSE），超过则记为未补（默认 0.30）")
    p.add_argument("--quiet", action="store_true")
    p.add_argument("--verbose", action="store_true")

    b = sub.add_parser("batch", help="按 jobs.json 清单批量补图")
    b.add_argument("--jobs", required=True, type=Path)
    b.add_argument("--outdir", required=True, type=Path)
    b.add_argument("--candidates", type=int, default=1)
    b.add_argument("--seed", type=int, default=20261206)
    b.add_argument("--patch-size", type=int, default=0)
    b.add_argument("--max-rgb-mse", type=float, default=0.30)
    b.add_argument("--quiet", action="store_true")
    return parser


def cmd_repair(args: argparse.Namespace) -> int:
    cfg = RepairConfig(
        candidates=max(1, args.candidates),
        seed=args.seed,
        patch_size=args.patch_size,
        max_rgb_mse=args.max_rgb_mse,
        verbose=not args.quiet and args.verbose,
    )
    summary = _run_one(
        image_path=args.image,
        mask_path=args.mask,
        ref_texts=args.ref,
        out_path=args.out,
        cfg=cfg,
        truth_path=args.truth,
        compare_path=args.compare,
        unfilled_path=args.unfilled_mask,
        report_json_path=args.report,
        report_md_path=args.report_md,
        annotate_path=args.annotate,
        candidates_sheet_path=args.candidates_sheet,
        log=lambda m: print(m, flush=True),
    )
    print(json.dumps(summary, ensure_ascii=False, indent=2), flush=True)
    if summary["unfilled_px"] > 0:
        print(f"[fabric-repair] 警告: {summary['unfilled_px']} 个像素未能补好，"
              f"见 {summary['unfilled_mask']}", file=sys.stderr, flush=True)
    return 0


def cmd_batch(args: argparse.Namespace) -> int:
    jobs_doc = json.loads(args.jobs.read_text(encoding="utf-8"))
    jobs = jobs_doc.get("jobs", jobs_doc if isinstance(jobs_doc, list) else [])
    base = args.jobs.parent
    args.outdir.mkdir(parents=True, exist_ok=True)
    batch_summary = []
    for job in jobs:
        name = job["name"]
        image_path = Path(job["image"])
        mask_path = Path(job["mask"])
        if not image_path.is_absolute():
            image_path = base / image_path
        if not mask_path.is_absolute():
            mask_path = base / mask_path
        truth_path = Path(job["truth"]) if job.get("truth") else None
        if truth_path is not None and not truth_path.is_absolute():
            truth_path = base / truth_path
        refs = job.get("refs", [])
        cfg = RepairConfig(
            candidates=int(job.get("candidates", args.candidates)),
            seed=int(job.get("seed", args.seed)),
            patch_size=int(job.get("patch_size", args.patch_size)),
            max_rgb_mse=float(job.get("max_rgb_mse", args.max_rgb_mse)),
        )
        out_path = args.outdir / f"{name}__result.png"
        print(f"[batch] {name}: {image_path} <- {mask_path} refs={len(refs)}", flush=True)
        summary = _run_one(
            image_path=image_path,
            mask_path=mask_path,
            ref_texts=refs,
            out_path=out_path,
            cfg=cfg,
            truth_path=truth_path,
            compare_path=args.outdir / f"{name}__compare.png",
            unfilled_path=args.outdir / f"{name}__unfilled.png",
            report_json_path=args.outdir / f"{name}__report.json",
            report_md_path=args.outdir / f"{name}__report.md",
            annotate_path=args.outdir / f"{name}__annotated.png",
            candidates_sheet_path=args.outdir / f"{name}__candidates.png",
            log=lambda m: print(m, flush=True),
        )
        summary["name"] = name
        batch_summary.append(summary)
        print(f"[batch] {name} 完成: filled={summary['filled_px']} "
              f"unfilled={summary['unfilled_px']}", flush=True)
    (args.outdir / "batch_summary.json").write_text(
        json.dumps({"jobs": batch_summary}, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    if args.command == "repair":
        return cmd_repair(args)
    if args.command == "batch":
        return cmd_batch(args)
    parser.error(f"未知子命令: {args.command}")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
