"""命令行入口:

    python3 -m midi_slicer info <input.mid>
    python3 -m midi_slicer cut <input.mid> --plan segments.json --outdir out/
    python3 -m midi_slicer cut <input.mid> --segment NAME:START:END [--segment ...]
        [--channels 1,2] [--strict]

声道编号在 CLI / plan 中一律使用 MIDI 惯例 1..16 (引擎内部转 0-based)。
区间刻度为 PPQ tick 整数, [start, end) 含起点不含终点。
"""

from __future__ import annotations

import argparse
import json
import sys
from typing import Optional

from . import __version__
from .engine import SegmentSpec, analyze_file, run_cut
from .midi import MidiError, UnsupportedTimingError


def _parse_channels(text: Optional[str]) -> Optional[frozenset[int]]:
    if text is None or text.strip() == "":
        return None
    out: set[int] = set()
    for part in text.split(","):
        part = part.strip()
        if not part:
            continue
        try:
            n = int(part)
        except ValueError as e:
            raise MidiError(f"声道编号必须是 1..16 的整数: {part!r}") from e
        if not 1 <= n <= 16:
            raise MidiError(f"声道编号越界 (MIDI 惯例 1..16): {n}")
        out.add(n - 1)
    return frozenset(out)


def _parse_segment_spec(text: str, channels: Optional[frozenset[int]]) -> SegmentSpec:
    parts = text.split(":")
    if len(parts) != 3:
        raise MidiError(
            f"--segment 格式应为 NAME:START_TICK:END_TICK, 得到 {text!r}"
        )
    name, s, e = (p.strip() for p in parts)
    if not name:
        raise MidiError(f"片段名称不能为空: {text!r}")
    try:
        start = int(s)
        end = int(e)
    except ValueError as ex:
        raise MidiError(f"区间刻度必须是整数: {text!r}") from ex
    return SegmentSpec(name=name, start=start, end=end, channels=channels)


def _load_plan(path: str, cli_channels: Optional[frozenset[int]]) -> list[SegmentSpec]:
    try:
        with open(path, "r", encoding="utf-8") as f:
            plan = json.load(f)
    except (OSError, json.JSONDecodeError) as e:
        raise MidiError(f"无法读取区间计划 {path}: {e}") from e
    if not isinstance(plan, dict) or not isinstance(plan.get("segments"), list):
        raise MidiError(f"计划文件 {path} 应为 {{\"segments\": [...]}} 结构")
    specs: list[SegmentSpec] = []
    for i, item in enumerate(plan["segments"]):
        if not isinstance(item, dict):
            raise MidiError(f"计划第 {i + 1} 项不是对象")
        try:
            name = str(item["name"])
            start = int(item["start"])
            end = int(item["end"])
        except (KeyError, TypeError, ValueError) as e:
            raise MidiError(f"计划第 {i + 1} 项缺少 name/start/end 或类型错误: {item}") from e
        ch = cli_channels
        if ch is None and item.get("channels") is not None:
            try:
                ch = _parse_channels(",".join(str(c) for c in item["channels"]))
            except MidiError as e:
                raise MidiError(f"计划片段 {name!r} 的 channels 非法: {e}") from e
        specs.append(SegmentSpec(
            name=name, start=start, end=end, channels=ch,
            purpose=str(item.get("purpose", "")),
        ))
    if not specs:
        raise MidiError("计划中没有任何片段")
    return specs


def _cmd_info(args: argparse.Namespace) -> int:
    an = analyze_file(args.input)
    mf = an.mf
    print(f"文件: {args.input}")
    print(f"格式: MIDI {mf.fmt}    PPQ 刻度: {mf.ppq} ticks/四分音符")
    print(f"SHA256: {an.sha256}")
    print(f"音轨数: {len(mf.tracks)}")
    for t in mf.tracks:
        n_ch = sorted({e.channel for e in t.events if e.etype == "channel" and e.channel is not None})
        print(f"  MTrk#{t.index} 名称={t.name!r} 事件={len(t.events)} "
              f"声道={[c + 1 for c in n_ch]}")
    print(f"速度事件: {len(an.tempo_events)} 个")
    for e in an.tempo_events:
        if e.tempo_us:
            print(f"  tick={e.tick:<6} {60_000_000 / e.tempo_us:8.3f} BPM "
                  f"({e.tempo_us} us/四分)  [{e.event_id()}]")
    print(f"音符实例: {len(an.instances)} 个; 出现声道: {sorted(c + 1 for c in an.channels_present)}")
    if an.diagnostics:
        print("诊断:")
        for d in an.diagnostics:
            print(f"  [{d.level}] {d.code}: {d.message}" + (f" @ {d.where}" if d.where else ""))
    else:
        print("诊断: 无")
    return 0


def _cmd_cut(args: argparse.Namespace) -> int:
    cli_channels = _parse_channels(args.channels)
    specs: list[SegmentSpec] = []
    if args.plan:
        specs.extend(_load_plan(args.plan, cli_channels))
    for text in args.segment or []:
        specs.append(_parse_segment_spec(text, cli_channels))
    if not specs:
        raise MidiError("请通过 --plan 或至少一个 --segment 指定要截取的区间")

    report = run_cut(args.input, specs, args.outdir)

    print(f"已读取源文件 (只读, 未修改): {args.input}")
    for d in report["diagnostics"]:
        print(f"  [{d['level']}] {d['code']}: {d['message']}"
              + (f" @ {d['where']}" if d.get("where") else ""))
    has_problem = False
    for seg in report["segments"]:
        print(
            f"\n片段 {seg['name']}  [{seg['start_tick']}, {seg['end_tick']}) "
            f"长度 {seg['length_ticks']} tick = {seg['beats']:.3f} 拍"
        )
        print(f"  实际时长: {seg['duration_seconds']:.3f} 秒; "
              f"声道: {seg['channels_included']}; "
              f"事件 {seg['counts']['total_rows']} "
              f"(源 {seg['counts']['source_events']} / 边界补 {seg['counts']['boundary_events']}); "
              f"配对 {seg['counts']['note_pairs']} 对")
        print(f"  MIDI  : {args.outdir}/{seg['output_midi']}")
        print(f"  核对单: {args.outdir}/{seg['output_checklist']}")
        for c in seg["self_checks"]:
            if not c["ok"]:
                has_problem = True
                print(f"  自检失败: {c['name']} — {c['detail']}")
        for d in seg["diagnostics"]:
            if d["level"] == "warning" or d["level"] == "error":
                has_problem = True
                print(f"  [{d['level']}] {d['code']}: {d['message']}"
                      + (f" @ {d['where']}" if d.get("where") else ""))
    print(f"\n汇总报告: {args.outdir}/report.json")
    if args.strict and has_problem:
        print("严格模式 (--strict): 存在警告/自检问题, 退出码 3", file=sys.stderr)
        return 3
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="python3 -m midi_slicer",
        description="本地 MIDI 练习轨分段工具: 按 PPQ 刻度区间切片, 重建边界状态并输出 MIDI + 事件核对单",
    )
    p.add_argument("--version", action="version", version=f"midi_slicer {__version__}")
    sub = p.add_subparsers(dest="command", required=True)

    pi = sub.add_parser("info", help="查看 MIDI 文件结构、速度图与诊断")
    pi.add_argument("input", help="输入 .mid/.midi 文件")
    pi.set_defaults(func=_cmd_info)

    pc = sub.add_parser("cut", help="按区间切片并导出 MIDI + 核对单 + report.json")
    pc.add_argument("input", help="输入 .mid/.midi 文件 (只读)")
    pc.add_argument("--outdir", default="midi_slicer/examples/output",
                    help="输出目录 (默认 midi_slicer/examples/output)")
    pc.add_argument("--plan", help="区间计划 JSON (segments 列表)")
    pc.add_argument("--segment", action="append", default=[],
                    help="单个片段 NAME:START:END (tick), 可多次给出")
    pc.add_argument("--channels", help="只保留的 MIDI 声道, 1..16 逗号分隔 (覆盖 plan 内设置)")
    pc.add_argument("--strict", action="store_true",
                    help="存在警告或自检问题时以退出码 3 结束")
    pc.set_defaults(func=_cmd_cut)
    return p


def main(argv: Optional[list[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except (MidiError, OSError) as e:
        print(f"错误 [{getattr(e, 'code', 'MIDI-ERROR')}]: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
