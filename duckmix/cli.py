"""duckmix 命令行：本地 WAV 对白闪避（ducking）混音。

示例:

    python3 -m duckmix \\
        --dialogue samples/dialogue_cross.wav \\
        --ambient samples/ambient.wav \\
        --outdir samples/out/cross \\
        --dialogue-offset 0 \\
        --enter-db -24 --exit-db -36 \\
        --enter-confirm 0.10 --hold 0.40 \\
        --duck-db -12 --duck-time 0.20 --release-time 0.50 \\
        --protect 2.95:3.40 --protect 3.35:3.90 \\
        --protect 4.65:4.85 --protect 4.85:5.15 \\
        --mode both
"""

from __future__ import annotations

import argparse
import sys
import wave
from typing import List, Optional, Tuple

from . import __version__
from .pipeline import run_mix, summary_text


def parse_protect(text: str) -> Tuple[float, float]:
    """解析 ``start:end``（秒，输出文件坐标）。"""
    try:
        left, right = text.split(":", 1)
        a = float(left.strip())
        b = float(right.strip())
    except (ValueError, AttributeError) as exc:
        raise argparse.ArgumentTypeError(
            f"--protect 需要形如 '2.95:3.90' 的起止秒数，收到 {text!r}"
        ) from exc
    if not (a >= 0 and b > a):
        raise argparse.ArgumentTypeError(
            f"--protect 区间需满足 0 <= start < end，收到 {text!r}"
        )
    return a, b


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="python3 -m duckmix",
        description="本地 WAV 对白/环境声 ducking 混音工具（纯标准库）。",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    p.add_argument("--version", action="version", version=f"duckmix {__version__}")
    p.add_argument("--dialogue", required=True, help="对白 PCM WAV（单声道或立体声）")
    p.add_argument("--ambient", required=True, help="底声 PCM WAV（立体声，输出长度以它为准）")
    p.add_argument("--outdir", required=True, help="产物输出目录（自动创建）")
    p.add_argument("--name", default=None, help="输出文件名前缀（默认取底声文件名）")

    p.add_argument(
        "--dialogue-offset", type=float, default=0.0,
        help="对白起点偏移（秒，可为负）。对白第 j 样本放到输出第 j+offset*sr 样本；"
        "正值先补静音，负值裁掉对白头部，超出底声长度的尾部裁掉。",
    )

    p.add_argument("--enter-db", type=float, default=-24.0,
                   help="进入压低的电平阈值（dBFS，任一声道块 RMS 达到即可）")
    p.add_argument("--exit-db", type=float, default=-36.0,
                   help="退出压低的电平阈值（dBFS，需低于进入阈值）；两阈值之间保持原状态")
    p.add_argument("--enter-confirm", type=float, default=0.10,
                   help="进入条件需持续的秒数（进入确认）")
    p.add_argument("--hold", type=float, default=0.35,
                   help="短停顿保持秒数：电平跌到退出阈值以下后，底声仍保持压低这么久")
    p.add_argument("--analysis-block-ms", type=float, default=10.0,
                   help="电平分析块长/网格（毫秒）")

    p.add_argument("--duck-db", type=float, default=-12.0,
                   help="压低幅度（dBFS 增益衰减，0 表示不压低）")
    p.add_argument("--duck-time", type=float, default=0.20,
                   help="压低过渡时间（秒，从原始增益降到目标增益的满程时长）")
    p.add_argument("--release-time", type=float, default=0.60,
                   help="回升过渡时间（秒，从压低目标回到原始增益的满程时长）")

    p.add_argument(
        "--protect", action="append", type=parse_protect, default=[], metavar="START:END",
        help="免压低区间（秒，输出坐标），可重复给出多段；重叠/相邻自动合并",
    )
    p.add_argument(
        "--mode", choices=("both", "ambient", "mix"), default="both",
        help="both=同时导出仅底声与混音；ambient=只导出压低后的底声试听；mix=只导出混音",
    )
    p.add_argument("--title", default="", help="核对页面标题")
    return p


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    try:
        result = run_mix(
            dialogue_path=args.dialogue,
            ambient_path=args.ambient,
            outdir=args.outdir,
            name=args.name,
            dialogue_offset_sec=args.dialogue_offset,
            enter_db=args.enter_db,
            exit_db=args.exit_db,
            enter_confirm_sec=args.enter_confirm,
            hold_sec=args.hold,
            analysis_block_ms=args.analysis_block_ms,
            duck_db=args.duck_db,
            duck_time_sec=args.duck_time,
            release_time_sec=args.release_time,
            protect_sec=args.protect,
            mode=args.mode,
            title=args.title,
        )
    except (ValueError, FileNotFoundError, wave.Error) as exc:
        print(f"duckmix: 错误: {exc}", file=sys.stderr)
        return 1

    print(summary_text(result.report))
    print("\n试听核对页面（用浏览器打开）: " + result.report["outputs"]["review"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
