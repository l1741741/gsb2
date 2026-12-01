"""contact_sheet 命令行入口。

子命令:
  generate     按计划生成接触表 / 单帧 / 映射明细 / 报告
  fixture      生成带帧编号的测试原片 (CFR H.264 + VFR lossless)
  verify       用母版像素 / 烧录帧号校验某次 generate 的取帧
  check-video  生成带映射标注的帧序核对视频
  probe        打印源片 ffprobe 摘要与帧表统计

既可 ``python3 -m contact_sheet`` 运行, 也可直接 ``python3 contact_sheet/cli.py``。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, List, Optional, Sequence

# 允许直接 `python3 contact_sheet/cli.py` 运行: 把仓库根目录放上 sys.path。
if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from contact_sheet import __version__  # noqa: E402
from contact_sheet.checkvideo import build_check_video  # noqa: E402
from contact_sheet.compose import build_contact_sheets, build_duplicates_sheet  # noqa: E402
from contact_sheet.curve import (PlanError, analyze_curve, load_plan,  # noqa: E402
                                 parse_times_csv)
from contact_sheet.extract import extract_unique_frames, place_slot_frames  # noqa: E402
from contact_sheet.ffprobe import ToolError, probe_video  # noqa: E402
from contact_sheet.fixture import main as fixture_main  # noqa: E402
from contact_sheet.mapping import resolve_slots  # noqa: E402
from contact_sheet.report import (build_mapping_json, write_duplicates_csv,  # noqa: E402
                                  write_mapping_csv, write_mapping_json,
                                  write_report_md)
from contact_sheet.verify import verify_outdir  # noqa: E402


def _resolve_source(plan_source: Optional[str], cli_source: Optional[str],
                   plan_path: Optional[Path]) -> Path:
    source = cli_source or plan_source
    if not source:
        raise PlanError("必须通过 --source 或计划文件的 source 字段指定原片")
    p = Path(source).expanduser()
    if p.is_file():
        return p.resolve()
    if plan_path is not None:
        cand = (plan_path.parent / source).expanduser()
        if cand.is_file():
            return cand.resolve()
    # 相对当前工作目录再试一次 (Path 已做), 给出明确错误
    raise FileNotFoundError(
        f"找不到原片: {source} (当前目录 {Path.cwd()}; 也尝试了计划文件目录 "
        f"{plan_path.parent if plan_path else '-'})")


def _add_tool_args(ap: argparse.ArgumentParser) -> None:
    ap.add_argument("--ffmpeg", help="ffmpeg 可执行路径 (默认查 PATH / FFMPEG)")
    ap.add_argument("--ffprobe", help="ffprobe 可执行路径 (默认查 PATH / FFPROBE)")


def cmd_generate(args: argparse.Namespace) -> int:
    plan = load_plan(args.plan)
    if args.times:
        plan.samples = sorted(parse_times_csv(args.times), key=lambda s: s.t)
    if args.columns:
        plan.sheet.columns = args.columns
    if args.cell_width is not None:
        plan.sheet.cell_width = args.cell_width
    if args.max_sheet_width:
        plan.sheet.max_sheet_width = args.max_sheet_width
    if args.cells_per_sheet:
        plan.sheet.cells_per_sheet = args.cells_per_sheet
    if args.label_scale:
        plan.sheet.label_scale = args.label_scale
    if args.snap_eps is not None:
        plan.snap_eps = args.snap_eps

    source = _resolve_source(getattr(plan, "source", None), args.source, plan.plan_path)
    out_dir = Path(args.outdir).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    print(f"[1/5] 探测源片帧表: {source}")
    info = probe_video(str(source), ffprobe_bin=args.ffprobe)
    avg_pts = f"{info.computed_avg_fps:.2f}" if info.computed_avg_fps else "-"
    print(f"      {info.width}x{info.height} {info.codec} "
          f"r={info.r_frame_rate} avg_meta={info.avg_frame_rate} avg_pts={avg_pts}")
    print(f"      帧={info.frame_count} 时长={info.duration}s")
    table = _table(info)

    print(f"[2/5] 求值速度曲线: {len(plan.segments)} 段 / {len(plan.samples)} 个输出时刻")
    curve_diag = analyze_curve(plan)
    evaluations = {i: plan.evaluate(s.t) for i, s in enumerate(plan.samples)}
    slots = resolve_slots(plan.samples, evaluations, table, snap_eps=plan.snap_eps)

    ok_indices = sorted({s.frame_index for s in slots if s.status == "ok"})
    n_missing = sum(1 for s in slots if s.status != "ok")
    print(f"[3/5] 精确抽取 {len(ok_indices)} 个唯一源帧 "
          f"(共 {sum(1 for s in slots if s.status == 'ok')} 个有效格子, "
          f"{n_missing} 个缺失不抽取)")
    if ok_indices:
        extract_unique_frames(str(source), ok_indices, out_dir,
                              ffmpeg_bin=args.ffmpeg, log=lambda m: print("     " + m))
        place_slot_frames(slots, out_dir)

    print("[4/5] 合成接触表与重复帧汇总图")
    try:
        source_label = str(source.relative_to(Path.cwd()))
    except ValueError:
        source_label = source.name
    sheets = build_contact_sheets(plan, slots, info, out_dir, source_label=source_label)
    dup_sheet = build_duplicates_sheet(slots, out_dir, info, plan.sheet)
    if dup_sheet:
        sheets.append(dup_sheet)

    print("[5/5] 写出映射明细与报告")
    write_mapping_csv(out_dir / "mapping.csv", slots)
    write_duplicates_csv(out_dir / "duplicates.csv", slots)
    command = [sys.executable, "-m", "contact_sheet", "generate"]
    payload = build_mapping_json(plan, slots, info, curve_diag, sheets, out_dir, command)
    write_mapping_json(out_dir / "mapping.json", payload)
    write_report_md(out_dir / "report.md", plan, slots, info, curve_diag, sheets, out_dir)

    # ---- 控制台摘要 ----
    counts = payload["counts"]
    print("\n=== 生成完成 ===")
    print(f"输出目录: {out_dir}")
    for p in sheets:
        print(f"  接触表/汇总图: {p.name}")
    print(f"  单帧目录: frames/ ({counts['ok']} 张)")
    print(f"  映射明细: mapping.csv / mapping.json / duplicates.csv")
    print(f"  报告: report.md")
    print(f"格子 {counts['slots']} | 成功 {counts['ok']} | 缺失 {counts['missing']} | "
          f"唯一源帧 {counts['unique_source_frames']} | 重复帧组 {counts['duplicate_groups']}")
    for bp in curve_diag["breakpoints"]:
        print(f"  [断点] {bp['message']}")
    for d in curve_diag["degenerate_segments"]:
        print(f"  [退化] {d['message']}")
    for sm in slots:
        if sm.status != "ok":
            print(f"  [缺失] #{sm.slot:03d} t_out={sm.out_time:.3f}s "
                  f"原因={sm.missing_reason} (未取邻帧)")
    if args.check_video:
        video = build_check_video(out_dir, fps=args.check_video_fps,
                                  ffmpeg_bin=args.ffmpeg)
        print(f"  映射核对视频: {video}")
    if args.strict and n_missing:
        print(f"--strict: 存在 {n_missing} 个缺失时刻, 退出码 2", file=sys.stderr)
        return 2
    return 0


def _table(info):
    from contact_sheet.ffprobe import FrameTable
    return FrameTable(info)


def cmd_verify(args: argparse.Namespace) -> int:
    masters = Path(args.masters).expanduser().resolve() if args.masters else None
    layout = Path(args.layout).expanduser().resolve() if args.layout else None
    report = verify_outdir(Path(args.outdir).expanduser().resolve(),
                           masters_dir=masters, layout_path=layout, check=args.check)
    print(f"校验通过检查 {report['checks_passed']} 项, 失败 {report['checks_failed']} 项")
    print(f"报告: {Path(args.outdir)/'verification'/'verify_report.md'}")
    if not report["all_passed"]:
        for r in report["results"]:
            for name, res in r.get("checks", {}).items():
                if not res.get("ok"):
                    print(f"  FAIL #{r['slot']:03d} {name}: {res}", file=sys.stderr)
        return 1
    print("全部校验通过 ✔")
    return 0


def cmd_check_video(args: argparse.Namespace) -> int:
    path = build_check_video(Path(args.outdir).expanduser().resolve(),
                            fps=args.fps, ffmpeg_bin=args.ffmpeg)
    print(f"映射核对视频: {path}")
    return 0


def cmd_fixture(args: argparse.Namespace) -> int:
    return fixture_main([
        "--outdir", args.outdir, "--frames", str(args.frames),
        "--width", str(args.width), "--height", str(args.height),
        "--fps", str(args.fps),
    ])


def cmd_probe(args: argparse.Namespace) -> int:
    info = probe_video(str(Path(args.source).expanduser().resolve()),
                       ffprobe_bin=args.ffprobe)
    table = _table(info)
    out = {"summary": info.to_summary(), "tail_end": table.tail_end(),
           "pts_deltas_first_20": table.pts_deltas()[:20]}
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog="contact_sheet",
        description="按编辑速度曲线生成时间接触表 (停格/倒放/回访/VFR/严格帧边界)")
    ap.add_argument("--version", action="version", version=f"contact_sheet {__version__}")
    sub = ap.add_subparsers(dest="command", required=True)

    g = sub.add_parser("generate", help="按计划生成接触表与明细")
    g.add_argument("--plan", required=True, help="速度曲线计划 JSON")
    g.add_argument("--source", help="覆盖计划中的 source 原片路径")
    g.add_argument("--outdir", required=True, help="输出目录")
    g.add_argument("--times", help="逗号分隔的输出时刻, 覆盖计划 samples")
    g.add_argument("--columns", type=int, help="接触表列数 (默认自动)")
    g.add_argument("--cell-width", type=int, help="格子画面宽度像素 (0=源原生, 默认)")
    g.add_argument("--max-sheet-width", type=int, help="接触表最大宽度")
    g.add_argument("--cells-per-sheet", type=int, help="每页格子数 (分页)")
    g.add_argument("--label-scale", type=int, choices=[1, 2, 3, 4], help="标注字号缩放")
    g.add_argument("--snap-eps", type=float, help="帧边界贴边容差(秒)")
    g.add_argument("--strict", action="store_true",
                   help="存在缺失时刻时以退出码 2 结束")
    g.add_argument("--check-video", action="store_true",
                   help="额外生成带映射标注的核对视频 mapping_check.mp4")
    g.add_argument("--check-video-fps", type=float, default=1.0, help="核对视频帧率")
    _add_tool_args(g)
    g.set_defaults(func=cmd_generate)

    v = sub.add_parser("verify", help="校验某次生成的取帧正确性")
    v.add_argument("--outdir", required=True)
    v.add_argument("--masters", help="母版帧目录 (逐像素 exact 校验)")
    v.add_argument("--layout", help="fixture layout.json (帧号 OCR/条码)")
    v.add_argument("--check", choices=["auto", "exact", "glyph", "all"], default="auto")
    _add_tool_args(v)
    v.set_defaults(func=cmd_verify)

    cv = sub.add_parser("check-video", help="生成带标注的帧序核对视频")
    cv.add_argument("--outdir", required=True)
    cv.add_argument("--fps", type=float, default=1.0)
    _add_tool_args(cv)
    cv.set_defaults(func=cmd_check_video)

    f = sub.add_parser("fixture", help="生成带帧编号的测试原片")
    f.add_argument("--outdir", default="work/fixture")
    f.add_argument("--frames", type=int, default=150)
    f.add_argument("--width", type=int, default=640)
    f.add_argument("--height", type=int, default=360)
    f.add_argument("--fps", type=int, default=30)
    f.set_defaults(func=cmd_fixture)

    p = sub.add_parser("probe", help="探测源片帧表")
    p.add_argument("--source", required=True)
    _add_tool_args(p)
    p.set_defaults(func=cmd_probe)
    return ap


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except (PlanError, ToolError, FileNotFoundError, ValueError, OSError) as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
