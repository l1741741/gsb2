"""The ``mural-composite`` sample command.

Usage:
    python -m mural_composite --base base.png --out-dir out [options]
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from . import __version__
from .fusion import LayerSpec, MODES, composite_patch, resolve_mode
from .pngio import read_gray, read_rgb, write_gray, write_rgb
from .preview import build_overlay_preview


def _parse_offset(text: str) -> tuple[int, int]:
    parts = text.replace(" ", "").split(",")
    if len(parts) != 2:
        raise argparse.ArgumentTypeError(
            f"offset must be 'x,y' integers, got {text!r}")
    try:
        return int(parts[0]), int(parts[1])
    except ValueError as error:
        raise argparse.ArgumentTypeError(
            f"offset must be 'x,y' integers, got {text!r}") from error


def _parse_layer(text: str) -> LayerSpec:
    fields = text.split(":")
    if len(fields) != 4:
        raise argparse.ArgumentTypeError(
            "layer must be 'patch.png:mask.png:x,y:mode'")
    patch_path, mask_path, offset_text, mode = fields
    return LayerSpec(patch_path=patch_path, mask_path=mask_path,
                     offset=_parse_offset(offset_text),
                     mode=resolve_mode(mode))


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="mural-composite",
        description=(
            "Composite one or more RGB patch images onto a base image through "
            "grayscale masks, with transparent, illumination-preserving and "
            "edge-preserving fusion modes."))
    parser.add_argument("--base", required=True,
                        help="base RGB PNG whose pixel size defines the canvas")
    parser.add_argument("--out-dir", required=True,
                        help="directory for the result, preview and report")
    parser.add_argument("--layer", action="append", default=[], type=_parse_layer,
                        metavar="PATCH:MASK:X,Y:MODE",
                        help=(
                            "add a patch layer (repeatable, composited in order); "
                            "MODE is overlay, illumination or edge"))
    parser.add_argument("--patch", help="single-patch RGB PNG")
    parser.add_argument("--mask", help="single-patch grayscale PNG, same size as patch")
    parser.add_argument("--offset", type=_parse_offset, default=None,
                        help="single-patch offset 'x,y'")
    parser.add_argument("--mode", default="illumination",
                        help="single-patch fusion mode (default: illumination)")
    parser.add_argument("--name", default="", help="single-patch label for the report")
    parser.add_argument("--report-name", default="report",
                        help="base name of the JSON report and preview files")
    parser.add_argument("--version", action="version", version=__version__)
    return parser


def _collect_layers(args: argparse.Namespace) -> list[LayerSpec]:
    layers = list(args.layer)
    if args.patch or args.mask or args.offset is not None:
        if not (args.patch and args.mask and args.offset is not None):
            raise ValueError(
                "--patch, --mask and --offset must be supplied together")
        layers.append(LayerSpec(patch_path=args.patch, mask_path=args.mask,
                                offset=args.offset, mode=resolve_mode(args.mode),
                                name=args.name))
    if not layers:
        raise ValueError(
            "at least one layer is required (use --layer or "
            "--patch/--mask/--offset)")
    return layers


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return _run(args)
    except (ValueError, OSError) as error:
        # PNGError subclasses ValueError, so truncated or unsupported PNGs
        # also exit cleanly with status 2 and a readable message.
        print(f"mural-composite: error: {error}", file=sys.stderr)
        return 2


def _run(args: argparse.Namespace) -> int:
    base = read_rgb(args.base)
    if base.width * base.height > 4_000_000:
        raise ValueError(
            f"base image is {base.width}x{base.height}; this sample command is "
            "meant for local test images under 4 megapixels")
    layers = _collect_layers(args)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    results = []
    current = base
    for index, spec in enumerate(layers):
        label = spec.label(index)
        patch = read_rgb(spec.patch_path)
        mask = read_gray(spec.mask_path)
        result = composite_patch(current, patch, mask, spec.offset, spec.mode)
        results.append((label, spec, result))
        current = result.image

    report_layers = []
    for label, spec, result in results:
        stats = dict(result.stats)
        stats["name"] = label
        stats["patch"] = spec.patch_path
        stats["mask"] = spec.mask_path
        stats["offset"] = list(spec.offset)
        report_layers.append(stats)

    report = {
        "version": __version__,
        "base": args.base,
        "out_dir": str(out_dir),
        "canvas": {"width": base.width, "height": base.height},
        "modes": list(MODES),
        "layers": report_layers,
    }

    result_name = f"{args.report_name}_result.png"
    preview_name = f"{args.report_name}_preview.png"
    report_name = f"{args.report_name}.json"

    write_rgb(out_dir / result_name, current)
    write_rgb(out_dir / preview_name, build_overlay_preview(base, [
        (result, label) for label, _spec, result in results
    ]))
    for label, _spec, result in results:
        write_gray(out_dir / f"{args.report_name}_{label}_mask.png", result.alpha)
        write_rgb(out_dir / f"{args.report_name}_{label}_fused.png", result.fused)
    (out_dir / report_name).write_text(
        json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    print(f"wrote {out_dir / result_name}")
    print(f"wrote {out_dir / preview_name}")
    print(f"wrote {out_dir / report_name}")
    for label, _spec, result in results:
        coverage = result.stats["coverage"]
        seam = result.stats["seam_error"].get("mean_abs")
        seam_text = "n/a" if seam is None else f"{seam:.2f}"
        print(
            f"  {label}: {result.stats['mode']}, "
            f"{coverage['selected_pixels_inside_canvas']} selected pixels, "
            f"seam mean |delta| {seam_text}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
