"""Command-line interface for the crossover preview tool."""

from __future__ import annotations

import argparse
import math
import sys
from pathlib import Path

from . import report
from .render import RenderSettings, peak, render, render_preview, scaled_branches
from .signals import make_impulse, make_sweep
from .wavio import WavError, quantize, read_wav, write_wav


def _number(text: str) -> float:
    try:
        return float(text)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"not a number: {text}") from exc


def _gain_db(text: str) -> float:
    value = _number(text)
    if value < -80.0:
        raise argparse.ArgumentTypeError("attenuation deeper than -80 dB is not supported")
    return value


def _non_negative(text: str) -> float:
    value = _number(text)
    if value < 0.0:
        raise argparse.ArgumentTypeError("must be non-negative")
    return value


def _positive(text: str) -> float:
    value = _number(text)
    if value <= 0.0:
        raise argparse.ArgumentTypeError("must be positive")
    return value


def _polarity(text: str) -> int:
    value = text.strip().lower()
    if value in ("+", "+1", "1", "normal", "in", "no"):
        return 1
    if value in ("-", "-1", "inverted", "inv", "180"):
        return -1
    raise argparse.ArgumentTypeError("polarity must be +1 or -1")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="xover",
        description="Split a mono PCM WAV into low and high Linkwitz-Riley branches "
        "and export the two branches plus their sum on one timeline.",
    )
    src = p.add_mutually_exclusive_group(required=True)
    src.add_argument("--input", "-i", type=Path, help="mono 16/24-bit PCM WAV at 44.1 or 48 kHz")
    src.add_argument("--impulse", action="store_true", help="generate a unit-impulse sample")
    src.add_argument("--sweep", action="store_true", help="generate a short log sweep sample")
    src.add_argument(
        "--verify", action="store_true",
        help="run built-in checks (polarity, half-sample delay, preview/file equality)",
    )
    p.add_argument("--out", "-o", type=Path, help="output directory (required except with --verify)")
    p.add_argument("--frequency", "-f", type=float, default=2000.0, help="crossover frequency in Hz")
    p.add_argument("--order", type=int, choices=(12, 24), default=24, help="slope, dB per octave")
    p.add_argument("--low-gain-db", type=_gain_db, default=0.0)
    p.add_argument("--high-gain-db", type=_gain_db, default=0.0)
    p.add_argument("--low-polarity", type=_polarity, default=1)
    p.add_argument(
        "--high-polarity", type=_polarity, default=None,
        help="default matches the selected order so the crossover sum is phase-correct",
    )
    p.add_argument("--low-delay-ms", type=_non_negative, default=0.0)
    p.add_argument("--high-delay-ms", type=_non_negative, default=0.0)
    p.add_argument("--tail-ms", type=_non_negative, default=50.0, help="filter tail after the source")
    p.add_argument("--bits", type=int, choices=(16, 24), default=16, help="output bit depth")
    p.add_argument("--start-s", type=_non_negative, default=None, help="preview start in seconds")
    p.add_argument("--duration-s", type=_positive, default=None, help="preview duration in seconds")
    p.add_argument(
        "--attenuate-db", type=_number, default=None,
        help="explicit group attenuation applied equally to both branches (<= 0 dB)",
    )
    p.add_argument(
        "--allow-clipping", action="store_true",
        help="write the files even if integer output would clip (values are then clamped)",
    )
    p.add_argument(
        "--save-input", action="store_true",
        help="also write the generated or resampled source as input.wav (generated sources only)",
    )
    p.add_argument("--quiet", action="store_true")
    return p


def _load_input(args) -> tuple[list[float], int, str]:
    if args.impulse:
        samples, index = make_impulse(48000, duration_ms=300.0)
        return samples, 48000, f"generated impulse at frame {index}"
    if args.sweep:
        return make_sweep(48000), 48000, "generated 0.5 s log sweep 150-10000 Hz"
    data = read_wav(args.input)
    return data.samples, data.sample_rate, f"WAV {args.input} ({data.bits_per_sample} bit, {data.frame_count} frames)"


def _clipping_notes(frames: dict[str, list[float]], bits: int) -> tuple[str, float] | None:
    """Return (message, suggested linear attenuation) if integer output would clip."""
    limit = 1.0 - 1.0 / (2 ** (bits - 1))
    over = []
    for name, samples in frames.items():
        p, idx = peak(samples)
        if p > limit:
            over.append((name, p, idx))
    if not over:
        return None
    worst = max(over, key=lambda item: item[1])
    others = [item for item in over if item is not worst]
    detail = ""
    if others:
        detail = "; also over the limit: " + ", ".join(
            f"{name} {20 * math.log10(p):+.2f} dBFS at frame {idx}"
            for name, p, idx in others
        )
    suggested_db = math.floor(20 * math.log10(limit / worst[1]) * 100.0) / 100.0
    message = (
        f"{bits}-bit integer output would clip in this export; the {worst[0]} branch is "
        f"loudest at {20 * math.log10(worst[1]):+.2f} dBFS / {worst[1]:.4f} full-scale "
        f"(frame {worst[2]}){detail}. Re-run with --attenuate-db {suggested_db} or lower "
        "(the same attenuation is applied to both branches, preserving their relative level)."
    )
    return message, 10 ** (suggested_db / 20.0)


def _write_wav_quantized(path: Path, samples: list[float], sample_rate: int, bits: int) -> tuple[str, float]:
    ints = quantize(samples, bits)
    write_wav(path, ints, sample_rate, bits)
    scale = 1.0 / (2 ** (bits - 1))
    p, _ = peak(ints)
    return str(path), 20 * math.log10(p * scale) if p > 0 else float("-inf")


def _select_frames(args, result):
    if args.start_s is None and args.duration_s is None:
        return {
            "low": result.low.samples,
            "high": result.high.samples,
            "sum": result.summed,
        }, None
    if args.start_s is None or args.duration_s is None:
        raise ValueError("preview needs both --start-s and --duration-s")
    preview = render_preview(result, args.start_s, args.duration_s)
    return (
        {"low": preview.low, "high": preview.high, "sum": preview.summed},
        {
            "start_s": preview.start_frame / result.sample_rate,
            "end_s": preview.end_frame / result.sample_rate,
            "frames": preview.frame_count,
        },
    )


def _run(args) -> int:
    try:
        samples, fs, source_desc = _load_input(args)
    except (WavError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    try:
        settings = RenderSettings(
            sample_rate=fs,
            frequency=args.frequency,
            order_db_per_oct=args.order,
            tail_ms=args.tail_ms,
            low_gain=10 ** (args.low_gain_db / 20.0),
            high_gain=10 ** (args.high_gain_db / 20.0),
            low_polarity=args.low_polarity,
            high_polarity=args.high_polarity,
            low_delay_ms=args.low_delay_ms,
            high_delay_ms=args.high_delay_ms,
        )
        result = render(samples, settings)
        frames, preview_meta = _select_frames(args, result)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    extra: dict = {"source": source_desc, "sample_rate": fs}
    if preview_meta is not None:
        extra["preview"] = preview_meta
        stem = "preview"
    else:
        stem = "full"

    if args.attenuate_db is not None:
        if args.attenuate_db > 0.0:
            print("error: --attenuate-db must be 0 dB or lower", file=sys.stderr)
            return 2
        group_linear = 10 ** (args.attenuate_db / 20.0)
        frames = {name: [v * group_linear for v in values] for name, values in frames.items()}
        result = scaled_branches(result, group_linear)
        extra["group_attenuation_db"] = args.attenuate_db

    # Report clipping from the same data that will be quantised, after any
    # explicit attenuation, so the named branch matches what the WAV holds.
    clip = _clipping_notes(frames, args.bits)
    if clip is not None:
        message, suggested = clip
        extra["clipping"] = message
        print(f"warning: {message}", file=sys.stderr)
        if not args.allow_clipping:
            print(
                "not writing files; pass the suggested attenuation, or add --allow-clipping "
                "to write clamped output without a group trim.",
                file=sys.stderr,
            )
            return 3

    out: Path = args.out
    out.mkdir(parents=True, exist_ok=True)
    written = {}
    for name, branch_samples in frames.items():
        written[name] = _write_wav_quantized(out / f"{stem}_{name}.wav", branch_samples, fs, args.bits)

    table = report.response_points(result)
    report.write_response_csv(out / "response.csv", table)
    report.write_summary(out / "summary.txt", table, result, extra)
    report.write_json(out / "report.json", table, result, extra)

    if args.save_input and (args.impulse or args.sweep):
        write_wav(out / "input.wav", quantize(samples, args.bits), fs, args.bits)

    if not args.quiet:
        for line in report.summary_lines(table, result):
            print(line)
        print("")
        for key, value in extra.items():
            if isinstance(value, (str, int, float)):
                print(f"{key}: {value}")
        for name in ("low", "high", "sum"):
            path, level = written[name]
            print(f"wrote {Path(path).name}: peak {level:+.2f} dBFS")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.start_s is not None and args.duration_s is None:
        parser.error("--start-s needs --duration-s")
    if args.duration_s is not None and args.start_s is None:
        parser.error("--duration-s needs --start-s")
    if args.verify:
        from .verify import run_verify

        passed, lines = run_verify(args.out)
        for line in lines:
            print(line)
        return 0 if passed else 1
    if args.out is None:
        parser.error("--out is required unless --verify is used")
    return _run(args)
