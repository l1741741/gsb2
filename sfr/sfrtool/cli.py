"""命令行入口。

子命令:
  measure        对一张线性灰度 PNG + 标注文件执行斜边清晰度测量
  generate-demo  生成同斜率、不同模糊/反极性/平移的合成图像与标注
  selftest       在合成图上跑整条管线并核对预期关系, 输出 PASS/FAIL

示例:
  python -m sfrtool measure shot.png rois.json -o out/
  python -m sfrtool generate-demo -d demo/
  python -m sfrtool selftest -d selftest/
"""

from __future__ import annotations

import argparse
import sys
import tempfile
from dataclasses import replace
from pathlib import Path

import numpy as np

from . import __version__
from .analyze import RegionResult, analyze_region
from .config import MeasurementConfig
from .io import load_gray_png, load_rois
from .report import (write_overlay, write_region_csv, write_report_md,
                     write_summary_csv, write_summary_json)
from .synth import theoretical_mtf50, write_demo_set


def _build_config(ns: argparse.Namespace) -> MeasurementConfig:
    base = MeasurementConfig()
    overrides = {k: v for k, v in vars(ns).items()
                 if k in base.__dict__ and v is not None}
    return replace(base, **overrides)


def cmd_measure(ns: argparse.Namespace) -> int:
    cfg = _build_config(ns)
    image = load_gray_png(ns.image)
    rois = load_rois(ns.rois)
    out = Path(ns.out)
    regions_dir = out / "regions"
    out.mkdir(parents=True, exist_ok=True)

    results: list[RegionResult] = []
    for roi in rois:
        res = analyze_region(image, roi, cfg, keep_pixels=ns.keep_pixels)
        write_region_csv(regions_dir, res, keep_pixels=ns.keep_pixels)
        results.append(res)
        status = "OK " if res.measurable else "FAIL"
        mtf50 = (f"MTF50={res.mtf.mtf50_cpp:.4f} cpp"
                 if res.mtf and res.mtf.mtf50_cpp is not None else
                 ("MTF50 未达到" if res.mtf and res.measurable else ""))
        print(f"[{status}] {roi.id}: "
              f"{'可测' if res.measurable else '不可测'} {mtf50}"
              + (f" | 原因: {'; '.join(res.reasons)}" if res.reasons else ""))

    write_summary_csv(out / "summary.csv", results)
    write_summary_json(out / "summary.json", image, cfg, results)
    write_overlay(out / "overlay.png", image, results)
    write_report_md(out / "report.md", image, cfg, results)
    n_ok = sum(r.measurable for r in results)
    print(f"\n共 {len(results)} 块选区, 可测 {n_ok}, 不可测 {len(results) - n_ok}")
    print(f"输出目录: {out.resolve()}")
    return 0


def cmd_generate_demo(ns: argparse.Namespace) -> int:
    paths = write_demo_set(ns.demo_dir, size=ns.size, angle_deg=ns.angle)
    print(f"已生成 {len(paths)} 个文件到 {Path(ns.demo_dir).resolve()}:")
    for k, p in sorted(paths.items()):
        print(f"  {k:16s} {p.name}")
    return 0


def cmd_selftest(ns: argparse.Namespace) -> int:
    keep = Path(ns.demo_dir) if ns.demo_dir else Path(tempfile.mkdtemp(prefix="sfr_selftest_"))
    paths = write_demo_set(keep)
    cfg = MeasurementConfig()
    rois = load_rois(paths["rois"])

    def run(name: str) -> RegionResult:
        img = load_gray_png(paths[name])
        return analyze_region(img, rois[0], cfg)

    sharp = run("edge_sharp_8")
    blur = run("edge_blur_8")
    sharp16 = run("edge_sharp_16")
    inverted = run("edge_inverted_8")
    shifted = run("edge_shifted_8")
    saturated = run("edge_saturated_8")
    double = run("edge_double_8")

    checks: list[tuple[str, bool, str]] = []

    def check(name: str, ok: bool, detail: str) -> None:
        checks.append((name, ok, detail))

    # 1) 主用例可测且量值落在理论值附近 (有限像素采样允许 10% 偏差)。
    for tag, r, sigma in (("8bit", sharp, 1.0), ("16bit", sharp16, 1.0)):
        ok_m = r.measurable and r.mtf is not None and r.mtf.mtf50_cpp is not None
        expect = theoretical_mtf50(sigma)
        err = (abs(r.mtf.mtf50_cpp - expect) / expect
               if ok_m else float("inf"))
        check(f"轻模糊边可测且 MTF50 接近理论值 ({tag})",
              bool(ok_m and err < 0.10),
              f"测得 {r.mtf.mtf50_cpp if ok_m else 'N/A'}, "
              f"理论 {expect:.4f}, 偏差 {err:.2%}" if ok_m else
              f"不可测: {'; '.join(r.reasons)}")

    # 2) 更重的模糊必须给出更低的 MTF50。
    check("重模糊边 MTF50 低于轻模糊边",
          blur.measurable and sharp.mtf.mtf50_cpp > blur.mtf.mtf50_cpp,
          f"sharp={sharp.mtf.mtf50_cpp:.4f} vs blur={blur.mtf.mtf50_cpp:.4f}")
    expect_blur = theoretical_mtf50(2.0)
    err_b = abs(blur.mtf.mtf50_cpp - expect_blur) / expect_blur
    check("重模糊边 MTF50 接近理论值",
          err_b < 0.10,
          f"测得 {blur.mtf.mtf50_cpp:.4f}, 理论 {expect_blur:.4f}, 偏差 {err_b:.2%}")

    # 3) 反极性: MTF50 基本不变, ESF 关于中点镜像。
    m50_a, m50_b = sharp.mtf.mtf50_cpp, inverted.mtf.mtf50_cpp
    check("反极性后 MTF50 差异 < 2%",
          inverted.measurable and abs(m50_a - m50_b) / m50_a < 0.02,
          f"正向 {m50_a:.4f} vs 反向 {m50_b:.4f}, "
          f"差 {abs(m50_a - m50_b):.2e} cpp")
    check("反极性 ESF 镜像差 < 0.02 (归一化强度)",
          _esf_mirror_error(sharp, inverted) < 0.02,
          f"最大镜像差 {_esf_mirror_error(sharp, inverted):.4f}")

    # 4) 亚像素平移 0.6px: 采样网格右移等价于边左移, 截距变化应≈ -0.6。
    dx = shifted.fit.intercept - sharp.fit.intercept
    check("平移后拟合截距变化 ≈ -0.6 px (误差 < 0.15px)",
          abs(dx - (-0.6)) < 0.15,
          f"截距变化 {dx:.3f} px")
    dm50 = abs(shifted.mtf.mtf50_cpp - sharp.mtf.mtf50_cpp)
    check("平移前后 MTF50 差异 < 3% 且可量化",
          dm50 / sharp.mtf.mtf50_cpp < 0.03,
          f"差异 {dm50:.2e} cpp ({dm50 / sharp.mtf.mtf50_cpp:.2%})")

    # 5) 饱和与双条边必须判不可测。
    check("削顶饱和边判为不可测",
          not saturated.measurable,
          "; ".join(saturated.reasons) or "未给出原因")
    check("双条边判为不可测",
          not double.measurable,
          "; ".join(double.reasons) or "未给出原因")

    # 6) 报告频率范围与奈奎斯特口径。
    check("可用频率上限不超过奈奎斯特 0.5 cpp",
          sharp.mtf.usable_frequency_cpp <= cfg.max_frequency_cpp + 1e-12,
          f"上限 {sharp.mtf.usable_frequency_cpp:.4f} cpp")

    width = max(len(c[0]) for c in checks)
    n_fail = 0
    print(f"自测工作目录: {keep.resolve()}\n")
    for name, ok, detail in checks:
        n_fail += 0 if ok else 1
        print(f"[{'PASS' if ok else 'FAIL'}] {name.ljust(width)}  {detail}")
    print(f"\n{len(checks) - n_fail}/{len(checks)} 通过")
    if ns.demo_dir:
        print(f"合成图与中间结果保留在: {keep.resolve()}")
    return 1 if n_fail else 0


def _esf_mirror_error(r1: RegionResult, r2: RegionResult) -> float:
    """两条 ESF 在共同距离网格上关于中点镜像后的最大强度差。

    r2 是 r1 的反极性版本, 理论上 ESF2(d) = dark+light - ESF1(d);
    合成图取 dark+light=1.0, 故比较 ESF1(d) 与 1-ESF2(d)。
    np.interp 要求 x 严格递增, 不能直接传反转数组。
    """
    e1, e2 = r1.esf, r2.esf
    grid = e1.bin_centers
    v1 = np.interp(grid, e1.bin_centers, e1.mean)
    v2 = np.interp(grid, e2.bin_centers, e2.mean)
    return float(np.max(np.abs(v1 - (1.0 - v2))))


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="sfrtool",
        description="斜边清晰度 (SFR/MTF) 测量: 输入线性灰度 PNG 与人工斜边选框")
    p.add_argument("--version", action="version", version=f"sfrtool {__version__}")
    sub = p.add_subparsers(dest="command", required=True)

    m = sub.add_parser("measure", help="执行斜边测量")
    m.add_argument("image", help="8/16 位线性灰度 PNG")
    m.add_argument("rois", help="选框标注 (.json 或 .csv)")
    m.add_argument("-o", "--out", default="sfr_out", help="输出目录")
    m.add_argument("--keep-pixels", action="store_true",
                   help="逐区 CSV 额外写入每个原始像素的边距离与强度")
    _add_threshold_args(m)
    m.set_defaults(func=cmd_measure)

    g = sub.add_parser("generate-demo", help="生成合成斜边图与标注")
    g.add_argument("-d", "--demo-dir", default="demo_edges", help="输出目录")
    g.add_argument("--size", type=int, default=256)
    g.add_argument("--angle", type=float, default=5.0, help="边与坐标轴夹角(度)")
    g.set_defaults(func=cmd_generate_demo)

    s = sub.add_parser("selftest", help="合成图自测")
    s.add_argument("-d", "--demo-dir", default=None,
                   help="保留合成图的目录; 不给则使用临时目录")
    s.set_defaults(func=cmd_selftest)
    return p


def _add_threshold_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--min-contrast", type=float, default=None,
                   dest="min_contrast", help="对比不足门限 (归一化, 默认 0.10)")
    p.add_argument("--max-saturation-fraction", type=float, default=None,
                   dest="max_saturation_fraction",
                   help="触顶/触底像素占比门限 (默认 0.05)")
    p.add_argument("--bins-per-pixel", type=int, default=None,
                   dest="bins_per_pixel", help="ESF 每像素采样箱数 (默认 4)")
    p.add_argument("--max-edge-angle-deg", type=float, default=None,
                   dest="max_edge_angle_deg", help="斜边最大夹角(度, 默认 10)")
    p.add_argument("--mtf-noise-floor", type=float, default=None,
                   dest="mtf_noise_floor", help="可用频率的 MTF 噪声门限(默认 0.05)")


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    ns = parser.parse_args(argv)
    return ns.func(ns)


if __name__ == "__main__":
    sys.exit(main())
