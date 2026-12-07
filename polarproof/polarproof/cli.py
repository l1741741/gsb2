"""Command-line interface for the offline polarization proofing tool."""

from __future__ import annotations

import argparse
import array
import json
import math
import os
import sys

from .alignment import align_images, parse_shifts
from .arrays import (
    FloatPlane,
    Mask,
    mask_to_image,
    normalize_plane,
    plane_to_display_image,
)
from .fit import fit_stack, suppress_reflection
from .pngio import GrayImage, read_png, write_png
from .samples import write_sample_set
from .stats import build_summary, write_sample_table, write_summary_csv


def _parse_points(spec):
    """Parse ``name:x:y,name:x:y`` sample points (common-region coordinates)."""
    points = []
    if not spec:
        return points
    for part in spec.split(","):
        pieces = part.split(":")
        if len(pieces) != 3:
            raise ValueError(
                f"point {part!r} must look like name:x:y"
            )
        name, x, y = pieces
        points.append((name, int(x), int(y)))
    return points


def _parse_mask_spec(spec):
    if not spec:
        return None
    paths = spec.split(",")
    if len(paths) != 4:
        raise ValueError("--masks needs four comma-separated PNG paths")
    return [p.strip() for p in paths]


def build_parser():
    parser = argparse.ArgumentParser(
        prog="polarproof",
        description=(
            "Offline polarization proofing: estimate angle-dependent "
            "reflection from four aligned linear grayscale PNGs and render "
            "a reflection-suppressed reference image."
        ),
    )
    sub = parser.add_subparsers(dest="command", required=True)

    proc = sub.add_parser(
        "process",
        help="fit four angle frames and write proofing outputs",
    )
    proc.add_argument(
        "inputs",
        nargs=4,
        help="grayscale PNGs at polarizer angles 0, 45, 90, 135 degrees",
    )
    proc.add_argument(
        "-o", "--out-dir", required=True,
        help="directory for output PNGs, CSV tables, and the JSON report",
    )
    proc.add_argument(
        "--shifts", default="",
        help=(
            "integer pixel shift per input as dx:dy,dx:dy,dx:dy,dx:dy "
            "(output pixel samples each input at x-dx, y-dy)"
        ),
    )
    proc.add_argument(
        "--masks", default="",
        help=(
            "optional four comma-separated validity-mask PNGs "
            "(nonzero = valid), in each input's own coordinates"
        ),
    )
    proc.add_argument(
        "--reduction", type=float, default=1.0,
        help=(
            "fraction of angle-dependent variation removed, 0..1 "
            "(default 1.0 = use the estimated minimum brightness)"
        ),
    )
    proc.add_argument(
        "--angle-threshold", type=float, default=0.05,
        help=(
            "modulation/mean below this marks a reliable pixel "
            "angle-uncertain (default 0.05)"
        ),
    )
    proc.add_argument(
        "--uniform-threshold", type=float, default=0.05,
        help=(
            "bright angle-uncertain pixels above this fraction of full "
            "scale are treated as uniform white markers (default 0.05)"
        ),
    )
    proc.add_argument(
        "--no-preserve-uniform", action="store_true",
        help="also suppress uniform bright markers instead of preserving them",
    )
    proc.add_argument(
        "--points", default="",
        help=(
            "sample points for the local table as name:x:y,... using "
            "common-region coordinates"
        ),
    )
    proc.set_defaults(func=cmd_process)

    gen = sub.add_parser(
        "make-samples",
        help="write the rebuildable four-frame synthetic sample set",
    )
    gen.add_argument("-o", "--out-dir", required=True)
    gen.set_defaults(func=cmd_make_samples)
    return parser


def _load_masks(paths):
    masks = []
    for path in paths:
        image = read_png(path)
        threshold = image.max_value // 2
        bits = bytearray(
            1 if s > threshold else 0 for s in image.samples
        )
        masks.append(Mask(image.width, image.height, bits))
    return masks


def cmd_make_samples(args):
    paths, sample = write_sample_set(args.out_dir)
    payload = {
        "out_dir": os.path.abspath(args.out_dir),
        "frames": [os.path.abspath(p) for p in paths],
        "width": sample.parameters["width"],
        "height": sample.parameters["height"],
        "bit_depth": sample.parameters["bit_depth"],
        "known_points": [
            {"name": n, "x": x, "y": y} for n, x, y in sample.points
        ],
    }
    print(json.dumps(payload, indent=2, ensure_ascii=False))
    return 0


def cmd_process(args):
    os.makedirs(args.out_dir, exist_ok=True)
    images = [read_png(path) for path in args.inputs]
    shifts = parse_shifts(args.shifts, 4)

    validity_masks = None
    if args.masks:
        validity_masks = _load_masks(_parse_mask_spec(args.masks))

    stack = align_images(images, shifts, validity_masks)
    fit = fit_stack(stack, angle_threshold=args.angle_threshold)
    suppression = suppress_reflection(
        fit,
        reduction=args.reduction,
        preserve_uniform=not args.no_preserve_uniform,
        uniform_threshold=args.uniform_threshold,
    )

    bit_depth = stack.bit_depth

    # Reflection intensity map: modulation amplitude normalized to full scale.
    amplitude_norm = normalize_plane(fit.amplitude, stack.max_value)
    reflection_png = plane_to_display_image(
        amplitude_norm, bit_depth, lo=0.0, hi=1.0
    )
    reflection_path = os.path.join(args.out_dir, "reflection_intensity.png")
    write_png(reflection_path, reflection_png)

    # Reflection-suppressed reference (clipped to the codec range).
    reference_path = os.path.join(args.out_dir, "reference_suppressed.png")
    write_png(reference_path, plane_to_display_image(
        normalize_plane(suppression.reference_clipped, stack.max_value),
        bit_depth, lo=0.0, hi=1.0,
    ))

    # Mean brightness and peak-angle maps for the proofing record.
    mean_path = os.path.join(args.out_dir, "mean_brightness.png")
    write_png(mean_path, plane_to_display_image(
        normalize_plane(fit.mean, stack.max_value), bit_depth
    ))
    angle_path = os.path.join(args.out_dir, "peak_angle.png")
    # NaN (unresolved) renders as black; 0..180 maps to 0..full scale.
    angle_plane = FloatPlane(fit.peak_angle.width, fit.peak_angle.height)
    for i, value in enumerate(fit.peak_angle.values):
        angle_plane.values[i] = 0.0 if math.isnan(value) else value
    angle_display = plane_to_display_image(
        angle_plane, bit_depth, lo=0.0, hi=180.0
    )
    write_png(angle_path, angle_display)

    # Classification mask: 0 estimated / 128 uncertain / 255 not estimable.
    class_path = os.path.join(args.out_dir, "classification.png")
    class_samples = array.array(
        "B", (0 if code == 0 else (128 if code == 1 else 255)
              for code in fit.classification)
    )
    write_png(class_path, GrayImage(
        fit.mean.width, fit.mean.height, 8, class_samples
    ))

    over_path = os.path.join(args.out_dir, "mask_overexposed.png")
    write_png(over_path, mask_to_image(fit.overexposed))
    invalid_path = os.path.join(args.out_dir, "mask_outside_valid.png")
    write_png(invalid_path, mask_to_image(fit.outside_valid))
    reliable_path = os.path.join(args.out_dir, "mask_reliable.png")
    write_png(reliable_path, mask_to_image(fit.reliable))
    preserved_path = os.path.join(args.out_dir, "mask_preserved_uniform.png")
    write_png(preserved_path, mask_to_image(suppression.preserved_uniform))

    summary = build_summary(fit, suppression, stack.region)
    summary_path = os.path.join(args.out_dir, "summary.csv")
    write_summary_csv(summary_path, summary)

    points = _parse_points(args.points)
    sample_path = os.path.join(args.out_dir, "sample_table.csv")
    write_sample_table(
        sample_path, points, stack, fit, suppression, stack.region
    )

    report = {
        "inputs": [os.path.abspath(p) for p in args.inputs],
        "angles_deg": [0, 45, 90, 135],
        "shifts": shifts,
        "common_region_in_image0": {
            "x0": stack.region.x0,
            "y0": stack.region.y0,
            "x1": stack.region.x1,
            "y1": stack.region.y1,
            "width": stack.region.width,
            "height": stack.region.height,
        },
        "bit_depth": bit_depth,
        "max_value": stack.max_value,
        "parameters": {
            "reduction": args.reduction,
            "angle_threshold": args.angle_threshold,
            "uniform_threshold": args.uniform_threshold,
            "preserve_uniform": not args.no_preserve_uniform,
        },
        "outputs": {
            "reflection_intensity": os.path.abspath(reflection_path),
            "reference_suppressed": os.path.abspath(reference_path),
            "mean_brightness": os.path.abspath(mean_path),
            "peak_angle": os.path.abspath(angle_path),
            "classification": os.path.abspath(class_path),
            "mask_overexposed": os.path.abspath(over_path),
            "mask_outside_valid": os.path.abspath(invalid_path),
            "mask_reliable": os.path.abspath(reliable_path),
            "mask_preserved_uniform": os.path.abspath(preserved_path),
            "summary_csv": os.path.abspath(summary_path),
            "sample_table_csv": os.path.abspath(sample_path),
        },
        "counts": {
            "total_pixels": summary.total_pixels,
            "bright_spot": summary.classes["bright_spot"].count,
            "angle_uncertain": summary.classes["angle_uncertain"].count,
            "not_estimable": summary.classes["not_estimable"].count,
            "negative_clip": suppression.negative_clip_count,
            "high_clip": suppression.high_clip_count,
            "preserved_uniform": suppression.preserved_uniform.count(),
        },
    }
    report_path = os.path.join(args.out_dir, "report.json")
    with open(report_path, "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=2, ensure_ascii=False)
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except (ValueError, OSError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    sys.exit(main())
