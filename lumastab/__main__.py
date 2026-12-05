"""命令行入口。

用法：
  python3 -m lumastab synth  -o demo_out                 # 重建自带短片与表格
  python3 -m lumastab run    -i in.mp4 -b boxes.csv \
                             [-r ranges.csv] -o out_dir  # 稳亮处理
  python3 -m lumastab probe  -i in.mp4                   # 只看流信息
"""

from __future__ import annotations

import argparse
import json
import sys

from .analyze import AnalysisParams
from .ffutil import probe
from .pipeline import run_pipeline
from .synth import build_synth


def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="lumastab",
        description="本地灯具闪变稳亮工具（Python 标准库 + 本机 ffmpeg）",
    )
    sub = p.add_subparsers(dest="cmd", required=True)

    ps = sub.add_parser("synth", help="生成可重建的测试短片与取样/区间表格")
    ps.add_argument("-o", "--out", required=True, help="输出目录")

    pr = sub.add_parser("run", help="按取样框和区间表执行稳亮")
    pr.add_argument("-i", "--input", required=True, help="输入 MP4（固定帧率、8 位 SDR）")
    pr.add_argument("-b", "--boxes", required=True, help="取样框 CSV：name,x,y,w,h")
    pr.add_argument("-r", "--ranges", help="区间 CSV：start,end,type,note（可省略）")
    pr.add_argument("-o", "--out", required=True, help="输出目录")
    pr.add_argument("--min-boxes", type=int, default=2,
                    help="每帧最少有效框数，低于则保留原亮度（默认 2）")
    pr.add_argument("--strict-min", action="store_true",
                    help="框总数低于 min-boxes 时整段保留原亮度；"
                         "默认降级为单框低可信估计并在报告中标注")
    pr.add_argument("--z-threshold", type=float, default=5.0,
                    help="单框离群剔除的稳健 z 阈值（默认 5）")
    pr.add_argument("--consensus-tol", type=float, default=0.12,
                    help="跨框增益一致性容差（默认 0.12）")
    pr.add_argument("--slow-window", type=int, default=17,
                    help="慢趋势滚动中位数窗口（帧，默认 17，先去毛刺）")
    pr.add_argument("--lowpass-window", type=int, default=9,
                    help="慢趋势滑动均值窗口（帧，默认 9；应不短于闪变周期）")
    pr.add_argument("--factor-cap", type=float, default=1.5,
                    help="单帧修正因子硬上限（默认 1.5）")
    pr.add_argument("--crf", type=int, default=10, help="x264 CRF（默认 10）")

    pp = sub.add_parser("probe", help="打印视频流信息")
    pp.add_argument("-i", "--input", required=True)
    return p


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)

    if args.cmd == "probe":
        print(json.dumps(probe(args.input), ensure_ascii=False, indent=2,
                         default=str))
        return 0

    if args.cmd == "synth":
        paths = build_synth(args.out)
        print("已生成合成短片与配套表格：")
        for k, v in paths.items():
            print(f"  {k:8s} {v}")
        return 0

    params = AnalysisParams(
        min_boxes=args.min_boxes,
        strict_min=args.strict_min,
        z_threshold=args.z_threshold,
        consensus_tol=args.consensus_tol,
        slow_window=args.slow_window,
        lowpass_window=args.lowpass_window,
        factor_cap=args.factor_cap,
    )
    result = run_pipeline(
        args.input, args.boxes, args.ranges, args.out, params, crf=args.crf
    )
    print("处理完成，产物：")
    for k in ("output", "mask", "compare", "adjustments",
              "box_samples", "curve", "report"):
        print(f"  {k:11s} {result[k]}")
    for w in result["analysis"].warnings:
        print(f"[告警] {w}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
