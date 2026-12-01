"""chaptertool 命令行入口。

子命令：
  convert  执行章节映射、导出章节/对照表/报告，可选生成并核对元数据副本
  sample   生成可复现短样片并跑通整条流水线与锚点自检
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import Sequence

from . import __version__
from .errors import ChapterToolError


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python3 -m chaptertool",
        description="离线演出存档章节转换：节目时钟章节表 × 成片剪段表 → 真实帧章节 + 对照表 + 核对副本。",
    )
    parser.add_argument("--version", action="version", version=f"chaptertool {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    p_conv = sub.add_parser("convert", help="把节目章节映射到成片并导出产物")
    p_conv.add_argument("--video", required=True, help="本地成片视频路径（工具只探测它）")
    p_conv.add_argument("--chapters", required=True, help="节目章节表（.json/.csv）")
    p_conv.add_argument("--segments", required=True, help="按成片顺序排列的剪段表（.json/.csv）")
    p_conv.add_argument("--outdir", default="chapter-output", help="产物目录（默认 ./chapter-output）")
    p_conv.add_argument("--copy", default=None,
                        help="可选：生成只改容器元数据的成片副本路径（如 build/final.chaptered.mp4），"
                             "生成后自动读回核对")
    p_conv.add_argument("--time-origin", choices=["first-frame", "container"], default="first-frame",
                        help="表时间坐标：first-frame=相对第一可见帧（默认，自动消除非零 PTS 起点）；"
                             "container=直接使用 ffprobe 原始 PTS")
    p_conv.add_argument("--include-transitions", action="store_true",
                        help="把无来源过场也导出为章节（剪段里自带 emit_chapter/title 时无需此开关）")
    p_conv.add_argument("--no-decode-check", action="store_true",
                        help="副本核对时跳过全片解码检查（默认执行 ffmpeg -xerror -f null -）")
    p_conv.add_argument("--ffmpeg", default=None, help="ffmpeg 可执行文件路径（默认查 PATH）")
    p_conv.add_argument("--ffprobe", default=None, help="ffprobe 可执行文件路径（默认查 PATH）")

    p_sample = sub.add_parser("sample", help="生成可复现短样片并端到端自检")
    p_sample.add_argument("--dir", default=None, help="样片工作目录（默认仓库 examples/sample）")
    p_sample.add_argument("--ffmpeg", default=None)
    p_sample.add_argument("--ffprobe", default=None)
    p_sample.add_argument("--no-run", action="store_true",
                          help="只生成样片输入，不执行转换与自检")
    return parser


def _print_summary(result: dict) -> None:
    plan = result["plan"]
    c = plan["counts"]
    print("=" * 72)
    print("chaptertool 转换完成")
    print("=" * 72)
    print(f"  成片            : {plan['video']['path']}")
    print(f"  帧/时长         : {plan['video']['frame_count']} 帧, "
          f"末帧结束 {plan['video']['last_frame_end_rel']:.3f}s, "
          f"起点偏移 {plan['video']['base_pts']:.3f}s")
    print(f"  章节/剪段       : 章节 {c['chapters_input']} 条, 剪段 {c['segments_input']} 段 "
          f"(过场 {c['transition_segments']})")
    print(f"  映射/导出       : 逐段记录 {c['mapping_pieces']} 条 → ffmpeg 章节 "
          f"{c['export_chapters']} 条 (同帧合并 {c['same_frame_merges']} 组, "
          f"重放组 {c['replay_groups']})")
    print(f"  问题分类        : 错误 {c['errors']} / 警告 {c['warnings']} / 提示 {c['infos']}")
    print(f"  报告            : {result['report_md']}")
    print(f"  对照表 CSV      : {result['csv']}")
    if result.get("ffmeta"):
        print(f"  ffmpeg 章节文件 : {result['ffmeta']}")
    if result.get("copy"):
        ver = result.get("verification") or {}
        ok = ver.get("ok")
        print(f"  元数据副本      : {result['copy']}  读回核对: {'通过 ✅' if ok else '未通过 ❌'}")
    print("-" * 72)
    print("  章节锚点（帧号 / 时间）：")
    for ec in plan["export_chapters"]:
        print(f"    #{ec['export_index'] + 1:02d} 帧{ec['frame_index']:>5} "
              f"{ec['start_time_sec']:>9.6f}s  {ec['title'][:48]}")
    print("=" * 72)


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.command == "sample":
        from .sample import run_sample_command, build_sample_workspace
        try:
            if args.no_run:
                ws = build_sample_workspace(args.dir, full=True, ffmpeg_bin=args.ffmpeg)
                print(f"样片已生成: {ws.root}")
                print(f"  成片: {ws.video}")
                print(f"  非零起点变体: {ws.offset_video}")
                print(f"  章节表: {ws.chapters_path}")
                print(f"  剪段表: {ws.segments_path}")
                print(f"  帧真值: {ws.manifest_path}")
                return 0
            summary = run_sample_command(args.dir, ffmpeg_bin=args.ffmpeg,
                                          ffprobe_bin=args.ffprobe)
            print("\n样片端到端自检通过 ✅")
            print(f"  工作目录   : {summary['root']}")
            print(f"  导出章节   : {summary['export_chapters']} 条 / "
                  f"映射记录 {summary['pieces']} 条")
            print(f"  主报告     : {summary['report_md']}")
            print(f"  章节副本   : {summary['copy']}")
            print("  锚点帧 PNG :")
            for name, png in summary["located_frames"].items():
                print(f"    - {name}: {png}")
            return 0
        except ChapterToolError as exc:
            print(f"错误: {exc.message}", file=sys.stderr)
            return 1

    # convert
    from .pipeline import run_conversion
    if argv is None:
        cmd_args = sys.argv[1:]
    else:
        cmd_args = list(argv)
        if cmd_args and cmd_args[0] == "convert":
            cmd_args = cmd_args[1:]
    command = "chaptertool convert " + " ".join(cmd_args)
    try:
        result = run_conversion(
            video=args.video,
            chapters=args.chapters,
            segments=args.segments,
            outdir=args.outdir,
            copy=args.copy,
            ffmpeg_bin=args.ffmpeg,
            ffprobe_bin=args.ffprobe,
            time_origin=args.time_origin,
            include_transitions=args.include_transitions,
            decode_check=not args.no_decode_check,
            command=command,
        )
    except ChapterToolError as exc:
        print(f"错误: {exc.message}", file=sys.stderr)
        return 1

    if result["status"] == "validation_failed":
        print(f"校验未通过：报告已写入 {result['report_md']}", file=sys.stderr)
        for f in result["plan"]["findings"]:
            if f["severity"] == "error":
                print(f"  [错误·{f['code']}] {f['message']}", file=sys.stderr)
        return 2
    if result["status"] == "verify_failed":
        _print_summary(result)
        print(f"副本核对失败：{result.get('copy_error')}", file=sys.stderr)
        print(f"核对详情: {Path(result['outdir']) / 'verify.json'}", file=sys.stderr)
        return 3

    _print_summary(result)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
