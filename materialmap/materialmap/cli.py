"""Command line interface for the material-marker repair tool.

Subcommands:

* ``repair``      — analyze a marker PNG and write id map, proof, mask, report
* ``apply``       — re-run repair, apply artist assignments to pending points,
                    re-export everything with updated counts
* ``stats``       — print per-material pixel counts and status totals
* ``probe``       — print id/status/reason at chosen coordinates
* ``make-sample`` — generate the bundled sample fixture into a directory
"""

from __future__ import annotations

import argparse
import json
import os
import sys

from .outputs import (
    DEFAULT_PENDING_COLOR,
    load_assignments,
    write_outputs,
    write_report,
)
from .palette import PaletteError, load_palette
from .pipeline import (
    AUTO_DISTANCE,
    AUTO_NEIGHBOR,
    EXACT,
    MANUAL,
    PENDING,
    TRANSPARENT,
    PipelineError,
    RepairConfig,
    RepairResult,
    apply_manual_assignments,
    repair,
)
from .png import PngError, read_png
from .sample import generate as generate_sample

STATUS_LABELS = {
    EXACT: "exact (palette color kept)",
    TRANSPARENT: "transparent -> background",
    AUTO_DISTANCE: "auto: clear color proximity",
    AUTO_NEIGHBOR: "auto: neighborhood + edge evidence",
    PENDING: "PENDING: needs artist decision",
    MANUAL: "manual: artist assigned",
}


def _build_config(ns: argparse.Namespace) -> RepairConfig:
    # Threshold flags default to argparse.SUPPRESS when omitted, so the
    # dataclass defaults stay the single source of truth.
    return RepairConfig(
        distance_threshold=getattr(ns, "distance_threshold", RepairConfig.distance_threshold),
        margin_threshold=getattr(ns, "margin_threshold", RepairConfig.margin_threshold),
        neighborhood_radius=getattr(ns, "neighborhood_radius", RepairConfig.neighborhood_radius),
        support_threshold=getattr(ns, "support_threshold", RepairConfig.support_threshold),
        dominance_ratio=getattr(ns, "dominance_ratio", RepairConfig.dominance_ratio),
        foreign_fraction=getattr(ns, "foreign_fraction", RepairConfig.foreign_fraction),
        max_rounds=getattr(ns, "max_rounds", RepairConfig.max_rounds),
        metric=getattr(ns, "metric", RepairConfig.metric),
        tie_break=getattr(ns, "tie_break", RepairConfig.tie_break),
        tie_margin=getattr(ns, "tie_margin", RepairConfig.tie_margin),
    )


def _parse_color(text: str) -> tuple[int, int, int]:
    text = text.strip().lstrip("#")
    if len(text) != 6:
        raise argparse.ArgumentTypeError("color must be #rrggbb")
    try:
        value = int(text, 16)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("color must be #rrggbb") from exc
    return (value >> 16 & 0xFF, value >> 8 & 0xFF, value & 0xFF)


def _add_threshold_args(parser: argparse.ArgumentParser) -> None:
    # SUPPRESS: omitted flags leave the attribute unset, so RepairConfig's
    # dataclass defaults remain authoritative and ``apply`` can fill omitted
    # values from a previous report.
    parser.add_argument(
        "--distance-threshold",
        type=float,
        default=argparse.SUPPRESS,
        help="max RGB distance to the nearest material that is still reclaimable",
    )
    parser.add_argument(
        "--margin-threshold",
        type=float,
        default=argparse.SUPPRESS,
        help="nearest material must beat the second nearest by at least this",
    )
    parser.add_argument(
        "--neighborhood-radius",
        type=int,
        default=argparse.SUPPRESS,
        help="Chebyshev radius of the arbitration window (1 = 3x3)",
    )
    parser.add_argument(
        "--support-threshold",
        type=float,
        default=argparse.SUPPRESS,
        help="minimum weighted neighbor support for an automatic decision",
    )
    parser.add_argument(
        "--dominance-ratio",
        type=float,
        default=argparse.SUPPRESS,
        help="winning support must be this multiple of the runner-up support",
    )
    parser.add_argument(
        "--foreign-fraction",
        type=float,
        default=argparse.SUPPRESS,
        help="fraction of foreign-material neighbors tolerated around a winner",
    )
    parser.add_argument(
        "--max-rounds",
        type=int,
        default=argparse.SUPPRESS,
        help="neighborhood arbitration rounds",
    )
    parser.add_argument(
        "--metric",
        choices=("euclidean", "manhattan"),
        default=argparse.SUPPRESS,
        help="RGB distance metric",
    )
    parser.add_argument(
        "--tie-break",
        choices=("lower-id", "higher-id", "pending"),
        default=argparse.SUPPRESS,
        help="convention for an exact 50/50 vote tie on a clean edge",
    )
    parser.add_argument(
        "--tie-margin",
        type=float,
        default=argparse.SUPPRESS,
        help="minimum neighbor-support gap that separates a 50/50 edge point",
    )


def _run_repair(image: str, palette_path: str, ns: argparse.Namespace) -> RepairResult:
    rgba, width, height, info = read_png(image)
    palette = load_palette(palette_path, getattr(ns, "background_id", None))
    config = _build_config(ns)
    result = repair(rgba, width, height, palette, config)
    result.png_info = info  # type: ignore[attr-defined]
    return result


def _print_summary(result: RepairResult, image: str) -> None:
    print(f"image: {image} ({result.width}x{result.height})")
    print("material counts:")
    for material in result.palette.materials:
        print(
            f"  id {material.id:>3} {material.name:<12} "
            f"rgb{material.rgb}  {result.counts_by_id.get(material.id, 0):>7} px"
        )
    print("status totals:")
    for status in (EXACT, TRANSPARENT, AUTO_DISTANCE, AUTO_NEIGHBOR, MANUAL, PENDING):
        count = result.counts_by_status.get(status, 0)
        print(f"  {count:>7}  {STATUS_LABELS[status]}")
    totals = {
        "automatic": sum(result.counts_by_status.get(s, 0) for s in (AUTO_DISTANCE, AUTO_NEIGHBOR)),
        "manual": result.counts_by_status.get(MANUAL, 0),
        "pending": result.counts_by_status.get(PENDING, 0),
    }
    print(
        f"summary: automatic={totals['automatic']} "
        f"manual={totals['manual']} pending={totals['pending']}"
    )


def cmd_repair(ns: argparse.Namespace) -> int:
    result = _run_repair(ns.image, ns.palette, ns)
    os.makedirs(ns.out_dir, exist_ok=True)
    paths = write_outputs(result, ns.out_dir, ns.prefix, ns.pending_color)
    write_report(result, paths)
    _print_summary(result, ns.image)
    print("outputs:")
    for label, path in sorted(paths.items()):
        print(f"  {label}: {path}")
    return 0


def cmd_apply(ns: argparse.Namespace) -> int:
    # Re-run the same deterministic analysis so assignments are applied to a
    # fresh state rather than a mutated export. Thresholds may come from the
    # previous report or from the command line.
    if ns.from_report and os.path.exists(ns.from_report):
        with open(ns.from_report, "r", encoding="utf-8") as handle:
            saved = json.load(handle)
        for key, value in saved.get("config", {}).items():
            # Explicit command-line flags always win over the saved report.
            if not hasattr(ns, key):
                setattr(ns, key, value)
    result = _run_repair(ns.image, ns.palette, ns)
    assignments = load_assignments(ns.assignments)
    report_extra = apply_manual_assignments(result, assignments)
    os.makedirs(ns.out_dir, exist_ok=True)
    paths = write_outputs(result, ns.out_dir, ns.prefix, ns.pending_color)
    write_report(result, paths, extra=report_extra)
    _print_summary(result, ns.image)
    print(
        "applied: "
        f"manual={report_extra['manual']} "
        f"skipped_already_decided={report_extra['already_decided']} "
        f"still_pending={report_extra['still_pending']}"
    )
    for label, path in sorted(paths.items()):
        print(f"  {label}: {path}")
    return 0 if report_extra["still_pending"] == 0 or ns.allow_pending else 2


def cmd_stats(ns: argparse.Namespace) -> int:
    result = _run_repair(ns.image, ns.palette, ns)
    _print_summary(result, ns.image)
    return 0


def cmd_probe(ns: argparse.Namespace) -> int:
    result = _run_repair(ns.image, ns.palette, ns)
    exit_code = 0
    for x, y in ns.points:
        info = result.pixel_status(x, y)
        if info["status"] == PENDING:
            exit_code = 2
        id_text = "PENDING" if info["id"] is None else f"id={info['id']}"
        name_text = info["material_name"] or "-"
        reason = f" reason={info['reason']}" if info["reason"] else ""
        print(f"({x},{y}): {id_text} name={name_text} status={info['status']}{reason}")
    return exit_code


def cmd_make_sample(ns: argparse.Namespace) -> int:
    paths = generate_sample(ns.out_dir)
    print("sample assets written:")
    for label, path in sorted(paths.items()):
        print(f"  {label}: {path}")
    return 0


def _coerce_point(text: str) -> tuple[int, int]:
    try:
        x_text, y_text = text.split(",", 1)
        return int(x_text), int(y_text)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("points must look like 'x,y'") from exc


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="materialmap",
        description="Repair scaled material marker maps against a project color table.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("image", help="input RGB/RGBA PNG marker map")
    common.add_argument("palette", help="JSON color table (one id per material color)")
    common.add_argument(
        "--background-id",
        type=int,
        default=None,
        help="id recorded for fully transparent pixels (default: palette background_id)",
    )
    _add_threshold_args(common)

    p_repair = sub.add_parser("repair", parents=[common], help="analyze and export repair results")
    p_repair.add_argument("--out-dir", default="materialmap_out")
    p_repair.add_argument("--prefix", default="marker")
    p_repair.add_argument(
        "--pending-color",
        type=_parse_color,
        default=DEFAULT_PENDING_COLOR,
        help="marker color for pending pixels in the proof (#rrggbb)",
    )
    p_repair.set_defaults(func=cmd_repair)

    p_apply = sub.add_parser(
        "apply", parents=[common], help="apply artist assignments and re-export"
    )
    p_apply.add_argument("assignments", help="JSON assignment file or filled-in pending.csv")
    p_apply.add_argument("--out-dir", default="materialmap_out")
    p_apply.add_argument("--prefix", default="marker")
    p_apply.add_argument("--pending-color", type=_parse_color, default=DEFAULT_PENDING_COLOR)
    p_apply.add_argument(
        "--from-report",
        default=None,
        help="previous report.json to reuse threshold defaults from",
    )
    p_apply.add_argument(
        "--allow-pending",
        action="store_true",
        help="exit 0 even if some pixels remain pending",
    )
    p_apply.set_defaults(func=cmd_apply)

    p_stats = sub.add_parser("stats", parents=[common], help="print counts without exporting")
    p_stats.set_defaults(func=cmd_stats)

    p_probe = sub.add_parser("probe", parents=[common], help="inspect chosen coordinates")
    p_probe.add_argument("points", nargs="+", type=_coerce_point, help="coordinates as x,y")
    p_probe.set_defaults(func=cmd_probe)

    p_sample = sub.add_parser("make-sample", help="generate the bundled sample fixture")
    p_sample.add_argument("--out-dir", default="sample_assets")
    p_sample.set_defaults(func=cmd_make_sample)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    ns = parser.parse_args(argv)
    try:
        return ns.func(ns)
    except (PngError, PaletteError, PipelineError, FileNotFoundError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
