"""animframe 命令行：GIF/APNG -> 展平透明 PNG 序列 + 时间表。"""

from __future__ import annotations

import argparse
import sys
from fractions import Fraction
from pathlib import Path

from . import __version__
from .errors import AnimError
from .exporter import export_frames
from .flatten import render_all
from .loader import load_source_file
from .schedule import build_schedule, ms_exact


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="extract_frames.py",
        description=(
            "把 GIF 或 APNG 按播放结果展平为完整画布的透明 PNG 序列，"
            "并输出可追溯原帧号/时长的 timeline.json 与 CSV。"
        ),
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    p.add_argument("input", help="输入 GIF 或 APNG 文件路径")
    p.add_argument(
        "-o",
        "--output-dir",
        help="输出目录（默认 <输入名>_frames/）；先写暂存目录再原子发布，失败不影响旧成品",
    )
    p.add_argument(
        "--start-ms",
        default="0",
        help="截取起点（单遍源时间轴，毫秒；支持 1.5 与 1450/3 分数写法），默认 0",
    )
    p.add_argument(
        "--end-ms",
        default=None,
        help="截取终点（毫秒，半开区间）；默认单遍总时长。恰好落在帧切换点时进入下一帧",
    )
    p.add_argument(
        "--plays",
        type=int,
        default=1,
        help="把截取结果连续展开的播放轮数；每轮首帧与单独播放一致",
    )
    p.add_argument(
        "--merge-same",
        action="store_true",
        help="合并连续且展平像素完全相同的画面为一张 PNG（时长累加，来源仍逐条可追溯）",
    )
    p.add_argument(
        "--zero-delay-ms",
        default="100",
        help="零延时帧的固定有效时长（毫秒）；原始延迟仍记录在时间表中",
    )
    p.add_argument("--version", action="version", version=f"animframe {__version__}")
    p.add_argument("--debug", action="store_true", help="出错时打印完整堆栈")
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        zero_ms = Fraction(str(args.zero_delay_ms))
        if zero_ms < 0:
            raise AnimError("--zero-delay-ms 不能为负")

        source = load_source_file(args.input, zero_delay_ms=zero_ms)

        out_dir = args.output_dir or str(
            Path(args.input).expanduser().resolve().with_name(Path(args.input).stem + "_frames")
        )

        # 先完成全部计算（含展平），再进入写出阶段；损坏输入在此之前抛错。
        states = render_all(source)
        rows, slots, meta = build_schedule(
            source,
            states,
            start_ms=args.start_ms,
            end_ms=args.end_ms,
            plays=args.plays,
            merge_same=args.merge_same,
        )
        options = {
            "input_path": str(Path(args.input).expanduser().resolve()),
            "start_ms_text": str(args.start_ms),
            "end_ms_text": str(args.end_ms) if args.end_ms is not None else "full",
        }
        out_path = export_frames(source, rows, slots, meta, out_dir, options=options)

        print(
            f"[{source.fmt}] {source.path}  {source.width}x{source.height}  "
            f"源帧 {len(source.frames)}  输出 PNG {len(rows)} 张"
        )
        print(
            f"截取 {meta['clip_start_ms_exact']}..{meta['clip_end_ms_exact']} ms"
            f"（保留 {meta['clip_kept_ms_exact']} ms），plays={args.plays}"
            f"{'，已合并连续同画面' if args.merge_same else ''}"
        )
        print(f"单遍总时长 {ms_exact(source.total_duration_ms)} ms；展开后 {meta['expanded_total_ms_exact']} ms")
        print(f"输出目录: {out_path}")
        print("时间表: timeline.json / timeline.csv / timeline_sources.csv")
        return 0

    except AnimError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except BrokenPipeError:
        return 0
    except Exception as exc:  # noqa: BLE001 - CLI 顶层兜底，保证干净退出码
        if args.debug:
            raise
        print(f"error: {type(exc).__name__}: {exc}", file=sys.stderr)
        print("提示: 加 --debug 可查看完整堆栈；输入文件未被修改，旧输出目录不会被破坏。", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
