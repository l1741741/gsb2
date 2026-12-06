"""命令行入口：

    python -m plc synth    --out-dir DIR
    python -m plc conceal  --wav IN.wav --losses losses.txt --out-dir DIR ...
    python -m plc segment  --wav IN.wav --losses losses.txt --start A --end B ...
    python -m plc demo     --out-dir DIR
"""

from __future__ import annotations

import argparse
import os
import sys

from .audition import extract_segment, render_sample_table, segment_stats
from .losses import LossTableError, merge_gaps, parse_loss_table
from .report import build_report_dict, render_json_report, render_text_report
from .strategies import conceal
from .synth import periodic_signal, pulse_signal, speech_like_signal
from .wavio import WavFormatError, read_wav, write_wav


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    if not getattr(args, "command", None):
        parser.print_help()
        return 2

    try:
        return args.handler(args)
    except (WavFormatError, LossTableError, ValueError, OSError) as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 2


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m plc",
        description="离线 PCM WAV 丢包补齐与试听工具（纯标准库）",
    )
    sub = parser.add_subparsers(dest="command")

    p_synth = sub.add_parser("synth", help="生成合成语音/信号样例与丢包表")
    p_synth.add_argument("--out-dir", required=True)
    p_synth.set_defaults(handler=cmd_synth)

    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--wav", required=True, help="输入 16k/48k 单声道 16 位 WAV")
    common.add_argument(
        "--losses",
        required=True,
        help="丢包表：文本 '首采样号 样本数'（# 注释）或 JSON 数组",
    )
    common.add_argument(
        "--transition-ms",
        type=float,
        default=1.0,
        help="缺口每侧过渡长度毫秒，允许叠到相邻有效采样（默认 1.0）",
    )
    common.add_argument(
        "--short-gap-ms",
        type=float,
        default=10.0,
        help="短缺口阈值毫秒，阈值内走线性插值（默认 10.0）",
    )
    common.add_argument(
        "--decay-ms",
        type=float,
        default=40.0,
        help="长缺口单侧衰减目标毫秒，实际不超过缺口一半（默认 40.0）",
    )

    p_conceal = sub.add_parser(
        "conceal", parents=[common], help="导出静音/连续性两个补齐版本与报告"
    )
    p_conceal.add_argument("--out-dir", required=True)
    p_conceal.add_argument(
        "--silence-out", default=None, help="静音补齐 WAV 路径（默认输出目录内）"
    )
    p_conceal.add_argument(
        "--continuity-out", default=None, help="连续性补齐 WAV 路径（默认输出目录内）"
    )
    p_conceal.add_argument("--report", default=None, help="文本报告路径")
    p_conceal.add_argument("--json-report", default=None, help="JSON 报告路径")
    p_conceal.set_defaults(handler=cmd_conceal)

    p_seg = sub.add_parser(
        "segment", parents=[common], help="导出同一区间的对照试听切片"
    )
    p_seg.add_argument("--start", type=int, required=True, help="切片首采样号")
    p_seg.add_argument("--end", type=int, required=True, help="切片结束采样号（不含）")
    p_seg.add_argument("--out-dir", required=True)
    p_seg.add_argument(
        "--table", default=None, help="逐样本对照表文本路径（默认输出目录内）"
    )
    p_seg.set_defaults(handler=cmd_segment)

    p_demo = sub.add_parser(
        "demo", help="端到端演示：合成样例 -> 补齐 -> 报告 -> 切片 -> 自检"
    )
    p_demo.add_argument("--out-dir", required=True)
    p_demo.add_argument("--transition-ms", type=float, default=1.0)
    p_demo.set_defaults(handler=cmd_demo)
    return parser


def _load_run(args) -> tuple:
    wav = read_wav(args.wav)
    with open(args.losses, "r", encoding="utf-8") as fh:
        text = fh.read()
    items = parse_loss_table(text, len(wav.samples))
    gaps = merge_gaps(items)
    result = conceal(
        wav.samples,
        wav.frame_rate,
        gaps,
        items=items,
        transition_ms=args.transition_ms,
        short_gap_ms=getattr(args, "short_gap_ms", 10.0),
        decay_ms=getattr(args, "decay_ms", 40.0),
    )
    return wav, items, gaps, result


def cmd_conceal(args) -> int:
    wav, items, gaps, result = _load_run(args)
    os.makedirs(args.out_dir, exist_ok=True)
    base = os.path.splitext(os.path.basename(args.wav))[0]

    silence_path = args.silence_out or os.path.join(
        args.out_dir, f"{base}.silence.wav"
    )
    cont_path = args.continuity_out or os.path.join(
        args.out_dir, f"{base}.continuity.wav"
    )
    report_path = args.report or os.path.join(args.out_dir, f"{base}.report.txt")
    json_path = args.json_report or os.path.join(
        args.out_dir, f"{base}.report.json"
    )

    write_wav(silence_path, result.silence_samples, wav.frame_rate)
    write_wav(cont_path, result.continuity_samples, wav.frame_rate)

    report = build_report_dict(
        result, wav.samples, loss_table_path=args.losses, source_path=args.wav
    )
    with open(report_path, "w", encoding="utf-8") as fh:
        fh.write(render_text_report(report) + "\n")
    with open(json_path, "w", encoding="utf-8") as fh:
        fh.write(render_json_report(report) + "\n")

    print(f"静音补齐:     {silence_path} ({len(result.silence_samples)} 样本)")
    print(f"连续性补齐:   {cont_path} ({len(result.continuity_samples)} 样本)")
    print(f"文本报告:     {report_path}")
    print(f"JSON 报告:    {json_path}")
    _print_global_check(report)
    return 0


def cmd_segment(args) -> int:
    wav, items, gaps, result = _load_run(args)
    os.makedirs(args.out_dir, exist_ok=True)
    base = os.path.splitext(os.path.basename(args.wav))[0]
    tag = f"{args.start}-{args.end}"

    segment = extract_segment(
        wav.samples,
        result.silence_samples,
        result.continuity_samples,
        args.start,
        args.end,
    )
    for label, data in (
        ("original", segment.original),
        ("silence", segment.silence),
        ("continuity", segment.continuity),
    ):
        path = os.path.join(args.out_dir, f"{base}.{tag}.{label}.wav")
        write_wav(path, data, wav.frame_rate)

    gap_ranges = [(g.start, g.end) for g in gaps]
    table_path = args.table or os.path.join(
        args.out_dir, f"{base}.{tag}.samples.txt"
    )
    with open(table_path, "w", encoding="utf-8") as fh:
        fh.write(render_sample_table(segment, gap_ranges) + "\n")

    stats = segment_stats(segment)
    print(
        f"切片 [{segment.start}, {segment.end}) 长度 {segment.length}，"
        f"三份 WAV 与对照表已写入 {args.out_dir}"
    )
    for warning in segment.warnings:
        print(f"  提示: {warning}")
    print(f"逐样本对照表: {table_path}")
    print(f"最大跳变(LSB): {stats['max_step']}")
    return 0


def cmd_synth(args) -> int:
    os.makedirs(args.out_dir, exist_ok=True)
    written = _write_synth_bundle(args.out_dir)
    for path in written:
        print(path)
    return 0


def _write_synth_bundle(out_dir: str) -> list[str]:
    signals = {
        "pulse16k": (pulse_signal(16000), 16000),
        "periodic16k": (periodic_signal(16000), 16000),
        "speech16k": (speech_like_signal(16000), 16000),
        "speech48k": (speech_like_signal(48000), 48000),
    }
    written: list[str] = []
    for name, (samples, rate) in signals.items():
        path = os.path.join(out_dir, f"{name}.wav")
        write_wav(path, samples, rate)
        written.append(path)

    # 同样的丢包时间模式，按采样率换算，保证两份记录对应同一批时刻
    for rate in (16000, 48000):
        table = demo_loss_table(rate)
        path = os.path.join(out_dir, f"losses-{rate}.txt")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(render_loss_table(table, rate))
        written.append(path)
    return written


def demo_loss_table(frame_rate: int) -> list[tuple[int, int]]:
    """演示用丢包表（毫秒定义，按采样率换算）。

    覆盖：从首样本开始丢包、相邻项、重叠项、短缺口、长缺口、
    紧邻的成对缺口（中间有效样本极少）、末尾刚好到文件长度。
    """
    # 5/6 为成对紧邻缺口：各 5 ms，中间只隔 2 个有效样本
    pair_start_ms = 350.0
    pair_len_ms = 5.0
    pair_gap_samples = 2
    second_start_ms = (
        pair_start_ms
        + pair_len_ms
        + pair_gap_samples * 1000.0 / frame_rate
    )
    ms_entries = [
        (0.0, 12.0),        # 0  从首样本开始丢包（短）
        (60.0, 8.0),        # 1  短缺口
        (120.0, 4.0),       # 2  与下一项相邻，合并为一个缺口
        (124.0, 6.0),       # 3
        (200.0, 60.0),      # 4  较长连丢，衰减到静音
        (pair_start_ms, pair_len_ms),     # 5
        (second_start_ms, pair_len_ms),   # 6
        (500.0, 10.0),      # 7  与下一项重叠，合并
        (505.0, 12.0),      # 8
        (2350.0, 50.0),     # 9  末尾刚好碰到文件长度
    ]
    n = int(frame_rate * 2.4)

    table: list[tuple[int, int]] = []
    for start_ms, length_ms in ms_entries:
        start = int(round(frame_rate * start_ms / 1000.0))
        length = int(round(frame_rate * length_ms / 1000.0))
        table.append((start, length))
    # 防御性自检：全部落在文件内
    for start, length in table:
        assert start >= 0 and length > 0 and start + length <= n
    return table


def render_loss_table(table: list[tuple[int, int]], frame_rate: int) -> str:
    lines = [
        f"# 演示丢包表（{frame_rate} Hz），每行: 首采样号 样本数",
        "# 含首样本丢包、相邻/重叠项、短/长缺口、紧邻成对缺口、尾端到文件长度",
    ]
    for start, length in table:
        lines.append(f"{start} {length}")
    return "\n".join(lines) + "\n"


def cmd_demo(args) -> int:
    out_dir = args.out_dir
    os.makedirs(out_dir, exist_ok=True)
    _write_synth_bundle(out_dir)

    failures: list[str] = []
    for rate in (16000, 48000):
        wav_name = "speech16k.wav" if rate == 16000 else "speech48k.wav"
        wav_path = os.path.join(out_dir, wav_name)
        losses_path = os.path.join(out_dir, f"losses-{rate}.txt")
        nested = argparse.Namespace(
            wav=wav_path,
            losses=losses_path,
            out_dir=os.path.join(out_dir, f"run-{rate}"),
            transition_ms=args.transition_ms,
            short_gap_ms=10.0,
            decay_ms=40.0,
            silence_out=None,
            continuity_out=None,
            report=None,
            json_report=None,
        )
        cmd_conceal(nested)

        wav = read_wav(wav_path)
        with open(losses_path, encoding="utf-8") as fh:
            items = parse_loss_table(fh.read(), len(wav.samples))
        gaps = merge_gaps(items)
        result = conceal(
            wav.samples,
            rate,
            gaps,
            items=items,
            transition_ms=args.transition_ms,
        )

        # 自检 1：长度与原始 WAV 完全一致
        for label, data in (
            ("silence", result.silence_samples),
            ("continuity", result.continuity_samples),
        ):
            if len(data) != len(wav.samples):
                failures.append(f"{rate} {label} 长度不一致")

        # 自检 2：改动区间外逐样本保持
        report = build_report_dict(result, wav.samples)
        for label in ("silence", "continuity"):
            pres = report["global"][label]["preservation"]
            if not pres["length_equal"] or pres["unexpected_changes"] != 0:
                failures.append(f"{rate} {label} 保持性校验失败: {pres}")

        # 自检 3：首样本缺口不能引用任何“历史”
        head_gap = gaps[0]
        if head_gap.start != 0:
            failures.append(f"{rate} 演示表首项未从 0 开始")
        if result.continuity_samples[0] != 0:
            failures.append(f"{rate} 首样本补音非 0，疑似引用了未声明历史")

        # 对照试听：紧邻成对缺口（两侧素材极少）与尾端缺口
        pair_start = int(round(rate * 0.350)) - 4
        pair_end = int(round(rate * 0.370)) + 4
        seg_ns = argparse.Namespace(
            wav=wav_path,
            losses=losses_path,
            out_dir=os.path.join(out_dir, f"run-{rate}", "segments"),
            transition_ms=args.transition_ms,
            short_gap_ms=10.0,
            decay_ms=40.0,
            start=pair_start,
            end=pair_end,
            table=None,
        )
        cmd_segment(seg_ns)

        tail_start = len(wav.samples) - int(round(rate * 0.12))
        seg_tail = argparse.Namespace(**vars(seg_ns))
        seg_tail.start = tail_start
        seg_tail.end = len(wav.samples)
        cmd_segment(seg_tail)

    if failures:
        for failure in failures:
            print(f"自检失败: {failure}", file=sys.stderr)
        return 1
    print("\n全部演示自检通过：长度一致、区间外样本保持、首/尾缺口处理正确。")
    return 0


def _print_global_check(report: dict) -> None:
    for label, key in (("静音补齐", "silence"), ("连续性补齐", "continuity")):
        block = report["global"][key]
        pres = block["preservation"]
        status = "OK" if pres["unexpected_changes"] == 0 else "异常"
        print(
            f"[{status}] {label}: 长度一致={pres['length_equal']} "
            f"区间外改动={pres['unexpected_changes']} "
            f"最大相邻跳变={block['max_step']} LSB"
        )


if __name__ == "__main__":
    raise SystemExit(main())
