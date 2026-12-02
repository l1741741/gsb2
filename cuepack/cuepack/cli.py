"""cuepack 命令行接口。

子命令：

- ``build``         按表批量构建 WAV + 清单（支持断点续跑 / --only 单条重做）
- ``plan``          只做时间线规划并写出 plan.json，不抽取音频
- ``verify``        按 state/清单复检已生成的 WAV 与提示音
- ``make-fixtures`` 生成定点脉冲 + 短视频的可复现测试工作区
- ``probe``         查看视频/音频的流参数
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import Optional, Sequence

from . import fixtures as fixtures_mod
from . import audio
from .builder import run_build, run_verify, write_plan_json
from .config import Config, apply_cli_overrides, load_config
from .errors import CuePackError
from .model import load_rows
from .planner import plan_rows
from .timeutil import fmt_timecode


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="cuepack",
        description="长视频练习提示区间 → 录音棚配音小段 WAV + 提示音 + 来源清单（本地批处理）",
    )
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("-c", "--config", help="cuepack.json 配置文件路径")

    sub = parser.add_subparsers(dest="command", required=True)

    p_build = sub.add_parser("build", parents=[common], help="按区间表批量生成 WAV 与清单")
    p_build.add_argument("--video", help="输入长视频（覆盖配置）")
    p_build.add_argument("--table", help="提示区间 CSV（覆盖配置）")
    p_build.add_argument("--out", dest="out_dir", help="输出目录（覆盖配置）")
    p_build.add_argument("--sample-rate", type=int, help="成品采样率，默认 48000")
    p_build.add_argument("--channels", help="成品声道: 1/2/mono/stereo/source")
    p_build.add_argument("--edge-policy", choices=["pad", "trim"], help="片头片尾越界策略")
    p_build.add_argument("--adjacency-policy", choices=["pad", "trim"], help="相邻区间冲突策略")
    p_build.add_argument("--only", nargs="+", metavar="ID", help="只重做指定 id（可多个）")
    p_build.add_argument("--retry-failed", action="store_true", help="只重做 state 中 failed 的条目")
    p_build.add_argument("--force", action="store_true", help="忽略已校验状态，全部重做")
    p_build.set_defaults(func=_cmd_build)

    p_plan = sub.add_parser("plan", parents=[common], help="只规划时间线，输出 plan.json 与摘要")
    p_plan.add_argument("--video")
    p_plan.add_argument("--table")
    p_plan.add_argument("--out", dest="out_dir")
    p_plan.add_argument("--sample-rate", type=int)
    p_plan.add_argument("--channels")
    p_plan.add_argument("--edge-policy", choices=["pad", "trim"])
    p_plan.add_argument("--adjacency-policy", choices=["pad", "trim"])
    p_plan.set_defaults(func=_cmd_plan)

    p_verify = sub.add_parser("verify", parents=[common], help="复检输出 WAV、校验和与提示音位置")
    p_verify.add_argument("--video")
    p_verify.add_argument("--table")
    p_verify.add_argument("--out", dest="out_dir")
    p_verify.add_argument("--sample-rate", type=int)
    p_verify.add_argument("--channels")
    p_verify.set_defaults(func=_cmd_verify)

    p_fx = sub.add_parser("make-fixtures", parents=[common], help="生成定点脉冲+短视频测试工作区")
    p_fx.add_argument("--dir", required=True, help="夹具输出目录")
    p_fx.add_argument("--duration", type=float, default=16.0, help="视频时长秒，默认 16")
    p_fx.set_defaults(func=_cmd_make_fixtures)

    p_probe = sub.add_parser("probe", help="探测媒体流信息")
    p_probe.add_argument("media")
    p_probe.set_defaults(func=_cmd_probe)
    return parser


def _load_cfg(args: argparse.Namespace) -> Config:
    cfg = load_config(getattr(args, "config", None))
    return apply_cli_overrides(cfg, args)


def _cmd_build(args: argparse.Namespace) -> int:
    cfg = _load_cfg(args)
    report = run_build(
        cfg,
        only=args.only,
        retry_failed=args.retry_failed,
        force=args.force,
    )
    return 1 if report.failed else 0


def _cmd_plan(args: argparse.Namespace) -> int:
    cfg = _load_cfg(args)
    if cfg.video_path is None or cfg.table_path is None:
        raise CuePackError("plan 需要配置文件或 --video/--table")
    ff, fp = audio.ensure_tools(cfg.ffmpeg_bin, cfg.ffprobe_bin)
    probe = audio.probe_media(cfg.video_path, fp)
    rows = load_rows(cfg.table_path, cfg.default_pad_before, cfg.default_pad_after)
    plans = plan_rows(rows, probe.duration, cfg)
    write_plan_json(cfg, plans)
    print(f"片长 {fmt_timecode(probe.duration)} ({probe.duration:.3f}s)，"
          f"音频 {probe.channels}ch/{probe.sample_rate}Hz；规划写入 {cfg.plan_path}")
    for p in plans:
        flag = "OK " if p.ok else "ERR"
        print(f"\n[{flag}] {p.id} {p.name}")
        print(f"  理想窗口 {p.ideal_in_sec:+.3f}..{p.ideal_out_sec:.3f}s "
              f"→ 实际源段 {p.src_in_sec:.3f}..{p.src_out_sec:.3f}s "
              f"(样本 {p.src_in_sample}..{p.src_out_sample})")
        print(f"  成品 {p.out_frames} 帧 = {p.out_frames / cfg.sample_rate:.3f}s；"
              f"前静 {p.silence_before_frames / cfg.sample_rate:.3f}s "
              f"后静 {p.silence_after_frames / cfg.sample_rate:.3f}s "
              f"前裁 {p.trimmed_before_frames / cfg.sample_rate:.3f}s "
              f"后裁 {p.trimmed_after_frames / cfg.sample_rate:.3f}s")
        if p.edge_notes:
            print(f"  边处理: {'; '.join(p.edge_notes)}")
        if not p.ok:
            print(f"  ✗ 规划冲突 [{p.error_code}]: {p.error}")
        for c in p.cue_plans:
            local = "不可映射" if c.local_time is None else f"{c.local_time:.3f}s"
            print(f"  cue {c.cue_id} @{c.at_expr}: 局部 {local} ↔ 全片 {c.film_time:.3f}s "
                  f"({c.spec_raw})")
    return 0 if all(p.ok for p in plans) else 1


def _cmd_verify(args: argparse.Namespace) -> int:
    cfg = _load_cfg(args)
    ok, _results = run_verify(cfg)
    return 0 if ok else 1


def _cmd_make_fixtures(args: argparse.Namespace) -> int:
    bundle = fixtures_mod.generate_workspace(args.dir, duration_sec=args.duration)
    print(f"夹具工作区已生成: {bundle.dir}")
    print(f"  视频(PCM 定点脉冲): {bundle.video.name}  ({bundle.duration_sec:g}s, "
          f"{bundle.channels}ch/{bundle.sample_rate}Hz, {len(bundle.events)} 个标记脉冲)")
    print(f"  区间表: {bundle.table.name}")
    print(f"  自定义提示音: {bundle.cue_clip.name if bundle.cue_clip else '-'}")
    print(f"  配置: {bundle.config.name}")
    print("\n下一步:")
    print(f"  python3 run.py plan  --config {bundle.config}")
    print(f"  python3 run.py build --config {bundle.config}")
    print(f"  python3 run.py verify --config {bundle.config}")
    return 0


def _cmd_probe(args: argparse.Namespace) -> int:
    _ff, fp = audio.ensure_tools()
    info = audio.probe_media(args.media, fp)
    print(f"文件: {info.path}")
    print(f"时长: {info.duration:.6f}s ({fmt_timecode(info.duration)})")
    print(f"音频: {info.codec} {info.channels}ch {info.sample_rate}Hz "
          f"layout={info.channel_layout or '未知'}")
    return 0


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except CuePackError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
