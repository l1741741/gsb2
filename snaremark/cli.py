"""snaremark 命令行入口。

子命令:
  gen-samples   生成三种节奏 WAV 小样 + 正/负参考 + 真值
  detect         对一条 WAV 做标点/打分/分段交接，输出 CSV/ clips / manifest / HTML
  query          按查询窗定位全片时间并校验报告与短音频边界
  evaluate       用真值 CSV 评估召回/误报
  demo           一键跑通三种小样的完整对照
  init-params    写出可调参数 JSON 模板
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from . import __version__
from .demo import print_demo_summary, run_demo
from .detect import DetectParams
from .evaluate import evaluate, format_eval
from .pipeline import analyze, write_run
from .query import format_query_report, query_manifest
from .synthesize import generate_samples


def _parse_pair(text: str) -> tuple[float, float]:
    parts = [x.strip() for x in str(text).replace(",", ":").split(":")]
    if len(parts) != 2:
        raise argparse.ArgumentTypeError("需要形如 0.40,0.62 的两个数")
    return float(parts[0]), float(parts[1])


def _add_detect_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--wav", required=True, help="输入 44.1/48k、16-bit、单声道 PCM WAV")
    p.add_argument("--ref", action="append", default=[],
                   help="正军鼓参考 WAV，可重复传入多枚")
    p.add_argument("--neg-ref", action="append", default=[],
                   help="明确不该报的参考段（如踩镲），可重复")
    p.add_argument("--out", required=True, help="输出目录")
    p.add_argument("--params", help="检测参数 JSON（字段同 init-params 输出）")
    p.add_argument("--threshold", type=float, help="融合分接受阈值（默认 0.50）")
    p.add_argument("--min-gap", type=float, help="最短击打间隔秒（默认 0.05）")
    p.add_argument("--lead", type=float, help="导出短 WAV 前导秒（默认 0.06）")
    p.add_argument("--tail", type=float, help="导出短 WAV 尾长秒（默认 0.35）")
    p.add_argument("--start", type=float, help="大致工作区间起点（秒，全片坐标）")
    p.add_argument("--end", type=float, help="大致工作区间终点（秒，全片坐标）")
    p.add_argument("--start-sample", type=int, help="工作区间起点（采样号，优先于 --start）")
    p.add_argument("--end-sample", type=int, help="工作区间终点（采样号，优先于 --end）")
    p.add_argument("--w-onset", type=float, help="起音强度权重")
    p.add_argument("--w-ref", type=float, help="正参考匹配权重")
    p.add_argument("--w-neg", type=float, help="负参考惩罚权重")
    p.add_argument("--ambiguity-margin", type=float, help="正/负分差小于此值打回听标签")
    p.add_argument("--compare-thresholds", type=_parse_pair,
                   help="阈值前后对照，如 0.40,0.62（写出 threshold_compare.csv）")
    p.add_argument("--no-html", action="store_true", help="不生成 HTML 报告")


def _params_from_args(args: argparse.Namespace) -> DetectParams:
    params = DetectParams.from_json(args.params)
    overrides = {
        "threshold": args.threshold, "min_gap": args.min_gap,
        "lead": args.lead, "tail": args.tail,
        "start": args.start, "end": args.end,
        "start_sample": args.start_sample, "end_sample": args.end_sample,
        "w_onset": args.w_onset, "w_ref": args.w_ref, "w_neg": args.w_neg,
        "ambiguity_margin": args.ambiguity_margin,
    }
    for key, value in overrides.items():
        if value is not None:
            setattr(params, key, value)
    return params


def _cmd_gen_samples(args: argparse.Namespace) -> int:
    manifest = generate_samples(args.out)
    print(f"已生成样例到 {Path(args.out).resolve()}")
    for t in manifest["takes"]:
        print(f"  - {t['wav']} ({t['sample_rate']} Hz, {t['n_events']} 事件, "
              f"峰值 {t['peak_float']:.3f}, 硬削波样本 {t['hard_clipped_samples']})")
    print(f"  - refs/ 下含正军鼓参考 ×6 与负踩镲参考 ×2（两种采样率）")
    print(f"  - SAMPLE_MANIFEST.json 含每轨建议参数与真值路径")
    return 0


def _cmd_init_params(args: argparse.Namespace) -> int:
    path = Path(args.out)
    path.write_text(json.dumps(DetectParams().to_dict(), ensure_ascii=False, indent=2),
                    encoding="utf-8")
    print(f"参数模板已写出: {path.resolve()}")
    return 0


def _cmd_detect(args: argparse.Namespace) -> int:
    params = _params_from_args(args)
    result = analyze(args.wav, args.ref, args.neg_ref, params)
    outputs = write_run(
        args.out, result,
        compare_thresholds=args.compare_thresholds,
        write_html=not args.no_html)

    print(f"检测完成: {Path(args.wav).name} @ {result.audio.sample_rate}Hz")
    print(f"  工作区间样本: {result.range_samples}")
    print(f"  候选 {len(result.candidates)} -> 接受 {len(result.accepted)} / "
          f"阈值过滤 {sum(1 for c in result.candidates if c.decision=='filtered_threshold')} / "
          f"间隔抑制 {sum(1 for c in result.candidates if c.decision=='suppressed_gap')}")
    review = [c for c in result.candidates if c.tags]
    if review:
        print(f"  带人工回听标签候选 {len(review)} 个:")
        for c in review:
            print(f"    {c.cid} t={c.onset_time_s:.3f}s score={c.match_score:.3f} "
                  f"tags={';'.join(c.tags)}")
    if result.reference_tags:
        print(f"  参考集告警: {';'.join(result.reference_tags)}")
    if outputs.compare_summary:
        c = outputs.compare_summary
        print(f"  阈值对照 {c['low']:.2f}->{c['high']:.2f}: "
              f"通过 {c['pass_low']}->{c['pass_high']}，"
              f"抬阈值过滤 {c['filtered_by_raise']} 个（见 threshold_compare.csv）")
    if outputs.overlaps:
        print(f"  近距打点片段重叠对 {len(outputs.overlaps)} 组（各自 WAV 已保留并在 CSV 注明）")
    print(f"  输出目录: {outputs.out_dir.resolve()}")
    print(f"    candidates.csv / hits.csv / manifest.json / clips/")
    if outputs.report_html:
        print(f"    交互报告: {outputs.report_html.resolve()}")
    return 0


def _cmd_query(args: argparse.Namespace) -> int:
    if args.window:
        a, b = _parse_pair(args.window)
        qr = query_manifest(args.manifest, window=(a, b), include_all=args.all,
                            out_csv=args.out)
    else:
        a, b = _parse_pair(args.samples)
        qr = query_manifest(args.manifest, window_samples=(int(a), int(b)),
                           include_all=args.all, out_csv=args.out)
    print(format_query_report(qr))
    return 0 if qr.aligned else 2


def _cmd_evaluate(args: argparse.Namespace) -> int:
    res = evaluate(args.hits, args.truth, tolerance_ms=args.tol_ms, out_json=args.out)
    print(format_eval(res))
    return 0


def _cmd_demo(args: argparse.Namespace) -> int:
    summary = run_demo(args.workdir)
    print_demo_summary(summary)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="snaremark", description="离线近距离军鼓标点与分段交接工具")
    parser.add_argument("--version", action="version", version=f"snaremark {__version__}")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_gen = sub.add_parser("gen-samples", help="生成三种节奏小样与参考/真值")
    p_gen.add_argument("--out", default="samples", help="输出目录（默认 samples）")
    p_gen.set_defaults(func=_cmd_gen_samples)

    p_init = sub.add_parser("init-params", help="写出可调参数 JSON 模板")
    p_init.add_argument("--out", default="params.json")
    p_init.set_defaults(func=_cmd_init_params)

    p_det = sub.add_parser("detect", help="对一条 WAV 执行检测与交接输出")
    _add_detect_args(p_det)
    p_det.set_defaults(func=_cmd_detect)

    p_q = sub.add_parser("query", help="查询窗定位与边界对齐校验")
    p_q.add_argument("--manifest", required=True, help="detect 写出的 manifest.json")
    g = p_q.add_mutually_exclusive_group(required=True)
    g.add_argument("--window", help="查询窗秒，形如 1.2:3.4（全片时间）")
    g.add_argument("--samples", help="查询窗采样号，形如 52920:149760")
    p_q.add_argument("--all", action="store_true", help="查询 candidates.csv 而非 hits.csv")
    p_q.add_argument("--out", help="查询结果 CSV 路径")
    p_q.set_defaults(func=_cmd_query)

    p_ev = sub.add_parser("evaluate", help="对照真值评估")
    p_ev.add_argument("--hits", required=True, help="hits.csv")
    p_ev.add_argument("--truth", required=True, help="<stem>.truth.csv")
    p_ev.add_argument("--tol-ms", type=float, default=30.0)
    p_ev.add_argument("--out", help="evaluation.json 输出路径")
    p_ev.set_defaults(func=_cmd_evaluate)

    p_demo = sub.add_parser("demo", help="一键生成样例并跑通三种节奏对照")
    p_demo.add_argument("--workdir", default="demo_work")
    p_demo.set_defaults(func=_cmd_demo)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except (ValueError, FileNotFoundError, RuntimeError) as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
