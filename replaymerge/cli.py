"""replaymerge 命令行入口。

子命令:
  check  只做预检查并输出/保存同一份合片计划 (不写正式成片);
  merge  预检查通过后按同一计划合成 MP4, 并核对成片帧/样点;
  demo   生成需求 6 的三来源可对照小案例 (颜色 + 短音 + 重叠 + 无音轨 + 多帧缺口)。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Optional, Sequence

from . import __version__
from .manifest import ManifestError, load_manifest
from .plan import Options, build_plan, plan_to_dict
from .report import print_plan_report
from .render import RenderError, render_plan
from .timeutil import TimeParseError, parse_time


def _positive_int(value: str) -> int:
    try:
        iv = int(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"必须是正整数, 得到 {value!r}") from exc
    if iv <= 0:
        raise argparse.ArgumentTypeError(f"必须是正整数, 得到 {value!r}")
    return iv


def _add_common(p: argparse.ArgumentParser) -> None:
    p.add_argument("--ffmpeg", default="ffmpeg", help="ffmpeg 可执行文件 (默认取 PATH)")
    p.add_argument("--ffprobe", default="ffprobe", help="ffprobe 可执行文件 (默认取 PATH)")
    p.add_argument("--fps", default=None,
                   help='输出固定帧率, 可为小数或精确分数, 如 30、29.97、30000/1001 '
                        '(默认取清单 options.fps, 再否则 30)')
    p.add_argument("--sample-rate", type=_positive_int, default=None,
                   help="输出音频采样率 (默认取清单, 再否则 48000)")
    p.add_argument("--audio-channels", type=int, choices=(1, 2), default=None,
                   help="输出声道数 (默认取清单, 再否则 2)")
    p.add_argument("--gap-mode", choices=("black", "hold"), default=None,
                   help="空档补齐策略: black=黑画面 (默认), hold=保持前一画面 "
                        "(开头无前帧时自动降级黑画面); 覆盖清单 options.gap_mode")
    p.add_argument("--width", type=int, default=None, help="输出画布宽 (默认取首个有效源)")
    p.add_argument("--height", type=int, default=None, help="输出画布高 (默认取首个有效源)")
    p.add_argument("--audio-codec", choices=("aac", "pcm"), default=None,
                   help="成片音频编码: aac (默认, 通用性好) 或 pcm (样点逐点精确); 覆盖清单")
    p.add_argument("--crf", default="20", help="libx264 CRF (默认 20)")
    p.add_argument("--preset", default="veryfast", help="libx264 preset (默认 veryfast)")
    p.add_argument("--keep-work", action="store_true", help="保留滤镜脚本与 ffmpeg 日志临时目录")


def _options_from_args(args: argparse.Namespace) -> Options:
    fps = None
    if getattr(args, "fps", None):
        try:
            fps = parse_time(args.fps, field="--fps")
        except TimeParseError as exc:
            raise SystemExit(f"参数错误: {exc}") from exc
        if fps <= 0:
            raise SystemExit("参数错误: --fps 必须为正数")
    return Options(
        fps=fps,
        sample_rate=getattr(args, "sample_rate", None),
        channels=getattr(args, "audio_channels", None),
        gap_mode=getattr(args, "gap_mode", None),
        width=getattr(args, "width", None),
        height=getattr(args, "height", None),
        audio_codec=getattr(args, "audio_codec", None),
        crf=args.crf,
        preset=args.preset,
        ffmpeg_bin=args.ffmpeg,
        ffprobe_bin=args.ffprobe,
    )


def _write_report(plan, report_path: Optional[Path]) -> Path:
    path = report_path
    if path is None:
        return path  # type: ignore[return-value]
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(plan_to_dict(plan), ensure_ascii=False, indent=2) + "\n",
                    encoding="utf-8")
    return path


def _default_report_for(output: Path) -> Path:
    return output.parent / (output.name + ".plan.json")


def _cmd_check(args: argparse.Namespace) -> int:
    try:
        manifest = load_manifest(args.manifest)
    except ManifestError as exc:
        print(f"清单错误: {exc}", file=sys.stderr)
        return 2

    options = _options_from_args(args)
    plan = build_plan(manifest, options)
    print_plan_report(plan)

    report_path: Optional[Path] = Path(args.report) if args.report else None
    if args.json:
        print(json.dumps(plan_to_dict(plan), ensure_ascii=False, indent=2))
    if report_path is not None:
        written = _write_report(plan, report_path)
        print(f"\n计划 JSON 报告已写入: {written}")

    return 0 if plan.ok else 2


def _cmd_merge(args: argparse.Namespace) -> int:
    try:
        manifest = load_manifest(args.manifest)
    except ManifestError as exc:
        print(f"清单错误: {exc}", file=sys.stderr)
        return 2

    options = _options_from_args(args)
    output = Path(args.output).expanduser().resolve()
    report_path = Path(args.report).resolve() if args.report else _default_report_for(output)

    # 预检查与合成使用同一份 plan: 这里只构建一次。
    plan = build_plan(manifest, options)
    print_plan_report(plan)
    _write_report(plan, report_path)
    print(f"\n计划报告: {report_path}")

    if not plan.ok:
        print("\n预检查未通过, 已在写正式成片之前中止; 未调用 ffmpeg 合成。", file=sys.stderr)
        return 2

    print(f"\n开始合成 -> {output}")
    try:
        result = render_plan(
            plan, output,
            ffmpeg_bin=options.ffmpeg_bin, ffprobe_bin=options.ffprobe_bin,
            keep_work_dir=args.keep_work,
        )
    except RenderError as exc:
        print(f"\n合成失败: {exc}", file=sys.stderr)
        return 3

    v = result.verification
    print("\n合成完成, 成片核对通过:")
    print(f"  输出文件     : {result.output} ({result.output.stat().st_size} 字节)")
    print(f"  视频         : {v['video_codec']} {v['width']}x{v['height']} "
          f"@ {v['video_r_frame_rate']} fps, 解码帧数 {v['frames_read']} "
          f"(计划 {v['planned_frames']})")
    print(f"  音频         : {v['audio_codec']} {v['audio_sample_rate']}Hz "
          f"{v['audio_channels']}ch (计划样点 {v['planned_samples']})")
    print(f"  时长         : 容器 {v['container_duration_seconds']}s / "
          f"计划 {v['planned_duration_seconds']}s")
    print(f"  计划报告     : {report_path}")
    if args.keep_work and result.work_dir is not None:
        print(f"  临时工作目录 : {result.work_dir}")
    return 0


def _cmd_demo(args: argparse.Namespace) -> int:
    from .demo_case import generate_case

    out_dir = Path(args.dir).expanduser()
    try:
        info = generate_case(
            out_dir,
            ffmpeg_bin=args.ffmpeg,
            ffprobe_bin=args.ffprobe,
            width=args.width,
            height=args.height,
            fps=args.fps_num,
            sample_rate=args.sample_rate,
        )
    except Exception as exc:  # noqa: BLE001 - 命令行顶层统一报错
        print(f"生成案例失败: {exc}", file=sys.stderr)
        return 3
    print("小案例已生成:")
    for key, val in info["files"].items():
        print(f"  {key}: {val}")
    print("\n可直接运行:")
    print(f"  python3 -m replaymerge check {info['manifest']}")
    print(f"  python3 -m replaymerge merge {info['manifest']} -o {out_dir}/out/replay_black.mp4 --gap-mode black")
    print(f"  python3 -m replaymerge merge {info['manifest']} -o {out_dir}/out/replay_hold.mp4 --gap-mode hold")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python3 -m replaymerge",
        description="按外部采集清单合并编码器分段 MP4: 重叠仲裁、空档补齐、帧/样点同原点对齐。",
    )
    parser.add_argument("--version", action="version", version=f"replaymerge {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    p_check = sub.add_parser("check", help="预检查并输出合片计划 (不合成)")
    _add_common(p_check)
    p_check.add_argument("manifest", help="段清单 JSON 路径")
    p_check.add_argument("--report", help="把计划 JSON 报告写入该路径")
    p_check.add_argument("--json", action="store_true", help="在表格之外向 stdout 打印完整 JSON 报告")
    p_check.set_defaults(func=_cmd_check)

    p_merge = sub.add_parser("merge", help="预检查 + 合成 MP4")
    _add_common(p_merge)
    p_merge.add_argument("manifest", help="段清单 JSON 路径")
    p_merge.add_argument("-o", "--output", required=True, help="输出 MP4 路径")
    p_merge.add_argument("--report", help="计划 JSON 报告路径 (默认写到 <输出>.plan.json)")
    p_merge.set_defaults(func=_cmd_merge)

    p_demo = sub.add_parser("demo", help="生成三来源对照小案例 (含重叠/无音轨/多帧缺口)")
    p_demo.add_argument("dir", nargs="?", default="examples/case", help="案例输出目录 (默认 examples/case)")
    p_demo.add_argument("--ffmpeg", default="ffmpeg")
    p_demo.add_argument("--ffprobe", default="ffprobe")
    p_demo.add_argument("--width", type=int, default=1280)
    p_demo.add_argument("--height", type=int, default=720)
    p_demo.add_argument("--fps-num", type=int, default=30, dest="fps_num",
                        help="案例源画面帧率 (默认 30)")
    p_demo.add_argument("--sample-rate", type=int, default=48000)
    p_demo.set_defaults(func=_cmd_demo)

    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except KeyboardInterrupt:
        print("\n已中断。", file=sys.stderr)
        return 130


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
