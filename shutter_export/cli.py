"""Command line interface for the offline shutter exporter.

Example
-------
``python -m shutter_export export -i frames_in -o out --fps-in 12 \
    --fps-out 6 --shutter 1/12 --cuts 1/3 --background checker:16``
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import Sequence

from . import __version__
from .compose import composite_over_background, parse_background, render_plan
from .report import write_frames_csv, write_report_json, write_weights_csv
from .sequences import (
    discover_pngs,
    load_rgba_sequence,
    save_rgb_png,
    save_rgba_png,
)
from .timebase import (
    ShotTable,
    Timeline,
    output_sample_times,
    parse_seconds,
    plan_sample,
)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="shutter_export",
        description=(
            "Offline shutter preview / frame exporter for same-size numbered "
            "RGBA PNG sequences. Rational frame rates and shutter lengths are "
            "supported; hard cuts clip exposure windows per shot."
        ),
    )
    parser.add_argument("--version", action="version", version=f"shutter_export {__version__}")
    subparsers = parser.add_subparsers(dest="command", required=True)

    export = subparsers.add_parser("export", help="render an output frame sequence")
    export.add_argument(
        "--input", "-i", required=True, help="directory of numbered RGBA PNGs"
    )
    export.add_argument(
        "--output", "-o", required=True, help="output directory (frames/ preview/ tables)"
    )
    export.add_argument(
        "--fps-in", required=True, help="input frame rate, e.g. 12 or 24000/1001"
    )
    export.add_argument(
        "--fps-out", required=True, help="output frame rate, e.g. 6 or 30000/1001"
    )
    export.add_argument(
        "--shutter",
        default="0",
        help=(
            "shutter exposure length in seconds as an exact fraction/decimal "
            "(e.g. 1/12, 0.0833333333). 0 (default) = the original frame owning "
            "each sample instant."
        ),
    )
    export.add_argument(
        "--anchor",
        choices=("center", "start"),
        default="center",
        help=(
            "window placement around the sample instant: center = "
            "[t-shutter/2, t+shutter/2) (default); start = [t, t+shutter)."
        ),
    )
    export.add_argument(
        "--cuts",
        default="",
        help="comma-separated hard cut times in seconds, e.g. '1/3,2/3'",
    )
    export.add_argument(
        "--cuts-file",
        default=None,
        help="text file with one cut time per line (blank/# lines ignored)",
    )
    export.add_argument(
        "--glob",
        default="*.png",
        help="glob for input files inside --input (default: *.png)",
    )
    export.add_argument(
        "--frames",
        type=int,
        default=None,
        help="number of output frames (default: cover the input duration at fps-out)",
    )
    export.add_argument(
        "--prefix",
        default="frame_",
        help="output filename prefix (default: frame_ -> frame_0001.png)",
    )
    export.add_argument(
        "--background",
        default="checker",
        help=(
            "preview backdrop: 'checker' or 'checker:<cell>' (default), "
            "'#rrggbb', 'r,g,b', or 'none' to skip previews"
        ),
    )
    export.add_argument(
        "--no-preview",
        action="store_true",
        help="do not write composited preview PNGs",
    )
    return parser


def _load_cuts(args: argparse.Namespace) -> list[str]:
    cuts: list[str] = []
    if args.cuts.strip():
        cuts.extend(part.strip() for part in args.cuts.split(",") if part.strip())
    if args.cuts_file:
        for line in Path(args.cuts_file).read_text(encoding="utf-8").splitlines():
            line = line.split("#", 1)[0].strip()
            if line:
                cuts.extend(part.strip() for part in line.split(",") if part.strip())
    return cuts


def run_export(args: argparse.Namespace) -> int:
    input_dir = Path(args.input)
    output_dir = Path(args.output)
    frames_dir = output_dir / "frames"
    preview_dir = output_dir / "preview"
    frames_dir.mkdir(parents=True, exist_ok=True)

    paths = discover_pngs(input_dir, args.glob)
    source_frames, size = load_rgba_sequence(paths)

    timeline = Timeline(len(source_frames), args.fps_in)
    cut_values = [parse_seconds(cut) for cut in _load_cuts(args)]
    shots = ShotTable(cut_values, timeline.duration)

    sample_times = output_sample_times(
        args.fps_out, frame_count=args.frames, duration=timeline.duration
    )
    shutter = parse_seconds(args.shutter)

    write_previews = not args.no_preview and args.background != "none"
    background = parse_background(args.background, size) if write_previews else None
    if write_previews and background is None:
        write_previews = False

    plans = []
    for out_index, sample_time in enumerate(sample_times):
        plan = plan_sample(
            out_index, sample_time, shutter, args.anchor, timeline, shots
        )
        rgba_u8, rgb_linear, alpha_out = render_plan(source_frames, plan)

        out_name = f"{args.prefix}{out_index + 1:04d}.png"
        save_rgba_png(frames_dir / out_name, rgba_u8)

        if write_previews:
            assert background is not None
            preview_rgb = composite_over_background(
                rgb_linear, alpha_out, background
            )
            save_rgb_png(preview_dir / out_name, preview_rgb)

        plans.append(plan)

    config = {
        "input_dir": str(input_dir.resolve()),
        "input_glob": args.glob,
        "input_files": [p.name for p in paths],
        "frame_size": {"width": size[0], "height": size[1]},
        "fps_in": args.fps_in,
        "fps_out": args.fps_out,
        "shutter_seconds": args.shutter,
        "anchor": args.anchor,
        "cuts_seconds": list(_load_cuts(args)),
        "frames_requested": args.frames,
        "output_prefix": args.prefix,
        "background": args.background if write_previews else "none",
        "preview_written": write_previews,
        "time_convention": (
            "input frame i occupies [i/fps_in, (i+1)/fps_in); output sample "
            "k at k/fps_out; center window [t-shutter/2, t+shutter/2) or "
            "start [t, t+shutter); weights are intersection durations "
            "normalized after clipping to the sample's shot"
        ),
        "compositing": (
            "sRGB->linear, premultiply by alpha, time-weight accumulate, "
            "un-premultiply; zero-shutter output copies the owning frame"
        ),
    }

    write_frames_csv(output_dir / "frames.csv", plans, prefix=args.prefix)
    write_weights_csv(
        output_dir / "weights.csv", plans, source_files=paths, prefix=args.prefix
    )
    write_report_json(output_dir / "report.json", config, plans, prefix=args.prefix)

    print(
        f"shutter_export: {len(source_frames)} input frames "
        f"({size[0]}x{size[1]}, fps_in={args.fps_in}, "
        f"duration={timeline.duration}s) -> {len(plans)} output frames "
        f"(fps_out={args.fps_out}, shutter={args.shutter}s, "
        f"anchor={args.anchor})"
    )
    print(f"  cuts: {[str(c) for c in shots.cuts] or 'none'}; "
          f"shots: {len(shots.shots)}")
    print(f"  transparent sequence: {frames_dir}")
    if write_previews:
        print(f"  overlay previews:    {preview_dir} (background={args.background})")
    print(f"  weight table:        {output_dir / 'weights.csv'}")
    print(f"  per-frame summary:   {output_dir / 'frames.csv'}")
    print(f"  exact report:        {output_dir / 'report.json'}")
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command == "export":
        try:
            return run_export(args)
        except (FileNotFoundError, ValueError, IndexError, RuntimeError) as exc:
            print(f"shutter_export: error: {exc}", file=sys.stderr)
            return 1
    parser.error(f"unknown command {args.command!r}")
    return 2  # pragma: no cover
