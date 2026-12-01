"""colorcal 命令行。

用法示例：

    # 1) 从一张参考照拟合可复用参数
    python -m colorcal.cli calibrate \
        --chart data/chart_colorchecker24.csv \
        --image demo/images/photo_ref.png \
        --outdir demo/output/ref_cal

    # 2) 把参数复用到新一批照片（每张图配自己坐标的色块表）
    python -m colorcal.cli apply \
        --calibration demo/output/ref_cal/calibration.json \
        --chart demo/charts/chart_exposure.json \
        --image demo/images/photo_exposure.png \
        --image demo/images/photo_highlight.png \
        --outdir demo/output/batch

    # 3) 查看颜色/通道约定
    python -m colorcal.cli conventions
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from . import CONVENTIONS, __version__
from .chart import ChartError
from .model import InsufficientSamplesError
from .pipeline import calibrate, run_batch, run_batch_pairs


def _print_conventions() -> None:
    print(f"colorcal v{__version__} —— 颜色与透明通道约定\n")
    for key, value in CONVENTIONS.items():
        print(f"[{key}]")
        print(f"  {value}\n")


def _cmd_calibrate(args: argparse.Namespace) -> int:
    print(f"[calibrate] 色块表: {args.chart}")
    print(f"[calibrate] 参考照: {args.image}")
    try:
        summary = calibrate(
            chart_path=args.chart,
            image_path=args.image,
            outdir=args.outdir,
            min_samples=args.min_samples,
            inset_frac=args.inset,
        )
    except (ChartError, InsufficientSamplesError, FileNotFoundError,
            ValueError) as exc:
        print(f"\n[停止] 无法完成校正: {exc}", file=sys.stderr)
        print("已在输出目录写出 quality_report.json / patch_report.csv，"
              "请按其中原因处理色块后重试；工具不会凭空补色。", file=sys.stderr)
        return 2
    cm = summary["counts"]
    fm = summary["fit_metrics"]
    hm = summary["holdout_metrics"]
    print("\n[calibrate] 完成。")
    print(f"  色块: 共 {cm['total']}，参与拟合 {cm['fit']}，"
          f"保留块 {cm['holdout']}，不可用剔除 {cm['excluded']}")
    if summary["excluded"]:
        for e in summary["excluded"]:
            print(f"    - {e['patch_id']}: {'; '.join(e['reasons'])}")
    print(f"  拟合块   RMSE={fm['rgb_rmse']}  "
          f"ΔE2000 mean={fm['de2000_mean']} max={fm['de2000_max']}")
    if hm["n"]:
        print(f"  保留块   ΔE2000 mean={hm['de2000_mean']} "
              f"max={hm['de2000_max']}（未参与拟合）")
    g = summary["gamut"]
    print(f"  超范围像素: {g['out_of_range_pixels']} "
          f"({g['out_of_range_fraction']:.3%}) -> gamut.png")
    print(f"  参数文件: {summary['calibration']}")
    print(f"  输出目录: {summary['outdir']}")
    return 0


def _resolve_chart_pairs(chart_arg: str, images: list[Path]
                         ) -> list[tuple[Path, Path]]:
    """--chart 给文件时所有照片共用；给目录时按 <图片同名>.json/.csv 匹配。"""
    chart_path = Path(chart_arg)
    pairs: list[tuple[Path, Path]] = []
    if chart_path.is_dir():
        for img in images:
            matched = None
            for ext in (".json", ".csv"):
                candidate = chart_path / f"{img.stem}{ext}"
                if candidate.exists():
                    matched = candidate
                    break
            if matched is None:
                raise ChartError(
                    f"色块表目录 {chart_path} 中找不到与图片 {img.name} 同名的 "
                    f"色块表（期望 {img.stem}.json 或 {img.stem}.csv）")
            pairs.append((img, matched))
    else:
        if not chart_path.exists():
            raise ChartError(f"色块表不存在: {chart_path}")
        pairs = [(img, chart_path) for img in images]
    return pairs


def _cmd_apply(args: argparse.Namespace) -> int:
    images = [Path(p) for p in args.image]
    missing = [str(p) for p in images if not p.exists()]
    if missing:
        for m in missing:
            print(f"[错误] 图片不存在: {m}", file=sys.stderr)
        return 2
    print(f"[apply] 参数: {args.calibration}")
    print(f"[apply] 色块表: {args.chart}"
          + ("（目录模式：按图片同名匹配）" if Path(args.chart).is_dir() else ""))
    print(f"[apply] 照片 {len(images)} 张，曝光对齐模式: {args.exposure_normalize}")
    try:
        pairs = _resolve_chart_pairs(args.chart, images)
        if Path(args.chart).is_dir():
            batch = run_batch_pairs(
                calibration_path=args.calibration,
                pairs=[(str(img), str(ch)) for img, ch in pairs],
                outdir=args.outdir,
                exposure_mode=args.exposure_normalize,
                inset_frac=args.inset,
            )
        else:
            batch = run_batch(
                calibration_path=args.calibration,
                chart_path=args.chart,
                image_paths=images,
                outdir=args.outdir,
                exposure_mode=args.exposure_normalize,
                inset_frac=args.inset,
            )
    except (ChartError, InsufficientSamplesError, FileNotFoundError,
            ValueError) as exc:
        print(f"\n[停止] 批处理失败: {exc}", file=sys.stderr)
        return 2
    print("\n[apply] 每张照片结果：")
    for row in batch["rows"]:
        print(f"  - {row['image']} [{row['chart_id']}]: 状态={row['status']} "
              f"可用块={row['usable_patches']}/{row['total_patches']} "
              f"剔除={row['excluded_patches']} "
              f"保留块ΔE2000均值={row['holdout_de2000_mean']} "
              f"相对校准基线漂移={row['holdout_de_drift_vs_calib']} "
              f"超范围像素={row['gamut_pixels']}")
    print(f"\n  汇总表: {Path(batch['outdir']) / 'batch_summary.csv'}")
    print(f"  输出目录: {batch['outdir']}")
    # 任一张状态为 no_holdout 不算失败；drift 也返回 0（报告本身就是要揭示漂移）
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="colorcal",
        description="本地博物馆色卡校正工具：读入带坐标色块表+参考色+PNG，"
                    "识别不可用色块，拟合可复用仿射校正参数，输出残差与超范围图。")
    parser.add_argument("--version", action="version", version=f"colorcal {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    p_cal = sub.add_parser("calibrate", help="从一张参考照拟合校正参数")
    p_cal.add_argument("--chart", required=True, help="色块表（.json/.csv，带坐标与参考色）")
    p_cal.add_argument("--image", required=True, help="参考照 PNG")
    p_cal.add_argument("--outdir", required=True, help="输出目录")
    p_cal.add_argument("--min-samples", type=int, default=6,
                       help="参与拟合的最少可用色块数（默认 6，硬下限 4）")
    p_cal.add_argument("--inset", type=float, default=0.18,
                       help="ROI 内缩比例（默认 0.18，避开色块边缘）")
    p_cal.set_defaults(func=_cmd_calibrate)

    p_app = sub.add_parser("apply", help="用已保存参数校正一批照片并出残差报告")
    p_app.add_argument("--calibration", required=True, help="calibration.json")
    p_app.add_argument("--chart", required=True,
                       help="本批照片对应的色块表（坐标需与照片匹配）")
    p_app.add_argument("--image", required=True, nargs="+", help="待校正 PNG（可多张）")
    p_app.add_argument("--outdir", required=True, help="输出目录")
    p_app.add_argument("--inset", type=float, default=0.18, help="ROI 内缩比例")
    p_app.add_argument("--exposure-normalize",
                       choices=("off", "gray"), default="off",
                       help="gray=用中性灰块估计并对齐批次曝光漂移（默认 off，"
                            "严格复用参考照参数，漂移由残差报告揭示）")
    p_app.set_defaults(func=_cmd_apply)

    p_conv = sub.add_parser("conventions", help="打印颜色与透明通道约定")
    p_conv.set_defaults(func=lambda _args: (_print_conventions(), 0)[1])
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
