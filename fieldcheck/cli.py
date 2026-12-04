"""``python -m fieldcheck`` 命令行入口。"""

from __future__ import annotations

import argparse
import json
import sys
from typing import Sequence

from . import __version__
from .demo import run_demo
from .exporter import export_clip
from .intervals import IntervalSpec, load_specs_file
from .pipeline import process_interval
from .probe import ProbeError, constant_rate_warning, probe_video
from .report import build_report, print_report_summary, write_report_files
from .samplegen import generate_samples


def _add_interval_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--interval", action="append", default=[],
                   help="检查区间，格式 起始-结束（秒或 mm:ss），可重复，如 '0.5-3.5'")
    p.add_argument("--spec-file",
                   help="JSON 区间规格文件（{\"intervals\":[{\"id\",\"start\",\"end\"}]}）")
    p.add_argument("--out", default="fieldcheck-out",
                   help="产物根目录（默认 ./fieldcheck-out）")


def gather_specs(args: argparse.Namespace) -> list[IntervalSpec]:
    specs: list[IntervalSpec] = []
    for idx, text in enumerate(args.interval or [], start=1):
        specs.append(IntervalSpec.from_text(text, idx))
    if args.spec_file:
        loaded = load_specs_file(args.spec_file)
        base = len(specs)
        for j, sp in enumerate(loaded, start=1):
            if sp.id == f"i{j:02d}" and not any(s.id == sp.id for s in specs):
                sp.id = f"spec{j:02d}"
            specs.append(sp)
    if not specs:
        raise SystemExit("错误：至少需要一个 --interval 或 --spec-file 区间")
    return specs


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m fieldcheck",
        description="离线隔行场序取样检查工具：取样 → 运动核对场序 → 导出逐行检查片"
                    "（仅依赖 Python 标准库与本机 ffmpeg/ffprobe）")
    parser.add_argument("--version", action="version", version=f"fieldcheck {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    p_probe = sub.add_parser("probe", help="读取文件帧率/分辨率/场序标记等元数据")
    p_probe.add_argument("file")

    p_gen = sub.add_parser("make-sample", help="生成已知上下场顺序的运动方块/静止条带小样")
    p_gen.add_argument("--out", default="fieldcheck-samples", help="小样输出目录")
    p_gen.add_argument("--duration", type=float, default=4.0, help="每段时长秒（默认 4）")
    p_gen.add_argument("--fps", type=int, default=25, help="源帧率（默认 25）")
    p_gen.add_argument("--width", type=int, default=640)
    p_gen.add_argument("--height", type=int, default=480)

    p_sample = sub.add_parser("sample", help="按区间取样并生成两种候选的逐场预览与对照页")
    p_sample.add_argument("file")
    _add_interval_args(p_sample)
    p_sample.add_argument("--preview-width", type=int, default=480,
                          help="预览场画面宽度（默认 480）")

    p_an = sub.add_parser("analyze", help="对区间做运动场序分析并写出 analysis.json")
    p_an.add_argument("file")
    _add_interval_args(p_an)
    p_an.add_argument("--json", action="store_true", help="向 stdout 输出紧凑 JSON 结果")

    p_rep = sub.add_parser("report", help="多区间汇总报告（定位不一致区间、单列特殊片段）")
    p_rep.add_argument("file")
    _add_interval_args(p_rep)

    p_exp = sub.add_parser("export", help="人工选定场序，导出保持源段时长的逐行检查片")
    p_exp.add_argument("file")
    p_exp.add_argument("--interval", required=True, help="单个区间，如 '0.5-3.5'")
    p_exp.add_argument("--order", required=True, choices=["tff", "bff"],
                       help="tff=顶场(偶数行)在先；bff=底场(奇数行)在先")
    p_exp.add_argument("--out", default="fieldcheck-out", help="产物根目录")
    p_exp.add_argument("--out-clip", default=None, help="自定义成片路径")
    p_exp.add_argument("--id", default="export", help="区间 ID（用于目录/侧车命名）")
    p_exp.add_argument("--crf", type=int, default=18)
    p_exp.add_argument("--pix-fmt", default="yuv420p", choices=["yuv420p", "yuv444p"])
    p_exp.add_argument("--no-label", action="store_true", help="不在画面烧录追溯标签")

    p_demo = sub.add_parser("demo", help="生成小样并走通取样→核对→导出全流程（含自检）")
    p_demo.add_argument("--workdir", default="demo-work", help="演示工作目录")

    return parser


def _cmd_probe(args: argparse.Namespace) -> int:
    info = probe_video(args.file)
    print(json.dumps(info.to_dict(), ensure_ascii=False, indent=2))
    warn = constant_rate_warning(info)
    if warn:
        print(f"⚠️ {warn}", file=sys.stderr)
    return 0


def _cmd_make_sample(args: argparse.Namespace) -> int:
    manifest = generate_samples(
        args.out, duration=args.duration, fps=args.fps,
        width=args.width, height=args.height)
    print(f"\n小样已生成：{args.out}")
    for name, meta in manifest["files"].items():
        if isinstance(meta, dict) and "ground_truth" in meta:
            print(f"  - {name}: {meta['ground_truth']}")
    print("下一步：python3 -m fieldcheck demo 可自动走完整流程")
    return 0


def _run_intervals(args: argparse.Namespace, want_previews: bool,
                   log=print) -> list[dict]:
    info = probe_video(args.file)
    warn = constant_rate_warning(info)
    if warn:
        print(f"⚠️ {warn}", file=sys.stderr)
    specs = gather_specs(args)
    results = []
    for spec in specs:
        res = process_interval(
            info, spec, args.out, want_previews=want_previews,
            preview_width=getattr(args, "preview_width", 480), log=log)
        results.append(res)
    return results


def _cmd_sample(args: argparse.Namespace) -> int:
    results = _run_intervals(args, want_previews=True)
    print("\n预览产物：")
    for res in results:
        cdir = res["dir"]
        if res["analysis"]:
            print(f"  [{res['id']}] {cdir}/compare.html")
            print(f"      {cdir}/candidate_tff/index.html")
            print(f"      {cdir}/candidate_bff/index.html")
        else:
            print(f"  [{res['id']}] 未生成预览：{res['resolved']['status']}")
    return 0


def _cmd_analyze(args: argparse.Namespace) -> int:
    # --json 时过程日志静默，保证 stdout 只有一个 JSON 文档
    log = (lambda *a, **k: None) if args.json else print
    results = _run_intervals(args, want_previews=False, log=log)
    if args.json:
        compact = []
        for res in results:
            an = res.get("analysis")
            compact.append({
                "id": res["id"],
                "interval": res["resolved"],
                "category": an.get("category") if an else None,
                "category_label_zh": an.get("category_label_zh") if an else None,
                "recommended_order": an.get("recommended_order") if an else None,
                "confidence": an.get("confidence") if an else None,
                "actual_frames": res.get("actual_frames"),
                "reasons": an.get("reasons") if an else (res["resolved"].get("reason"),),
            })
        print(json.dumps(compact, ensure_ascii=False, indent=2))
    else:
        for res in results:
            an = res.get("analysis")
            ri = res["resolved"]
            if an:
                print(f"[{res['id']}] {an['category_label_zh']} "
                      f"推荐={an.get('recommended_order') or '—'} "
                      f"置信={an.get('confidence') or '—'} 实际帧={res['actual_frames']}")
                for r in an.get("reasons", []):
                    print(f"    · {r}")
            else:
                print(f"[{res['id']}] {ri['status']}：{ri.get('reason','')}")
    return 0


def _cmd_report(args: argparse.Namespace) -> int:
    info = probe_video(args.file)
    specs = gather_specs(args)
    results = [process_interval(info, spec, args.out, want_previews=False) for spec in specs]
    report = build_report(info, results)
    json_path, md_path = write_report_files(report, args.out, info)
    print_report_summary(report)
    print(f"\n报告文件：\n  {md_path}\n  {json_path}")
    return 0


def _cmd_export(args: argparse.Namespace) -> int:
    info = probe_video(args.file)
    spec = IntervalSpec.from_text(args.interval, 1, spec_id=args.id)
    record = export_clip(
        info, spec, args.order, args.out, out_path=args.out_clip,
        crf=args.crf, pix_fmt=args.pix_fmt, burn_labels=not args.no_label)
    print(f"\n检查片：{record['output_file']}")
    print(f"侧车记录：{record['output_file']}.fieldcheck.json")
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "probe":
            return _cmd_probe(args)
        if args.command == "make-sample":
            return _cmd_make_sample(args)
        if args.command == "sample":
            return _cmd_sample(args)
        if args.command == "analyze":
            return _cmd_analyze(args)
        if args.command == "report":
            return _cmd_report(args)
        if args.command == "export":
            return _cmd_export(args)
        if args.command == "demo":
            return run_demo(args.workdir)
        parser.error(f"未知命令 {args.command}")
        return 2
    except (ProbeError, ValueError, FileNotFoundError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 2
    except Exception as exc:  # noqa: BLE001 - CLI 顶层兜底，给出可诊断信息
        print(f"运行失败：{type(exc).__name__}: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
