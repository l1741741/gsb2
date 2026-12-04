"""命令行入口：``python -m filmcorrect``。

示例
----
用 CSV 清单批量处理（推荐，可按底片指定校准组）::

    python -m filmcorrect --manifest examples/demo/inputs/manifest.csv \\
        -o examples/demo/outputs --invert --preview

单组直接调用::

    python -m filmcorrect \\
        --negative scans/neg_01.png scans/neg_02.png \\
        --dark cal/dark_*.png --light cal/light_*.png \\
        -o out/ --invert --problem-policy inpaint

退出码：0 成功；2 配置/输入/尺寸/覆盖等可预期错误；1 其他运行错误。
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from . import __version__
from .errors import FilmCorrectError
from .pipeline import run_pipeline
from .plan import RunOptions, build_cli_plan, load_manifest


def _flatten(values: list[list[str]]) -> list[str]:
    out: list[str] = []
    for group in values:
        out.extend(group)
    return out


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="filmcorrect",
        description="灯箱翻拍黑白底片的离线不均匀校正：暗场扣除 + 亮场平场 + "
                    "稳健多帧合成 + 问题像素标注/补齐 + 整组统一黑白点反相。",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    src = p.add_mutually_exclusive_group(required=True)
    src.add_argument("--manifest", "-m",
                    help="CSV/JSON 清单路径（清单内指定底片、校准图与分组）")
    src.add_argument("--negative", "-n", action="append", nargs="+",
                     default=[], metavar="PNG",
                     help="底片 PNG（可多次给出，支持通配符；直连模式）")

    p.add_argument("--dark", "-d", action="append", nargs="+", default=[],
                  metavar="PNG", help="暗场 PNG，一张或多张（直连模式）")
    p.add_argument("--light", "-l", action="append", nargs="+", default=[],
                   metavar="PNG", help="亮场 PNG，一张或多张（直连模式）")
    p.add_argument("--group", default="default",
                   help="直连模式下校准组名称")
    p.add_argument("-o", "--output-dir", required=True,
                   help="输出目录（不存在会创建；与输入目录重合也不会覆盖原件）")

    orient = p.add_mutually_exclusive_group()
    orient.add_argument("--invert", action="store_true",
                        help="输出反相到正片（整组共用同一对黑白点）")
    orient.add_argument("--keep-negative-orientation", action="store_true",
                        help="保持底片方向输出（默认；不做色调拉伸）")

    p.add_argument("--problem-policy", choices=["keep", "inpaint"],
                   default="keep",
                   help="问题像素处置：keep=保留原始 DN；inpaint=邻域补齐")
    p.add_argument("--inpaint-iterations", type=int, default=256,
                   help="邻域补齐的最大逐层迭代次数")

    p.add_argument("--flat-min-ratio", type=float, default=0.03,
                   help="平场信号低于 R*该比例 判为亮暗场过近")
    p.add_argument("--flat-min-abs", type=float, default=0.002,
                   help="平场信号归一化绝对下限")
    p.add_argument("--sat-frac", type=float, default=1.0,
                   help="像素达到满量程*该比例视为饱和（默认 1.0=仅撞满量程）")
    p.add_argument("--edge-margin", type=int, default=-1,
                   help="缺边检测外缘带宽（像素）；-1=自动约 2%% 短边，0=关闭")
    p.add_argument("--edge-flat-ratio", type=float, default=0.35,
                   help="边缘带内平场低于 R*该比例 标记为缺边/过暗角")

    p.add_argument("--black-pct", type=float, default=0.5,
                   help="整组反相黑白点：反相域黑位百分位")
    p.add_argument("--white-pct", type=float, default=99.5,
                   help="整组反相黑白点：反相域白位百分位")
    p.add_argument("--neg-black-dn", type=int, default=None,
                   help="强制黑白点：校正后底片域映射到正片黑的 DN（亮端）")
    p.add_argument("--neg-white-dn", type=int, default=None,
                   help="强制黑白点：校正后底片域映射到正片白的 DN（暗端）")

    p.add_argument("--preview", action="store_true",
                   help="额外为每张图写 8 位预览 PNG（与正式输出同一黑白点）")
    p.add_argument("--no-align-light-gain", action="store_true",
                   help="关闭亮场逐帧保守全局增益对齐")
    p.add_argument("--version", action="version",
                   version=f"filmcorrect {__version__}")
    return p


def main(argv: list[str] | None = None) -> int:
    if argv is None:
        argv = sys.argv[1:]
    parser = build_parser()
    args = parser.parse_args(argv)

    try:
        if not (0.0 < args.sat_frac <= 1.0):
            raise FilmCorrectError("--sat-frac 必须在 (0, 1] 之间")
        if not (0.0 <= args.black_pct < args.white_pct <= 100.0):
            raise FilmCorrectError(
                "需要 0 <= --black-pct < --white-pct <= 100"
            )
        if args.inpaint_iterations < 1:
            raise FilmCorrectError("--inpaint-iterations 必须 >= 1")
        if args.neg_black_dn is not None or args.neg_white_dn is not None:
            if args.neg_black_dn is None or args.neg_white_dn is None:
                raise FilmCorrectError(
                    "--neg-black-dn 与 --neg-white-dn 必须同时给出"
                )

        if args.manifest:
            plan = load_manifest(args.manifest)
        else:
            plan = build_cli_plan(
                _flatten(args.negative),
                _flatten(args.dark),
                _flatten(args.light),
                group_name=args.group,
            )

        opts = RunOptions(
            output_dir=Path(args.output_dir),
            invert=bool(args.invert),
            problem_policy=args.problem_policy,
            inpaint_iterations=args.inpaint_iterations,
            flat_min_ratio=args.flat_min_ratio,
            flat_min_abs=args.flat_min_abs,
            sat_frac=args.sat_frac,
            edge_margin=args.edge_margin,
            edge_flat_ratio=args.edge_flat_ratio,
            black_pct=args.black_pct,
            white_pct=args.white_pct,
            neg_black_dn=args.neg_black_dn,
            neg_white_dn=args.neg_white_dn,
            preview=args.preview,
            align_light_gain=not args.no_align_light_gain,
        )

        report = run_pipeline(plan, opts, command_args=argv)
    except FilmCorrectError as exc:
        print(f"[filmcorrect] 错误: {exc}", file=sys.stderr)
        return 2
    except (ValueError, OSError) as exc:
        print(f"[filmcorrect] 错误: {exc}", file=sys.stderr)
        return 2

    out = Path(opts.output_dir).resolve()
    print(f"[filmcorrect] 完成：{len(report['negatives'])} 张底片，输出目录 {out}")
    for rec in report["negatives"]:
        mc = rec["mask_counts"]
        cv0 = rec["stats"]["block_cv_input"]
        cv1 = rec["stats"]["block_cv_corrected_negative"]
        print(
            f"  - {Path(rec['source']).name} [{rec['group']}] "
            f"{'正片' if rec['inverted'] else '底片方向'} "
            f"问题像素 {mc['problem_total']} "
            f"({mc['problem_total'] / max(1, mc['total_pixels']) * 100:.2f}%) "
            f"块均值CV {cv0:.4f} → {cv1:.4f}"
        )
        print(f"      校正图: {rec['outputs']['corrected']}")
        print(f"      问题图: {rec['outputs']['problem_map']} / "
              f"{rec['outputs']['mask']}")
    if report["black_white_points"]:
        for gname, pts in report["black_white_points"].items():
            print(
                f"  黑白点[{gname}] 来源={pts['source']} "
                f"黑位={pts['black_point_norm']:.4f} "
                f"白位={pts['white_point_norm']:.4f} "
                f"(底片DN 黑端 {pts['black_point_in_corrected_negative_dn']:.1f}, "
                f"白端 {pts['white_point_in_corrected_negative_dn']:.1f})"
            )
    print(f"  运行清单: {report['_manifest_written']}")
    print(f"  逐张统计: {report['_csv_written']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
