"""Offline sample-based keyboard renderer.

Pure-stdlib Python. See README.md for the file formats and the full rule
catalog. Typical use::

    python -m sampler make-samples build/
    python -m sampler render build/manifest.json build/events.csv build/out.wav
    python -m sampler explain build/manifest.json press 60 64
"""

from __future__ import annotations

import argparse
import json
import os
import sys

from .engine import RenderEngine
from .makedemo import write_fixture
from .manifest import ConfigError, load_events, load_manifest
from .resolution import resolve
from .wavio import write_wav


def _cmd_render(args: argparse.Namespace) -> int:
    manifest = load_manifest(args.manifest)
    events = load_events(args.events)

    engine = RenderEngine(manifest, events, block_size=args.block_size)
    result = engine.render()

    report_path = args.report or f"{args.output}.report.json"
    result["report"]["output_wav"] = os.path.abspath(args.output)
    result["report"]["report_path"] = os.path.abspath(report_path)
    with open(report_path, "w", encoding="utf-8") as fh:
        json.dump(result["report"], fh, indent=2, ensure_ascii=False)
        fh.write("\n")

    peak = result["peak"]
    if peak["mode"] == "error" and peak["overflow_frames"]:
        print(
            f"error: {peak['overflow_frames']} frame(s) exceeded peak limit "
            f"{peak['peak_limit']} (peak {peak['peak_amplitude']:.4f}); "
            "no WAV written. Report: "
            f"{os.path.abspath(report_path)}",
            file=sys.stderr,
        )
        return 2

    os.makedirs(os.path.dirname(os.path.abspath(args.output)) or ".", exist_ok=True)
    write_wav(args.output, result["sample_rate"], result["mix"])

    rejected = sum(1 for item in result["report"]["events"] if item["status"] == "rejected")
    ignored = sum(1 for item in result["report"]["events"] if item["status"] == "ignored")
    print(
        f"wrote {os.path.abspath(args.output)} "
        f"({result['channels']} ch, {result['frames']} frames, "
        f"{result['report']['duration_seconds']:.3f}s)"
    )
    print(
        f"peak={peak['peak_amplitude']:.4f} limit={peak['peak_limit']} "
        f"overflow_frames={peak['overflow_frames']} mode={peak['mode']}"
    )
    print(f"events: {len(events)} | rejected={rejected} ignored={ignored}")
    for warning in result["report"]["global_warnings"]:
        print(f"WARNING: {warning}")
    print(f"report: {os.path.abspath(report_path)}")
    return 0


def _cmd_explain(args: argparse.Namespace) -> int:
    manifest = load_manifest(args.manifest)
    result = resolve(manifest, args.purpose, args.pitch, args.velocity)
    payload = result.as_report()
    print(json.dumps(payload, indent=2, ensure_ascii=False))
    print(f"\nrule trail: {result.note}")
    return 0 if result.pitch_status == "ok" and result.layer is not None else 1


def _cmd_make_samples(args: argparse.Namespace) -> int:
    paths = write_fixture(args.out_dir)
    print(f"fixture root: {os.path.abspath(paths['root'])}")
    print(f"manifest:    {os.path.abspath(paths['manifest'])}")
    print(f"events:      {os.path.abspath(paths['events'])}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="sampler", description="Offline keyboard-sample renderer (stdlib only)"
    )
    sub = parser.add_subparsers(dest="command", required=True)

    render = sub.add_parser("render", help="render an event table to WAV + report")
    render.add_argument("manifest")
    render.add_argument("events")
    render.add_argument("output")
    render.add_argument("--report", help="report path (default: <output>.report.json)")
    render.add_argument("--block-size", type=int, default=512)
    render.set_defaults(func=_cmd_render)

    explain = sub.add_parser(
        "explain", help="print the layer/pitch decision for one trigger"
    )
    explain.add_argument("manifest")
    explain.add_argument("purpose", choices=("press", "release"))
    explain.add_argument("pitch", type=int)
    explain.add_argument("velocity", type=int)
    explain.set_defaults(func=_cmd_explain)

    make = sub.add_parser("make-samples", help="generate the sine/noise fixture bank")
    make.add_argument("out_dir")
    make.set_defaults(func=_cmd_make_samples)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except ConfigError as exc:
        print(f"configuration error: {exc}", file=sys.stderr)
        return 2
    except (OSError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
