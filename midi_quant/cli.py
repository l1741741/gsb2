"""本地整拍命令行入口。

示例：
  python -m midi_quant make-sample --outdir examples
  python -m midi_quant quantize in.mid out.mid out.csv \
      --tracks 1 --channels 1 --subdivisions 2 --swing 0.62 \
      --strength 0.8 --max-distance 0.25beat --min-length 0.1beat
  python -m midi_quant dump out.mid
"""

from __future__ import annotations

import argparse
import os
import sys

from .grid import TempoMap
from .midi_io import (
    CC, NOTE_OFF, NOTE_ON, ChannelEvent, MetaEvent, SysexEvent,
    META_NAMES, read_midi, write_midi,
)
from .quantize import QuantSettings, quantize
from .report import write_csv
from .sample import build_sample, to_type_zero


def _parse_tick_or_beat(text: str, ppq: int) -> int:
    text = text.strip()
    if text.endswith("beat"):
        return round(float(text[:-4]) * ppq)
    if text.endswith("b"):
        return round(float(text[:-1]) * ppq)
    return int(text)


def _parse_index_list(text: str | None) -> set[int] | None:
    if not text:
        return None
    out: set[int] = set()
    for part in text.split(","):
        part = part.strip()
        if part:
            out.add(int(part))
    return out


def _parse_channels(text: str | None) -> set[int] | None:
    # CLI 用人类习惯的 1..16，内部转 0..15
    raw = _parse_index_list(text)
    return None if raw is None else {c - 1 for c in raw}


def _parse_keep_range(text: str | None, ppq: int
                      ) -> tuple[int | None, int | None]:
    if not text:
        return None, None
    lo_s, hi_s = text.split(":", 1)
    lo = _parse_tick_or_beat(lo_s, ppq) if lo_s.strip() else None
    hi = _parse_tick_or_beat(hi_s, ppq) if hi_s.strip() else None
    return lo, hi


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="midi_quant",
        description="把键盘 MIDI 音头吸附到带摇摆比例的鼓组拍子网格")
    sub = parser.add_subparsers(dest="command", required=True)

    q = sub.add_parser("quantize", help="读取 MIDI 并输出整拍后的 MIDI + CSV")
    q.add_argument("input")
    q.add_argument("output_midi")
    q.add_argument("output_csv")
    q.add_argument("--tracks",
                   help="参与处理的轨道号（0 起，逗号分隔）；缺省全部轨道")
    q.add_argument("--channels",
                   help="参与处理的声道号（1..16，逗号分隔）；缺省全部声道")
    q.add_argument("--subdivisions", type=int, default=2,
                   help="每拍分格数，必须为 >=2 的偶数（默认 2，即半拍网格）")
    q.add_argument("--swing", type=float, default=0.5,
                   help="成对分格的摇摆比例，开区间 (0,1)，0.5 为等分（默认 0.5）")
    q.add_argument("--strength", type=float, default=1.0,
                   help="校正程度 0..1，1 为完全吸附（默认 1）")
    q.add_argument("--max-distance",
                   help="允许吸附的最大距离，如 120 或 0.25beat；缺省不限")
    q.add_argument("--tie", choices=("earlier", "later"), default="earlier",
                   help="等距离落点规则（默认 earlier，取靠前落点）")
    q.add_argument("--off-mode", choices=("keep_length", "quantize_off"),
                   default="keep_length",
                   help="keep_length 保留按住时长；quantize_off 独立修正音尾")
    q.add_argument("--min-length", default="0",
                   help="最短音长，tick 或如 0.1beat；不足时延长音尾")
    q.add_argument("--keep-range",
                   help="保留区间，格式 '起:止'，可写 beat 或 tick，如 2beat:4beat；"
                        "区间内音头不移动")
    q.add_argument("--quiet", action="store_true", help="只输出错误与告警")

    d = sub.add_parser("dump", help="打印事件报告（绝对 tick / 拍 / 秒），供核对")
    d.add_argument("input")

    s = sub.add_parser("make-sample", help="生成覆盖各类边界的小样 0 型与 1 型文件")
    s.add_argument("--outdir", default="examples")
    return parser


def cmd_quantize(args: argparse.Namespace) -> int:
    midi = read_midi(args.input)
    ppq = midi.division
    keep_lo, keep_hi = _parse_keep_range(args.keep_range, ppq)
    max_dist = None
    if args.max_distance:
        max_dist = _parse_tick_or_beat(args.max_distance, ppq)

    settings = QuantSettings(
        subdivisions=args.subdivisions,
        swing_ratio=args.swing,
        strength=args.strength,
        max_distance_ticks=max_dist,
        tie=args.tie,
        off_mode=args.off_mode,
        min_length_ticks=_parse_tick_or_beat(args.min_length, ppq),
        keep_range_start_tick=keep_lo,
        keep_range_end_tick=keep_hi,
        selected_tracks=_parse_index_list(args.tracks),
        selected_channels=_parse_channels(args.channels),
    )

    reports, warnings, _grid = quantize(midi, settings)
    write_midi(midi, args.output_midi)
    tempo = TempoMap(midi)
    write_csv(args.output_csv, reports, tempo, ppq)

    if not args.quiet:
        moved = sum(1 for r in reports if r.moved)
        overlaps_before = sum(1 for r in reports if r.overlap_before)
        overlaps_after = sum(1 for r in reports if r.overlap_after)
        pedals = sum(1 for r in reports if r.pedal_release_tick is not None)
        print(f"音符总数 {len(reports)}，移动 {moved} 个；"
              f"原重叠 {overlaps_before} 个音、修正后重叠 {overlaps_after} 个音；"
              f"含踏板关系报告 {pedals} 个音")
        print(f"输出 MIDI: {args.output_midi}")
        print(f"对照 CSV : {args.output_csv}")
    for w in warnings:
        print(f"警告: {w}", file=sys.stderr)
    return 0


def _describe_event(ev, tempo: TempoMap) -> str:
    if isinstance(ev, ChannelEvent):
        names = {NOTE_OFF: "note-off", NOTE_ON: "note-on", CC: "cc"}
        kind = names.get(ev.status_hi, f"status0x{ev.status_hi:X}")
        if ev.status_hi == CC:
            detail = f"cc{ev.data1}={ev.data2}"
        else:
            detail = f"pitch={ev.data1} vel={ev.data2}"
        return (f"tick={ev.tick:6d} beat={tempo.beat_fraction(ev.tick):8.4f} "
                f"sec={tempo.tick_to_seconds(ev.tick):8.4f} "
                f"ch{ev.channel + 1:2d} {kind:8s} {detail}")
    if isinstance(ev, MetaEvent):
        name = META_NAMES.get(ev.meta_type, f"meta0x{ev.meta_type:02X}")
        return (f"tick={ev.tick:6d} beat={tempo.beat_fraction(ev.tick):8.4f} "
                f"META {name} data={ev.data.hex()}")
    if isinstance(ev, SysexEvent):
        return f"tick={ev.tick:6d} SYSEX data={ev.data.hex()}"
    return str(ev)


def cmd_dump(args: argparse.Namespace) -> int:
    midi = read_midi(args.input)
    tempo = TempoMap(midi)
    print(f"format={midi.format_type} ppq={midi.division} "
          f"tracks={len(midi.tracks)}")
    for ti, track in enumerate(midi.tracks):
        print(f"--- track {ti} ({len(track.events)} events) ---")
        for ev in sorted(track.events, key=lambda e: (e.tick, e.order)):
            print(_describe_event(ev, tempo))
    return 0


def cmd_make_sample(args: argparse.Namespace) -> int:
    os.makedirs(args.outdir, exist_ok=True)
    one = build_sample()
    zero = to_type_zero(one)
    p1 = os.path.join(args.outdir, "sample_type1.mid")
    p0 = os.path.join(args.outdir, "sample_type0.mid")
    write_midi(one, p1)
    write_midi(zero, p0)
    print(f"已生成 {p1}（1 型，3 轨）与 {p0}（0 型，单轨合并）")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command == "quantize":
        return cmd_quantize(args)
    if args.command == "dump":
        return cmd_dump(args)
    if args.command == "make-sample":
        return cmd_make_sample(args)
    parser.error(f"未知子命令 {args.command}")
    return 2
