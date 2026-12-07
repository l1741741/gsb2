"""Command-line interface for nightstack.

See README.md for the shift convention, mask values and example invocations.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from typing import Dict, List, Optional, Sequence, Tuple

from . import engine
from .engine import (
    Frame,
    StackError,
    StackSettings,
    compute_stack,
    explain_point,
)
from .nightpng import PNGError, read_gray, write_gray

MASK_LEGEND = {
    "0": "used",
    "1": "transient rejected by outlier test",
    "2": "known bad pixel",
    "3": "outside the output area for this shift",
}
STATUS_LEGEND = {
    "0": "ok",
    "1": "insufficient valid samples (below min_valid)",
    "2": "no valid samples at all",
}


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="nightstack",
        description=(
            "Stack short-exposure linear grayscale PNGs onto a reference grid "
            "and report where every frame contributed."
        ),
    )
    parser.add_argument(
        "--frame",
        action="append",
        nargs=4,
        metavar=("PATH", "DX", "DY", "EXPOSURE"),
        help=(
            "frame plus its integer shift in reference coordinates. Output "
            "pixel (x, y) reads frame pixel (x+dx, y+dy). EXPOSURE is relative "
            "to the reference frame's exposure (1.0 = same). Repeatable."
        ),
    )
    parser.add_argument(
        "--bad-mask",
        action="append",
        nargs=5,
        metavar=("PATH", "DX", "DY", "EXPOSURE", "MASK"),
        help=(
            "same as --frame but also load a bad-pixel mask PNG for the frame; "
            "nonzero mask pixels are excluded"
        ),
    )
    parser.add_argument(
        "--manifest",
        help=(
            "JSON file holding a list of frame objects with path, dx, dy, "
            "exposure, and optional id and bad_mask. Frames from --frame and "
            "--bad-mask are appended after it."
        ),
    )
    parser.add_argument(
        "--reference",
        default="0",
        help="frame index (default 0) or path/id that defines the output grid",
    )
    parser.add_argument("--min-valid", type=int, default=3)
    parser.add_argument(
        "--clip-k",
        type=float,
        default=4.0,
        help=(
            "multiple of the robust per-pixel scale and of the estimated frame "
            "noise used as the rejection threshold (default 4)"
        ),
    )
    parser.add_argument(
        "--sigma-floor",
        type=float,
        default=6.0,
        help=(
            "absolute minimum rejection threshold in normalized sample units "
            "(default 6)"
        ),
    )
    parser.add_argument("--outlier-min-samples", type=int, default=3)
    parser.add_argument(
        "--modes",
        default="mean,robust",
        help="comma-separated modes: mean, robust (robust only by itself skips the comparison)",
    )
    parser.add_argument(
        "--out-bit-depth",
        type=int,
        choices=(8, 16),
        default=None,
        help="output PNG depth; defaults to matching the input frames",
    )
    parser.add_argument("--out", required=True, help="output directory")
    parser.add_argument(
        "--query",
        action="append",
        default=[],
        metavar="X,Y",
        help="reference-grid coordinate to explain per frame; repeatable",
    )
    parser.add_argument(
        "--query-file",
        help="text file of 'x y' reference coordinates, one per line",
    )
    parser.add_argument("--quiet", action="store_true")
    return parser


def _manifest_specs(path: str) -> List[dict]:
    with open(path, "r", encoding="utf-8") as handle:
        data = json.load(handle)
    if not isinstance(data, list):
        raise StackError("manifest must contain a JSON list of frames")
    base_dir = os.path.dirname(os.path.abspath(path))

    def resolve(relative: str) -> str:
        if os.path.isabs(relative) or not base_dir:
            return relative
        return os.path.join(base_dir, relative)

    specs = []
    for index, entry in enumerate(data):
        if not isinstance(entry, dict):
            raise StackError("manifest entry %d is not an object" % index)
        if "path" not in entry:
            raise StackError("manifest entry %d has no path" % index)
        try:
            dx = int(entry.get("dx", 0))
            dy = int(entry.get("dy", 0))
        except (TypeError, ValueError) as exc:
            raise StackError(
                "manifest entry %d has a non-integer shift" % index
            ) from exc
        try:
            exposure = float(entry.get("exposure", 1.0))
        except (TypeError, ValueError) as exc:
            raise StackError(
                "manifest entry %d has a non-numeric exposure" % index
            ) from exc
        mask = entry.get("bad_mask")
        specs.append(
            {
                "path": resolve(entry["path"]),
                "dx": dx,
                "dy": dy,
                "exposure": exposure,
                "id": entry.get("id"),
                "bad_mask": resolve(mask) if mask else None,
            }
        )
    return specs


def _parse_int(text: str, label: str) -> int:
    try:
        return int(text)
    except ValueError as exc:
        raise StackError("%s must be an integer, got %r" % (label, text)) from exc


def _parse_float(text: str, label: str) -> float:
    try:
        return float(text)
    except ValueError as exc:
        raise StackError("%s must be a number, got %r" % (label, text)) from exc


def _collect_specs(args) -> List[dict]:
    specs: List[dict] = []
    if args.manifest:
        specs.extend(_manifest_specs(args.manifest))
    for path, dx, dy, exposure in args.frame or []:
        specs.append(
            {
                "path": path,
                "dx": _parse_int(dx, "frame dx"),
                "dy": _parse_int(dy, "frame dy"),
                "exposure": _parse_float(exposure, "frame exposure"),
                "id": None,
                "bad_mask": None,
            }
        )
    for path, dx, dy, exposure, mask in args.bad_mask or []:
        specs.append(
            {
                "path": path,
                "dx": _parse_int(dx, "frame dx"),
                "dy": _parse_int(dy, "frame dy"),
                "exposure": _parse_float(exposure, "frame exposure"),
                "id": None,
                "bad_mask": mask,
            }
        )
    if not specs:
        raise StackError("no frames given; use --frame, --bad-mask or --manifest")
    seen = set()
    for spec in specs:
        base = spec["id"] or os.path.splitext(os.path.basename(spec["path"]))[0]
        frame_id = base
        suffix = 1
        while frame_id in seen:
            frame_id = "%s_%d" % (base, suffix)
            suffix += 1
        seen.add(frame_id)
        spec["id"] = frame_id
    return specs


def _load_frames(specs: Sequence[dict]) -> List[Frame]:
    frames = []
    for spec in specs:
        image = read_gray(spec["path"])
        bad = read_gray(spec["bad_mask"]) if spec.get("bad_mask") else None
        if bad is not None and (
            bad.width != image.width or bad.height != image.height
        ):
            raise StackError(
                "bad mask %s is %dx%d but frame %s is %dx%d"
                % (
                    spec["bad_mask"],
                    bad.width,
                    bad.height,
                    spec["path"],
                    image.width,
                    image.height,
                )
            )
        frames.append(
            Frame(
                frame_id=spec["id"],
                path=spec["path"],
                width=image.width,
                height=image.height,
                bit_depth=image.bit_depth,
                pixels=image.pixels,
                dx=spec["dx"],
                dy=spec["dy"],
                exposure=spec["exposure"],
                bad_mask=bad,
            )
        )
    return frames


def _resolve_reference(value: str, frames: Sequence[Frame]) -> int:
    try:
        index = int(value)
    except ValueError:
        index = None
    if index is not None:
        if not 0 <= index < len(frames):
            raise StackError(
                "reference index %d is outside 0..%d" % (index, len(frames) - 1)
            )
        return index
    for index, frame in enumerate(frames):
        if frame.path == value or frame.frame_id == value:
            return index
    raise StackError("reference %r is not an index or a known frame" % value)


def _read_queries(args) -> List[Tuple[int, int]]:
    queries: List[Tuple[int, int]] = []
    for item in args.query:
        try:
            x_text, y_text = item.split(",")
            queries.append((int(x_text), int(y_text)))
        except ValueError as exc:
            raise StackError("query %r must be X,Y" % item) from exc
    if args.query_file:
        with open(args.query_file, "r", encoding="utf-8") as handle:
            for line_no, line in enumerate(handle, 1):
                stripped = line.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                parts = stripped.replace(",", " ").split()
                if len(parts) != 2:
                    raise StackError(
                        "query file line %d is not two numbers" % line_no
                    )
                try:
                    queries.append((int(parts[0]), int(parts[1])))
                except ValueError as exc:
                    raise StackError(
                        "query file line %d is not two integers" % line_no
                    ) from exc
    return queries


def _count_depth(max_count: int) -> int:
    if max_count > 65535:
        raise StackError("more than 65535 values cannot be encoded in a count image")
    return 8 if max_count <= 255 else 16


def _write_outputs(result, out_dir: str, frames: Sequence[Frame],
                   modes: Sequence[str]) -> Dict[str, str]:
    written: Dict[str, str] = {}
    os.makedirs(out_dir, exist_ok=True)
    mask_dir = os.path.join(out_dir, "masks")

    for mode in modes:
        path = os.path.join(out_dir, "stack_%s.png" % mode)
        write_gray(path, result.width, result.height, result.out_bit_depth,
                   result.stacks[mode])
        written["stack_" + mode] = path

        counts = result.counts[mode]
        depth = _count_depth(max(counts) if counts else 0)
        path = os.path.join(out_dir, "count_%s.png" % mode)
        write_gray(path, result.width, result.height, depth, counts)
        written["count_" + mode] = path

        path = os.path.join(out_dir, "status_%s.png" % mode)
        write_gray(path, result.width, result.height, 8, result.statuses[mode])
        written["status_" + mode] = path

        path = os.path.join(out_dir, "transient_%s.png" % mode)
        write_gray(path, result.width, result.height,
                   _count_depth(max(result.transient_count[mode])),
                   result.transient_count[mode])
        written["transient_" + mode] = path

    depth = _count_depth(max(result.coverage) if result.coverage else 0)
    path = os.path.join(out_dir, "coverage.png")
    write_gray(path, result.width, result.height, depth, result.coverage)
    written["coverage"] = path

    path = os.path.join(out_dir, "bad_samples.png")
    write_gray(path, result.width, result.height,
               _count_depth(max(result.bad_count) if result.bad_count else 0),
               result.bad_count)
    written["bad_samples"] = path

    os.makedirs(mask_dir, exist_ok=True)
    for mode in modes:
        mode_dir = os.path.join(mask_dir, mode)
        os.makedirs(mode_dir, exist_ok=True)
        for index, frame in enumerate(frames):
            path = os.path.join(mode_dir, "frame_%s.png" % frame.frame_id)
            write_gray(path, frame.width, frame.height, 8,
                       result.frame_masks[mode][index])
            written["mask_%s_%s" % (mode, frame.frame_id)] = path
            path = os.path.join(mode_dir, "aligned_%s.png" % frame.frame_id)
            write_gray(path, result.width, result.height, 8,
                       result.aligned_masks[mode][index])
            written["aligned_%s_%s" % (mode, frame.frame_id)] = path
    return written


def _bad_pixel_records(frames: Sequence[Frame]) -> List[dict]:
    records = []
    for frame in frames:
        if frame.bad_mask is None:
            continue
        width = frame.width
        for i, value in enumerate(frame.bad_mask.pixels):
            if value == 0:
                continue
            fy, fx = divmod(i, width)
            rx, ry = fx - frame.dx, fy - frame.dy
            records.append(
                {
                    "frame": frame.frame_id,
                    "frame_x": fx,
                    "frame_y": fy,
                    "reference_x": rx,
                    "reference_y": ry,
                    "reference_in_output": (
                        0 <= rx < frame.width and 0 <= ry < frame.height
                    ),
                    "mask_value": value,
                }
            )
    return records


def _json_ready(value):
    if isinstance(value, dict):
        return {str(k): _json_ready(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_ready(v) for v in value]
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            return None
        return value
    return value


def _print_summary(result, out_dir: str, modes: Sequence[str]) -> None:
    total = result.totals
    print("output: %s (%dx%d, %d-bit)"
          % (out_dir, result.width, result.height, result.out_bit_depth))
    print("frames: %d  min-valid: %d  coverage: %s"
          % (total["frames"], total["min_valid"], total["coverage_histogram"]))
    for mode in modes:
        print(
            "  %-6s ok=%d insufficient=%d no_data=%d rejected=%d clipped=%d"
            % (
                mode,
                total["output_pixels"]
                - total["insufficient_pixels_" + mode]
                - total["no_data_pixels_" + mode],
                total["insufficient_pixels_" + mode],
                total["no_data_pixels_" + mode],
                total["transient_rejected_samples_" + mode],
                total["clipped_pixels"][mode],
            )
        )
    print("known bad samples excluded: %d" % total["bad_excluded_samples"])
    if "mean_vs_robust" in total:
        diff = total["mean_vs_robust"]
        print(
            "mean vs robust: %d pixel(s) differ, max |diff|=%d at %s"
            % (
                diff["differing_pixels"],
                diff["max_abs_difference"],
                diff["max_difference_at"],
            )
        )


def _print_queries(queries, frames, settings, modes) -> None:
    if not queries:
        return
    for x, y in queries:
        summary = explain_point(frames, settings, x, y)
        print("\nreference (%d,%d)" % (x, y))
        for row in summary["frames"]:
            if not row["in_frame"]:
                detail = "outside frame"
            elif row["reason"] == "bad_mask":
                detail = "known bad (mask=%d)" % row["mask_value"]
            else:
                detail = "used" if row["used"] else row["reason"]
            raw = "-" if row["raw"] is None else "%d" % row["raw"]
            norm = (
                "-"
                if row["normalized"] is None
                else "%.2f" % row["normalized"]
            )
            print(
                "  %-14s frame=(%3d,%3d) raw=%-7s normalized=%-9s %s"
                % (row["frame"], row["frame_x"], row["frame_y"], raw, norm,
                   detail)
            )
        for mode in modes:
            entry = summary["modes"][mode]
            print(
                "  %-6s count=%d status=%s value=%d used=%s rejected=%s"
                % (
                    mode,
                    entry["count"],
                    entry["status"],
                    entry["value"],
                    ",".join(entry["used_frames"]) or "-",
                    ",".join(entry["rejected_frames"]) or "-",
                )
            )


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    try:
        specs = _collect_specs(args)
        frames = _load_frames(specs)
        reference = _resolve_reference(args.reference, frames)
        # Normalize once so masks, bad-pixel positions and queries share the
        # same shift convention; compute_stack repeats this idempotently.
        frames = engine.relative_to_reference(frames, reference)
        modes = tuple(
            part.strip() for part in args.modes.split(",") if part.strip()
        )
        if not modes:
            raise StackError("--modes must name at least one mode")
        settings = StackSettings(
            reference=reference,
            min_valid=args.min_valid,
            clip_k=args.clip_k,
            sigma_floor=args.sigma_floor,
            outlier_min_samples=args.outlier_min_samples,
            out_bit_depth=args.out_bit_depth,
        )
        settings.validate(len(frames))
        queries = _read_queries(args)
        compare = engine.MODE_MEAN in modes and engine.MODE_ROBUST in modes
        started = time.time()
        result = compute_stack(frames, settings, modes=modes, compare=compare)
        elapsed = time.time() - started

        out_dir = os.path.abspath(args.out)
        written = _write_outputs(result, out_dir, frames, modes)

        query_records = []
        for x, y in queries:
            if not (0 <= x < result.width and 0 <= y < result.height):
                raise StackError(
                    "query (%d,%d) is outside the %dx%d output"
                    % (x, y, result.width, result.height)
                )
            query_records.append(explain_point(frames, settings, x, y))

        frame_records = []
        for index, entry in enumerate(result.frame_stats):
            record = dict(entry)
            record["path"] = os.path.relpath(record["path"], out_dir)
            spec = specs[index]
            record["declared_shift"] = [spec["dx"], spec["dy"]]
            record["bad_mask"] = (
                os.path.relpath(spec["bad_mask"], out_dir)
                if spec.get("bad_mask")
                else None
            )
            frame_records.append(record)

        info = {
            "generator": "nightstack",
            "reference": {
                "index": reference,
                "frame": frames[reference].frame_id,
                "path": os.path.relpath(frames[reference].path, out_dir),
                "exposure": frames[reference].exposure,
                "bit_depth": frames[reference].bit_depth,
            },
            "geometry": {
                "width": result.width,
                "height": result.height,
                "output_bit_depth": result.out_bit_depth,
                "sample_scale": result.scale,
                "shift_convention": "output(x,y) reads frame(x+dx, y+dy)",
            },
            "settings": {
                "modes": list(modes),
                "min_valid": settings.min_valid,
                "clip_k": settings.clip_k,
                "sigma_floor": settings.sigma_floor,
                "outlier_min_samples": settings.outlier_min_samples,
            },
            "frames": frame_records,
            "totals": result.totals,
            "bad_pixels": _bad_pixel_records(frames),
            "mask_legend": MASK_LEGEND,
            "status_legend": STATUS_LEGEND,
            "outputs": {
                key: os.path.relpath(path, out_dir)
                for key, path in sorted(written.items())
            },
            "queries": query_records,
            "elapsed_seconds": round(elapsed, 3),
        }
        info_path = os.path.join(out_dir, "stack_info.json")
        with open(info_path, "w", encoding="utf-8") as handle:
            json.dump(_json_ready(info), handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        if not args.quiet:
            _print_summary(result, out_dir, modes)
            _print_queries(queries, frames, settings, modes)
            print("\nwrote %s" % info_path)
    except (StackError, PNGError, OSError, ValueError) as exc:
        parser.exit(2, "nightstack: %s\n" % exc)
    return 0


if __name__ == "__main__":
    sys.exit(main())
