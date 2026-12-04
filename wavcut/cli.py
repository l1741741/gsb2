"""命令行入口：``python -m wavcut <manifest> --outdir <dir>``。"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import Sequence

from . import __version__
from .cutter import ManifestValidationError, run_cut
from .manifest import ManifestLoadError


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="wavcut",
        description="从 PCM WAV（16/24-bit、单/立体声）按清单批量取样，"
        "支持秒/采样时间、前后余量、cue 标记迁移与外部坐标清单。",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument(
        "manifest",
        help="取样清单路径（.csv 或 .json/.jsonl）；时间填整数采样数或十进制秒",
    )
    parser.add_argument(
        "--outdir",
        default="wavcut_output",
        help="分段 WAV 与 segments_report.json/csv 的输出目录",
    )
    parser.add_argument(
        "--source",
        default=None,
        help="清单行未填 source 时使用的默认源 WAV（相对路径相对于当前工作目录）",
    )
    parser.add_argument(
        "--overwrite",
        action="store_true",
        help="允许覆盖已存在的输出 WAV 与报告；默认绝不覆盖，发现已存在即预检失败",
    )
    parser.add_argument(
        "--version",
        action="version",
        version=f"wavcut {__version__}",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    try:
        report = run_cut(
            args.manifest,
            args.outdir,
            default_source=args.source,
            overwrite=args.overwrite,
        )
    except ManifestLoadError as exc:
        print(f"[清单错误] {exc}", file=sys.stderr)
        return 2
    except ManifestValidationError as exc:
        print(f"[校验失败] {exc}", file=sys.stderr)
        return 2
    except Exception as exc:  # 运行期错误：保留清晰退出码
        print(f"[切割失败] {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1

    out_dir = Path(args.outdir)
    print(f"完成：共 {report['segment_count']} 段，输出目录 {out_dir}")
    print(f"外部清单：{out_dir / 'segments_report.json'}")
    print(f"          {out_dir / 'segments_report.csv'}（Excel 可直接打开）")
    for seg in report["segments"]:
        cut = seg["actual_cut"]
        core = seg["core"]
        markers = len(seg["markers_included"])
        clip = []
        if cut["margin_before_clipped_to_file_edge"]:
            clip.append("前余量贴边裁切")
        if cut["margin_after_clipped_to_file_edge"]:
            clip.append("后余量贴边裁切")
        clip_text = f" [{', '.join(clip)}]" if clip else ""
        print(
            f"  - {seg['name']}: {seg['output_file']} "
            f"核心源[{core['start_source_sample']},"
            f"{core['end_source_sample_exclusive']}) "
            f"输出坐标[{core['start_output_sample']},"
            f"{core['end_output_sample_exclusive']}) "
            f"帧数={cut['output_frames']} 标记={markers}{clip_text}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
