"""pcmcache 命令行：pcm_pack / pcm_unpack 两个命令的入口实现。

一对命令：

* ``pcm_pack INPUT.wav OUT.pcmc [--block-frames N] [--json]``
* ``pcm_unpack CACHE.pcmc [OUT.wav] [--start S] [--end E] [--json]``
  ``pcm_unpack CACHE.pcmc --verify [--json]``
  ``pcm_unpack CACHE.pcmc --inspect [--json]``

退出码：0 成功；1 用法/文件格式错误；2 校验发现坏块或区间命中坏块。
"""

from __future__ import annotations

import argparse
import json
import struct
import sys

from .api import DEFAULT_BLOCK_FRAMES, DecodeReport, EncodeStats, decode_cache, encode_wav, verify_cache
from .container import BlockCorrupt, CacheError
from .wav import WavError


def _print_json(obj) -> None:
    print(json.dumps(obj, ensure_ascii=False, indent=2))


def _format_pack_human(stats: EncodeStats) -> str:
    modes = stats.mode_counts()
    mode_text = "、".join(f"{name} {count}" for name, count in sorted(modes.items())) or "无"
    lines = [
        f"编码完成: {stats.input_path} -> {stats.cache_path}",
        f"  格式 PCMC v1 | {stats.sample_rate} Hz | {stats.channels} 声道 | "
        f"{stats.total_frames} 采样帧 | {stats.block_count} 块（块长 {stats.block_frames} 帧）",
        f"  原始 PCM 字节: {stats.raw_pcm_bytes} | 缓存文件: {stats.cache_bytes} | "
        f"体积比 {stats.ratio:.3f}（减小 {stats.saved_fraction * 100:.1f}%）",
        f"  声道块编码分布: {mode_text}（按声道块计）",
    ]
    return "\n".join(lines)


def _format_decode_human(rep: DecodeReport) -> str:
    lines = [
        "PCMC 解码报告",
        f"  缓存: {rep.cache_path}",
        f"  采样率: {rep.sample_rate} Hz | 声道: {rep.channels} | 原始总帧数: {rep.total_frames}",
        f"  导出区间: 帧 [{rep.start}, {rep.end})，共 {rep.frames} 帧（半开区间）",
    ]
    if rep.blocks:
        span_text = "、".join(f"#{b['index']} [{b['start_frame']},{b['end_frame']})" for b in rep.blocks)
        lines.append(f"  实际读取块: {span_text}")
    if rep.frames > 0:
        first_text = "，".join(f"ch{c}={v}" for c, v in enumerate(rep.first))
        last_text = "，".join(f"ch{c}={v}" for c, v in enumerate(rep.last))
        lines.append(f"  首采样 @帧{rep.start}: {first_text}")
        lines.append(f"  末采样 @帧{rep.end - 1}: {last_text}")
    if rep.output_path:
        lines.append(f"  已写出 WAV: {rep.output_path}")
    return "\n".join(lines)


def _format_verify_human(report) -> str:
    lines = [
        "PCMC 块校验报告",
        f"  文件: {report.path}",
    ]
    if report.fatal:
        lines.append(f"  致命错误: {report.fatal}")
        return "\n".join(lines)
    lines += [
        f"  {report.sample_rate} Hz | {report.channels} 声道 | 总帧 {report.total_frames} | "
        f"块长 {report.block_frames} | 块数 {report.block_count} | 索引 CRC: "
        f"{'OK' if report.index_crc_ok else 'BAD'}",
    ]
    for b in report.blocks:
        rng = f"[{b.start},{b.start + b.count})"
        if b.ok:
            modes = "/".join(b.modes) if b.modes else "-"
            lines.append(
                f"  OK   块 #{b.index:<3} 原帧范围 {rng:<16} {b.count:>5} 帧 "
                f"记录 {b.record_bytes:>6}B payload {b.payload_bytes:>6}B 编码 {modes}"
            )
        else:
            lines.append(
                f"  BAD  块 #{b.index:<3} 原帧范围 {rng:<16} {b.count:>5} 帧 —— {b.reason}"
            )
    lines.append(
        f"  汇总: {report.block_count - report.bad_count}/{report.block_count} 块正常，"
        f"{report.bad_count} 块损坏"
    )
    return "\n".join(lines)


def _format_inspect_human(report) -> str:
    if report.fatal:
        return _format_verify_human(report)
    lines = [
        "PCMC 缓存检视",
        f"  文件: {report.path}  (PCMC v1)",
        f"  采样率={report.sample_rate} 声道={report.channels} 总帧数={report.total_frames} "
        f"块长={report.block_frames} 块数={report.block_count} 索引CRC={'OK' if report.index_crc_ok else 'BAD'}",
        "  块号 | 原采样范围 | 帧数 | 记录字节 | payload字节 | 各声道编码(段字节)",
    ]
    for b in report.blocks:
        if b.ok:
            detail = " ; ".join(f"{m}({n}B)" for m, n in zip(b.modes, b.segment_bytes))
            lines.append(
                f"  #{b.index:<3} | [{b.start},{b.start + b.count}) | {b.count:>5} | "
                f"{b.record_bytes:>7} | {b.payload_bytes:>7} | {detail}"
            )
        else:
            lines.append(
                f"  #{b.index:<3} | [{b.start},{b.start + b.count}) | {b.count:>5} | "
                f"{'?':>7} | {'?':>7} | 损坏: {b.reason}"
            )
    return "\n".join(lines)


def build_pack_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="pcm_pack",
        description="把 16 位单/立体声 PCM WAV 编码为 PCMC 分块无损缓存。",
    )
    p.add_argument("input", help="输入 WAV 路径（16-bit PCM，单/立体声）")
    p.add_argument("output", help="输出 .pcmc 缓存路径")
    p.add_argument(
        "--block-frames",
        type=int,
        default=DEFAULT_BLOCK_FRAMES,
        help=f"每块采样帧数（默认 {DEFAULT_BLOCK_FRAMES}；剪辑/测试可用更小值如 128）",
    )
    p.add_argument("--json", action="store_true", help="以 JSON 输出编码统计")
    return p


def pack_main(argv: list[str] | None = None) -> int:
    args = build_pack_parser().parse_args(argv)
    if args.block_frames < 1:
        print("pcm_pack: error: --block-frames 必须 >= 1", file=sys.stderr)
        return 1
    try:
        stats = encode_wav(args.input, args.output, block_frames=args.block_frames)
    except (WavError, CacheError, OSError, struct.error, ValueError) as e:
        print(f"pcm_pack: error: {e}", file=sys.stderr)
        return 1
    if args.json:
        _print_json(stats.to_dict())
    else:
        print(_format_pack_human(stats))
    return 0


def build_unpack_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="pcm_unpack",
        description="解码/校验/检视 PCMC 缓存；支持按半开采样区间直接解码。",
    )
    p.add_argument("cache", help="输入 .pcmc 缓存路径")
    p.add_argument("output", nargs="?", help="解码输出 WAV 路径（decode 模式可省略，仅出报告）")
    p.add_argument("--start", type=int, default=None, help="区间起始帧（含，默认 0）")
    p.add_argument("--end", type=int, default=None, help="区间结束帧（不含，默认总帧数）")
    action = p.add_mutually_exclusive_group()
    action.add_argument("--verify", action="store_true", help="校验索引与全部块的 CRC，定位坏块")
    action.add_argument("--inspect", action="store_true", help="列出头部与每块编码/体积明细")
    p.add_argument("--json", action="store_true", help="以 JSON 输出报告")
    return p


def unpack_main(argv: list[str] | None = None) -> int:
    args = build_unpack_parser().parse_args(argv)

    if args.verify or args.inspect:
        try:
            report = verify_cache(args.cache)
        except (CacheError, OSError) as e:
            print(f"pcm_unpack: error: {e}", file=sys.stderr)
            return 1
        if args.json:
            _print_json(report.to_dict())
        else:
            print(_format_inspect_human(report) if args.inspect else _format_verify_human(report))
        return 0 if report.ok else 2

    try:
        rep = decode_cache(args.cache, args.output, start=args.start, end=args.end)
    except BlockCorrupt as e:
        print(f"pcm_unpack: 无法完整导出：{e}", file=sys.stderr)
        print(
            "  提示: 可改用 --start/--end 单独导出落在其它完好块内的区间；"
            "或先用 --verify 查看全部坏块。",
            file=sys.stderr,
        )
        return 2
    except (CacheError, WavError, OSError, ValueError) as e:
        print(f"pcm_unpack: error: {e}", file=sys.stderr)
        return 1

    if args.json:
        _print_json(rep.to_dict())
    else:
        print(_format_decode_human(rep))
    return 0
