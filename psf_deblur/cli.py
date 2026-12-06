"""命令行入口: python -m psf_deblur <command> ..."""
from __future__ import annotations

import argparse
import json
import sys

from .config import ConfigError, load_config_file
from .pipeline import run_config_path
from .samplegen import main as sample_main


def cmd_run(args) -> int:
    summary = run_config_path(args.config)
    print("=" * 72)
    print(f"[{summary['name']}] 完成 → {summary['config']['output_dir']}")
    print(f"  对照图: {summary['artifacts']['comparison']} / 诊断: {summary['artifacts']['diagnostics']}")
    print(f"  报告:   {summary['artifacts']['report']} / 统计: {summary['artifacts']['stats']}")
    print("  各档残差 RMS(归一) 与裁剪像素:")
    for r in summary["strengths"]:
        c = r["clip"]
        print(f"    - {r['label']:<16s} lambda={r['lambda']:<10g} "
              f"rmse={r['residual']['rmse_norm']:.5f} "
              f"clip={c['clipped_total_pixels']:>6d} "
              f"(low {c['clipped_below_zero_pixels']}/high {c['clipped_above_max_pixels']})")
    return 0


def cmd_validate(args) -> int:
    try:
        cfg = load_config_file(args.config)
    except ConfigError as e:
        print("配置校验失败:")
        for msg in e.errors:
            print("  ✗", msg)
        return 2
    print("配置校验通过:")
    print(json.dumps({
        "name": cfg.name,
        "image": cfg.image_path,
        "psf": cfg.psf_path,
        "origin": list(cfg.origin),
        "strengths": cfg.strengths,
        "boundary": cfg.boundary,
        "roi": list(cfg.roi) if cfg.roi else None,
        "output_dir": cfg.output_dir,
    }, ensure_ascii=False, indent=2))
    # 进一步做核校验(空/负/原点范围)
    from .psf import load_kernel_array, validate_and_normalize_psf
    try:
        raw = load_kernel_array(cfg.psf_path)
        _, diag = validate_and_normalize_psf(raw, cfg.origin, cfg.psf_normalization)
    except ConfigError as e:
        print("核校验失败:")
        for msg in e.errors:
            print("  ✗", msg)
        return 2
    except Exception as e:  # noqa: BLE001
        print("核校验失败:")
        print("  ✗", str(e))
        return 2
    print("核校验通过:", json.dumps({k: v for k, v in diag.items() if k != "reach"},
                                    ensure_ascii=False))
    return 0


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog="psf_deblur",
        description="固定相机方向性拖影的本地 PSF 正则复原工具(8/16 位灰度 PNG)",
    )
    sub = ap.add_subparsers(dest="command", required=True)

    p_run = sub.add_parser("run", help="按 JSON 配置运行复原流程")
    p_run.add_argument("--config", required=True, help="配置 JSON 路径")
    p_run.set_defaults(func=cmd_run)

    p_val = sub.add_parser("validate", help="只校验配置与核(不跑复原)")
    p_val.add_argument("--config", required=True)
    p_val.set_defaults(func=cmd_validate)

    p_sample = sub.add_parser("make-sample", help="生成不对称拖影合成样例")
    p_sample.add_argument("--out", default="samples/asymmetric")
    p_sample.add_argument("--seed", type=int, default=42)
    p_sample.set_defaults(func=lambda a: sample_main(["--out", a.out, "--seed", str(a.seed)]))

    p_pos = sub.add_parser("position-check", help="核原点偏移的复原位置检查")
    p_pos.add_argument("--sample", default="samples/asymmetric", help="样例目录(含 manifest)")
    p_pos.add_argument("--out", default="output/position_check")
    p_pos.add_argument("--lam", type=float, default=1e-2, help="检查用正则强度 λ")
    p_pos.set_defaults(func=lambda a: _run_position(a))

    p_bnd = sub.add_parser("boundary-check", help="mirror/edge/zero/wrap 边界模式对照与右缘泄漏量化")
    p_bnd.add_argument("--sample", default="samples/asymmetric")
    p_bnd.add_argument("--out", default="output/boundary_check")
    p_bnd.add_argument("--lam", type=float, default=1e-2)
    p_bnd.set_defaults(func=lambda a: _run_boundary(a))
    return ap


def _run_position(a):
    from .position_check import run_position_check
    res = run_position_check(a.sample, a.out, lam=a.lam)
    print(json.dumps(res["summary"], ensure_ascii=False, indent=2))
    return 0


def _run_boundary(a):
    from .boundary_check import run_boundary_check
    run_boundary_check(a.sample, a.out, lam=a.lam)
    return 0


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except ConfigError as e:
        print(str(e), file=sys.stderr)
        return 2
    except FileNotFoundError as e:
        print(f"文件不存在: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
