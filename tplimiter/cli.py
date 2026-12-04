"""Command line interface for the true-peak limiter."""

from __future__ import annotations

import argparse
import json
import sys

from . import __version__
from .config import (
    ConfigError,
    apply_overrides,
    load_config,
    parse_channel_list,
    GroupConfig,
)
from .limiter import process_file
from .meter import MeterSet
from .report import build_report, format_console_summary, write_report
from .samples import generate_samples
from .wavio import WavFormatError, iter_blocks, probe


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="tplimiter",
        description=(
            "Local true-peak analysis and linked-group limiting for 16/24-bit "
            "integer PCM WAV files (44.1/48 kHz, 1..8 channels)."
        ),
    )
    parser.add_argument(
        "--version", action="version", version="%(prog)s " + __version__
    )
    sub = parser.add_subparsers(dest="command", required=True)

    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--config", metavar="JSON", help="JSON configuration file")
    common.add_argument(
        "--limit-db", type=float, help="true-peak limit in dBFS (<= 0)"
    )
    common.add_argument(
        "--oversample", type=int, help="inter-sample oversampling factor (4..16)"
    )
    common.add_argument("--lookahead-ms", type=float, help="limiter attack look-ahead")
    common.add_argument("--release-ms", type=float, help="limiter release time")
    common.add_argument(
        "--guard-db", type=float, help="extra safety margin under the limit"
    )
    common.add_argument(
        "--merge-gap-ms",
        type=float,
        help="merge over-limit intervals closer than this",
    )
    common.add_argument(
        "--block-frames", type=int, default=8192, help="streaming block size"
    )
    common.add_argument("--report", metavar="JSON", help="write a JSON report here")
    common.add_argument("--json", action="store_true", help="print the report as JSON")

    analyse = sub.add_parser("analyze", parents=[common], help="report peaks only")
    analyse.add_argument("input", help="input WAV file")
    analyse.add_argument(
        "--group",
        action="append",
        default=[],
        metavar="NAME=CHANNELS",
        help="linked group, e.g. --group front=0,1 (0-based; repeatable)",
    )
    analyse.add_argument("--channel-names", help="comma-separated channel labels")

    limit = sub.add_parser("limit", parents=[common], help="limit and verify")
    limit.add_argument("input", help="input WAV file")
    limit.add_argument("output", help="output WAV file")
    limit.add_argument(
        "--group",
        action="append",
        default=[],
        metavar="NAME=CHANNELS",
        help="linked group, e.g. --group front=0,1 (0-based; repeatable)",
    )
    limit.add_argument("--channel-names", help="comma-separated channel labels")

    samples = sub.add_parser("samples", help="write deterministic validation WAVs")
    samples.add_argument("outdir", help="directory for the sample files")
    return parser


def _groups_from_args(args) -> list[GroupConfig]:
    groups = []
    for spec in args.group:
        if "=" not in spec:
            raise ConfigError("--group expects NAME=CHANNELS (got %r)" % spec)
        name, channels = spec.split("=", 1)
        name = name.strip()
        if not name:
            raise ConfigError("--group name must not be empty")
        groups.append(GroupConfig(name, tuple(parse_channel_list(channels))))
    return groups


def _apply_cli(config, args):
    overrides = {
        "limit_db": args.limit_db,
        "oversample": args.oversample,
        "lookahead_ms": args.lookahead_ms,
        "release_ms": args.release_ms,
        "guard_db": args.guard_db,
        "merge_gap_ms": args.merge_gap_ms,
    }
    if args.channel_names:
        config.channel_names = [n.strip() for n in args.channel_names.split(",")]
    if args.group:
        config.groups = _groups_from_args(args)
    return apply_overrides(config, overrides)


def _measure(path: str, config, groups, block_frames: int) -> tuple:
    info = probe(path)
    meter_set = MeterSet(
        info.total_frames,
        info.sample_rate,
        info.channels,
        [g.channels for g in groups],
        config.limit_db,
        config.oversample,
        config.half_width,
        int(round(config.merge_gap_ms * info.sample_rate / 1000.0)),
    )
    for start, channels_data in iter_blocks(path, block_frames):
        meter_set.feed(start, channels_data)
    meter_set.finish()
    return info, meter_set


def _cmd_analyze(args) -> int:
    config = _apply_cli(load_config(args.config), args)
    if args.block_frames < 1:
        raise ConfigError("--block-frames must be >= 1")
    info = probe(args.input)
    groups = config.resolved_groups(info.channels)
    labels = config.channel_labels(info.channels)
    info, measured = _measure(args.input, config, groups, args.block_frames)
    report = build_report(
        mode="analyze",
        config=config,
        info=info,
        groups=groups,
        labels=labels,
        measured=measured,
        block_frames=args.block_frames,
        input_path=args.input,
    )
    if args.json:
        json.dump(report, sys.stdout, ensure_ascii=False, indent=2)
        sys.stdout.write("\n")
    else:
        format_console_summary(report, sys.stdout)
    if args.report:
        write_report(report, args.report)
    return 0


def _cmd_limit(args) -> int:
    config = _apply_cli(load_config(args.config), args)
    if args.block_frames < 1:
        raise ConfigError("--block-frames must be >= 1")
    info = probe(args.input)
    groups = config.resolved_groups(info.channels)
    labels = config.channel_labels(info.channels)

    stats = process_file(
        info,
        args.input,
        args.output,
        config,
        [g.channels for g in groups],
        args.block_frames,
    )
    output_info = probe(args.output)
    if output_info.channels != info.channels:
        raise WavFormatError("output channel count changed unexpectedly")
    if output_info.sample_rate != info.sample_rate:
        raise WavFormatError("output sample rate changed unexpectedly")
    if output_info.sample_width != info.sample_width:
        raise WavFormatError("output bit depth changed unexpectedly")
    if output_info.total_frames != info.total_frames:
        raise WavFormatError(
            "output has %d frames, input has %d"
            % (output_info.total_frames, info.total_frames)
        )

    output_measured = MeterSet(
        output_info.total_frames,
        output_info.sample_rate,
        output_info.channels,
        [g.channels for g in groups],
        config.limit_db,
        config.oversample,
        config.half_width,
        int(round(config.merge_gap_ms * info.sample_rate / 1000.0)),
    )
    for start, channels_data in iter_blocks(args.output, args.block_frames):
        output_measured.feed(start, channels_data)
    output_measured.finish()

    report = build_report(
        mode="limit",
        config=config,
        info=info,
        groups=groups,
        labels=labels,
        measured=stats.meter_set,
        output_info=output_info,
        output_measured=output_measured,
        group_min_gain=stats.group_min_gain,
        block_frames=args.block_frames,
        input_path=args.input,
        output_path=args.output,
    )
    if args.json:
        json.dump(report, sys.stdout, ensure_ascii=False, indent=2)
        sys.stdout.write("\n")
    else:
        format_console_summary(report, sys.stdout)
    if args.report:
        write_report(report, args.report)
    if not report["verification"]["passed"]:
        return 2
    return 0


def _cmd_samples(args) -> int:
    manifest = generate_samples(args.outdir)
    for entry in manifest:
        sys.stdout.write(
            "%s  %d Hz  %d ch  %d-bit  %d frames\n"
            % (
                entry["file"],
                entry["sample_rate"],
                entry["channels"],
                entry["bit_depth"],
                entry["frames"],
            )
        )
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "analyze":
            return _cmd_analyze(args)
        if args.command == "limit":
            return _cmd_limit(args)
        if args.command == "samples":
            return _cmd_samples(args)
    except (ConfigError, WavFormatError, ValueError) as exc:
        sys.stderr.write("error: %s\n" % exc)
        return 1
    except OSError as exc:
        sys.stderr.write("I/O error: %s\n" % exc)
        return 1
    parser.error("unknown command")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
