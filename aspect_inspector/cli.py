"""Command-line entry point: ``python -m aspect_inspector ...``"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import asdict
from pathlib import Path

from .analyze import AnalysisConfig
from .inspector import Inspector, WindowSpec
from .report import render_text
from .selftest import run_selftest


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="aspect_inspector",
        description="Offline framing/aspect-ratio inspection: compare a "
                    "transcoded delivery file against its master using only "
                    "local ffmpeg and the Python standard library.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    insp = sub.add_parser("inspect", help="inspect master vs delivery in time windows")
    insp.add_argument("master", type=Path, help="master video file")
    insp.add_argument("delivery", type=Path, help="delivery/transcoded video file")
    insp.add_argument(
        "-w", "--window", action="append", default=[], metavar="NAME:START-END",
        help="inspection window in seconds, e.g. leader:0-2 or 5.0-9.5; repeatable",
    )
    insp.add_argument("--windows-file", type=Path,
                      help="JSON file: [[name, start, end], ...] or [{name,start,end}, ...]")
    insp.add_argument("--fps", type=float, default=4.0, help="sampling fps (default 4)")
    insp.add_argument("--analysis-width", type=int, default=480,
                      help="frame width used by the pixel analysis (default 480)")
    insp.add_argument("--box-tolerance", type=float, default=0.03,
                      help="max normalized box edge difference (default 0.03)")
    insp.add_argument("--evidence-dir", type=Path, default=None,
                      help="directory for side-by-side evidence PNGs (default: off)")
    insp.add_argument("--json", type=Path, default=None, help="write full JSON report here")
    insp.add_argument("--quiet", action="store_true", help="only print the JSON path/summary")

    test = sub.add_parser("selftest", help="generate synthetic clips and validate the tool")
    test.add_argument("--workdir", type=Path, default=None,
                      help="where to generate clips/reports (default: a temp directory)")
    test.add_argument("--keep", action="store_true", help="keep generated files")
    return parser


def parse_windows(args) -> list[WindowSpec]:
    specs: list[WindowSpec] = []
    for raw in args.window:
        specs.append(WindowSpec.parse(raw))
    if args.windows_file:
        data = json.loads(args.windows_file.read_text())
        for item in data:
            if isinstance(item, dict):
                specs.append(WindowSpec(str(item["name"]), float(item["start"]),
                                        float(item["end"])))
            else:
                name, start, end = item
                specs.append(WindowSpec(str(name), float(start), float(end)))
    if not specs:
        raise SystemExit("at least one --window (or --windows-file) is required")
    return specs


def cmd_inspect(args) -> int:
    windows = parse_windows(args)
    if args.evidence_dir:
        args.evidence_dir.mkdir(parents=True, exist_ok=True)
    inspector = Inspector(
        config=AnalysisConfig(),
        fps=args.fps,
        analysis_width=args.analysis_width,
        box_tol=args.box_tolerance,
        evidence_dir=args.evidence_dir,
    )
    result = inspector.compare(args.master, args.delivery, windows)
    payload = asdict(result)
    if args.json:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        args.json.write_text(json.dumps(payload, indent=2, ensure_ascii=False))
    if not args.quiet:
        print(render_text(payload))
    confirmed = sum(1 for d in payload["differences"] if d["severity"] == "confirmed")
    unconfirmed = sum(1 for d in payload["differences"]
                      if d["severity"] == "unconfirmed")
    info = len(payload["differences"]) - confirmed - unconfirmed
    print(f"\nsummary: {confirmed} confirmed difference(s), "
          f"{unconfirmed} unconfirmed item(s), {info} informational item(s), "
          f"{len(payload['windows'])} window(s)")
    if args.json:
        print(f"json report: {args.json}")
    # Exit non-zero only on confirmed framing differences.
    return 1 if confirmed else 0


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "inspect":
            return cmd_inspect(args)
        if args.command == "selftest":
            return run_selftest(args.workdir, keep=args.keep)
    except (OSError, RuntimeError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    parser.error(f"unknown command {args.command}")
    return 2


if __name__ == "__main__":
    sys.exit(main())
