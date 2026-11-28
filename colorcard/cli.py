"""命令行入口。

子命令
------
synth       生成合成测试数据集（色块表/参考色/基准照/曝光照/第二批照）
calibrate   从一张参考照拟合校正参数，存 .ccp.json
check       复用参数检查新照片，输出残差与误差变化，不重新拟合
apply       套用参数校正照片，输出 corrected/gamut/compare/residuals

示例
----
python -m colorcard.cli synth --out tests/data/synth --bits 8
python -m colorcard.cli calibrate \\
    --image tests/data/synth/exposure_shot.png \\
    --chart tests/data/synth/chart.json \\
    --references tests/data/synth/references.json \\
    --params tests/output/batch1.ccp.json --model affine \\
    --held-out 06 12 18 22
python -m colorcard.cli check --image tests/data/synth/second_batch.png \\
    --chart ... --references ... --params tests/output/batch1.ccp.json
python -m colorcard.cli apply --image tests/data/synth/second_batch.png \\
    --chart ... --references ... --params tests/output/batch1.ccp.json \\
    --out tests/output/
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

from . import __version__
from .apply import process_image
from .calibrate import (
    load_parameters,
    run_calibration,
    run_check,
    save_parameters,
)
from .models import load_references
from .qc import QCConfig, REASON_TEXT
from .synth import build_synthetic_dataset


def _print_qc(result, *, title: str) -> int:
    print(f"\n=== {title} ===")
    excluded = [q for q in result.qc if not q.usable]
    usable = [q for q in result.qc if q.usable]
    print(f"色块总数 {len(result.qc)}，可用 {len(usable)}，"
          f"不可用 {len(excluded)}")
    for q in excluded:
        text = "、".join(REASON_TEXT.get(r, r) for r in q.reasons)
        print(f"  [剔除] {q.id} {q.name}: {text}")
        if q.detail:
            print(f"         {json.dumps(q.detail, ensure_ascii=False)}")
    if result.per_patch_rmse:
        rmses = list(result.per_patch_rmse.values())
        print(f"残差 RMSE 均值 {np.mean(rmses):.4f}，"
              f"中位 {np.median(rmses):.4f}，"
              f"最大 {np.max(rmses):.4f}（0..1 尺度）")
    return len(usable)


def cmd_synth(args) -> int:
    paths = build_synthetic_dataset(
        args.out, bits=args.bits, exposure=args.exposure,
        transparent_corner=not args.no_alpha,
    )
    print("合成数据集已生成：")
    for k, v in paths.items():
        if k != "design":
            print(f"  {k}: {v}")
    return 0


def _qc_config_from_args(args) -> QCConfig:
    cfg = QCConfig()
    if args.clip_high_threshold is not None:
        cfg.clip_high_fraction = args.clip_high_threshold
    if args.std_max is not None:
        cfg.std_max = args.std_max
    return cfg


def cmd_calibrate(args) -> int:
    qc_config = _qc_config_from_args(args)
    result = run_calibration(
        args.image, args.chart, args.references,
        model=args.model, qc_config=qc_config,
        held_out_ids=args.held_out or [],
    )
    n_usable = _print_qc(result, title=f"质检验证: {Path(args.image).name}")

    if result.stopped or result.model is None:
        print(f"\n[停止] {result.stop_reason}", file=sys.stderr)
        print("未生成校正参数，未改动任何照片。", file=sys.stderr)
        return 2

    save_parameters(
        args.params, result,
        image_path=args.image, chart_path=args.chart,
        reference_path=args.references, qc_config=qc_config,
        held_out_ids=args.held_out or [],
    )
    m = result.model
    print(f"\n模型 {m.model} 拟合完成：条件数 {m.condition_number:.2f}，"
          f"训练 RMSE {m.train_rms:.4f}")
    print(f"参与拟合 {len(m.patch_ids)} 块: {', '.join(m.patch_ids)}")
    if args.held_out:
        held = [k for k in result.per_patch_rmse if k in set(args.held_out)]
        if held:
            vals = [result.per_patch_rmse[k] for k in held]
            print(f"保留未拟合 {len(held)} 块，独立 RMSE 均值 "
                  f"{np.mean(vals):.4f}: {', '.join(held)}")
    print(f"参数已保存: {args.params}")
    _ = n_usable
    return 0


def cmd_check(args) -> int:
    model, payload = load_parameters(args.params)
    result = run_check(
        args.image, args.chart, args.references, model,
        qc_config=QCConfig(**payload.get("qc_config", {}))
        if payload.get("qc_config") else None,
    )
    _print_qc(result, title=f"复用参数检查: {Path(args.image).name}")

    train_rms = payload.get("metrics", {}).get("train_rms")
    print(f"\n参数来源: {payload.get('source_image')}（模型 "
          f"{model.model}，标定训练 RMSE {train_rms}）")
    if result.per_patch_rmse:
        now = float(np.mean(list(result.per_patch_rmse.values())))
        print(f"本张平均 RMSE {now:.4f}")
        # 与标定时同口径残差对比，给出误差变化
        fitted_ids = set(model.patch_ids)
        common = [k for k in result.per_patch_rmse if k in fitted_ids]
        if common:
            print("参与拟合色块的误差变化（本张 vs 标定时）:")
            for pid in sorted(common):
                print(f"  {pid}: {result.per_patch_rmse[pid]:.4f}")
    if args.report:
        Path(args.report).parent.mkdir(parents=True, exist_ok=True)
        with open(args.report, "w", encoding="utf-8") as fh:
            json.dump({
                "image": str(args.image),
                "params": str(args.params),
                "qc": [asdict_(q) for q in result.qc],
                "per_patch_rmse": result.per_patch_rmse,
                "image_meta": result.image_meta,
            }, fh, ensure_ascii=False, indent=2)
        print(f"检查报告: {args.report}")
    return 0


def asdict_(q):
    return {"id": q.id, "name": q.name, "usable": q.usable,
            "reasons": q.reasons, "detail": q.detail}


def cmd_apply(args) -> int:
    model, payload = load_parameters(args.params)
    refs = load_references(args.references)
    qc_cfg = QCConfig(**payload["qc_config"]) if payload.get("qc_config") \
        else QCConfig()

    # apply 前先跑一次检查，保证残差报告与质检状态一致
    result = run_check(args.image, args.chart, args.references,
                       model, qc_config=qc_cfg)
    _print_qc(result, title=f"校正前质检: {Path(args.image).name}")

    outputs = process_image(
        args.image, args.out, model, result, refs,
        make_comparison=not args.no_comparison,
    )
    g = outputs.pop("gamut_stats")
    print("\n=== 输出 ===")
    for k, v in outputs.items():
        print(f"  {k}: {v}")
    print(f"越界像素 {g['n_out_of_gamut']}/{g['n_total']} "
          f"({g['fraction'] * 100:.3f}%)，"
          f"高光截断 {g['n_above']}，暗部截断 {g['n_below']}，"
          f"最大越界幅度 {g['max_excess']:.4f}")
    print("校正图保持原尺寸、原位深与透明通道；越界值已在 corrected.png 截断，"
          "越界分布见 gamut.png")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="colorcard",
        description="本地色卡颜色校正工具（PNG / sRGB / 纯本地计算）",
    )
    p.add_argument("--version", action="version", version=__version__)
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("synth", help="生成合成测试数据集")
    s.add_argument("--out", required=True)
    s.add_argument("--bits", type=int, choices=[8, 16], default=8)
    s.add_argument("--exposure", type=float, default=1.25)
    s.add_argument("--no-alpha", action="store_true",
                   help="不生成带透明区域的 RGBA 图")
    s.set_defaults(func=cmd_synth)

    c = sub.add_parser("calibrate", help="从参考照拟合校正参数")
    c.add_argument("--image", required=True)
    c.add_argument("--chart", required=True)
    c.add_argument("--references", required=True)
    c.add_argument("--params", required=True, help="输出参数文件 .ccp.json")
    c.add_argument("--model", choices=["linear", "affine", "polynomial"],
                   default="affine")
    c.add_argument("--held-out", nargs="*", default=[],
                   help="保留不参与拟合的色块 id，用于独立验证")
    c.add_argument("--clip-high-threshold", type=float, default=None)
    c.add_argument("--std-max", type=float, default=None)
    c.set_defaults(func=cmd_calibrate)

    k = sub.add_parser("check", help="复用参数检查新照片，不重新拟合")
    k.add_argument("--image", required=True)
    k.add_argument("--chart", required=True)
    k.add_argument("--references", required=True)
    k.add_argument("--params", required=True)
    k.add_argument("--report", default=None)
    k.set_defaults(func=cmd_check)

    a = sub.add_parser("apply", help="套用参数校正照片并输出全部产物")
    a.add_argument("--image", required=True)
    a.add_argument("--chart", required=True)
    a.add_argument("--references", required=True)
    a.add_argument("--params", required=True)
    a.add_argument("--out", required=True)
    a.add_argument("--no-comparison", action="store_true")
    a.set_defaults(func=cmd_apply)
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except (ValueError, FileNotFoundError) as exc:
        print(f"[错误] {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
