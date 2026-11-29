"""命令行入口：

  python -m scanprep process <config.json>     按配置处理一张扫描件
  python -m scanprep makesample [--out DIR]    生成网格/弱线验证样本及配置
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from .pipeline import process
from .samples import make_all


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        prog="scanprep", description="展板扫描件排版前处理工具"
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_proc = sub.add_parser("process", help="按配置处理一张扫描件")
    p_proc.add_argument("config", help="配置 JSON 路径")

    p_sample = sub.add_parser("makesample", help="生成验证样本（网格 + 弱线）")
    p_sample.add_argument("--out", default="samples", help="样本输出目录（默认 samples/）")

    args = parser.parse_args(argv)

    if args.cmd == "makesample":
        made = make_all(args.out)
        for kind, paths in made.items():
            print(f"[{kind}] 样本图: {paths['image']}")
            print(f"[{kind}] 配置:   {paths['config']}")
        print("\n验证示例：")
        for kind, paths in made.items():
            print(f"  python -m scanprep process {paths['config']}")
        return 0

    if args.cmd == "process":
        result = process(args.config)
        for w in result.warnings:
            print(f"警告: {w}", file=sys.stderr)
        print("输出：")
        for kind, path in result.outputs.items():
            print(f"  {kind:10s} {path}")
        print(f"  {'report':10s} {result.report_path}")
        u = result.report["uncertain"]
        print(
            "未确信像素：过暗无依据 {dark_no_reference_pixels}，"
            "增益截断 {gain_clamped_pixels}，保护区重叠 {overlap_pixels}".format(**u)
        )
        return 1 if result.warnings else 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
