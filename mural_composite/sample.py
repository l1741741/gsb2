"""Build a small, reproducible sample set and score each fusion mode.

The sample models the report's repair situation:

* the base is light warm paper with a dark horizontal contour line crossing
  the area to be repaired;
* the patch is the same diagonal weave on noticeably darker paper (the tone
  mismatch a restorer would see);
* the mask has two disjoint regions, an enclosed one-pixel hole, a linear fade
  band, and an offset that pushes part of the patch off the canvas; region A
  starts at patch column 8 (canvas column -16), so it also runs into the left
  canvas edge.

``build_sample`` writes ``base.png``, ``patch.png`` and ``mask.png``;
``compare_modes`` writes one output per fusion mode plus ``comparison.json``
with the outside-selection invariant and the inside-selection scores.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from .fusion import composite_patch
from .pngio import GrayImage, RGBImage, read_rgb, write_gray, write_rgb

WIDTH, HEIGHT = 160, 100
PATCH_WIDTH, PATCH_HEIGHT = 112, 80
OFFSET = (-24, 16)

BASE_PAPER = 214          # light, warm paper
PATCH_PAPER = 176         # visibly darker paper
BASE_LINE = 44            # dark contour crossing the selection
STRIPE = 34               # diagonal weave amplitude
STRIPE_PERIOD = 4
LINE_ROW = 50


def _warm(level: int) -> tuple[int, int, int]:
    return (min(255, level + 6), level, max(0, level - 6))


def build_base() -> RGBImage:
    data = bytearray()
    for y in range(HEIGHT):
        for x in range(WIDTH):
            level = BASE_PAPER - (4 if (x + y) % 11 == 0 else 0)
            if y == LINE_ROW:
                level = BASE_LINE
            data.extend(_warm(level))
    return RGBImage(WIDTH, HEIGHT, bytes(data))


def build_patch() -> RGBImage:
    data = bytearray()
    for y in range(PATCH_HEIGHT):
        for x in range(PATCH_WIDTH):
            level = PATCH_PAPER
            if (x + y) % STRIPE_PERIOD == 0:
                level -= STRIPE
            data.extend(_warm(level))
    return RGBImage(PATCH_WIDTH, PATCH_HEIGHT, bytes(data))


def build_mask() -> GrayImage:
    """Two disjoint regions, an enclosed hole and a linear fade band."""
    data = bytearray(PATCH_WIDTH * PATCH_HEIGHT)

    # Region A: a rectangle with a fade band on its right side.  It straddles
    # the base line (patch row 34 = canvas row 50) and starts at patch x 8,
    # which is canvas x -16, so its left columns fall off the canvas.
    for y in range(4, 46):
        for x in range(8, 52):
            if (x, y) == (30, 24):
                value = 0  # enclosed one-pixel hole
            elif x <= 44:
                value = 255
            else:
                value = max(48, 255 - (x - 44) * 52)
            data[y * PATCH_WIDTH + x] = value

    # Region B: an L shape below region A, separated by two blank mask
    # columns, so it is a genuinely disconnected region.
    for y in range(4, 20):
        for x in range(60, 84):
            data[y * PATCH_WIDTH + x] = 255
    for y in range(20, 34):
        for x in range(60, 66):
            data[y * PATCH_WIDTH + x] = 255
    return GrayImage(PATCH_WIDTH, PATCH_HEIGHT, bytes(data))


def build_sample(out_dir: str | Path) -> dict:
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    write_rgb(out_dir / "base.png", build_base())
    write_rgb(out_dir / "patch.png", build_patch())
    write_gray(out_dir / "mask.png", build_mask())
    return {
        "base": str(out_dir / "base.png"),
        "patch": str(out_dir / "patch.png"),
        "mask": str(out_dir / "mask.png"),
        "offset": list(OFFSET),
    }


def _mean(values: list[float]) -> float | None:
    return sum(values) / len(values) if values else None


def _outside_check(base: RGBImage, result: RGBImage, alpha: bytes) -> dict:
    compared = 0
    changed = 0
    maximum = 0
    for pixel, value in enumerate(alpha):
        if value != 0:
            continue
        compared += 1
        offset = pixel * 3
        delta = max(
            abs(result.data[offset] - base.data[offset]),
            abs(result.data[offset + 1] - base.data[offset + 1]),
            abs(result.data[offset + 2] - base.data[offset + 2]),
        )
        if delta:
            changed += 1
            maximum = max(maximum, delta)
    return {
        "pixels_compared": compared,
        "pixels_identical": compared - changed,
        "pixels_changed": changed,
        "max_channel_delta": maximum,
    }


def _inside_metrics(base: RGBImage, patch: RGBImage, result, mode: str) -> dict:
    """Texture, base-contour and tone measurements inside the selection."""
    alpha = result.alpha.data
    width, height = base.width, base.height
    texture_excess: list[float] = []
    tone_distance: list[float] = []
    line_columns: list[float] = []
    for y in range(1, height - 1):
        for x in range(1, width - 1):
            index = y * width + x
            if alpha[index] == 0:
                continue
            px, py = x - OFFSET[0], y - OFFSET[1]
            if not (0 <= px < patch.width and 0 <= py < patch.height):
                continue
            here = result.image.pixel(x, y)
            right = result.image.pixel(x + 1, y)
            if (px + py) % STRIPE_PERIOD in (0, 1):
                # Adjacent-pixel step where the patch weave has a stripe edge,
                # minus the step the base already had there.
                over_base = sum(
                    abs(here[c] - right[c])
                    - abs(base.pixel(x, y)[c] - base.pixel(x + 1, y)[c])
                    for c in range(3)) / 3.0
                texture_excess.append(over_base)
            tone_distance.append(
                sum(abs(here[c] - base.pixel(x, y)[c]) for c in range(3)) / 3.0)
    # Base contour contrast: how much darker the crossing line stays inside
    # the selection relative to the rows above and below it.
    for x in range(width):
        if alpha[LINE_ROW * width + x] == 0:
            continue
        if alpha[(LINE_ROW - 1) * width + x] == 0:
            continue
        if alpha[(LINE_ROW + 1) * width + x] == 0:
            continue
        above = (base.pixel(x, LINE_ROW - 1)[1] + base.pixel(x, LINE_ROW + 1)[1]) / 2.0
        line_columns.append(above - result.image.pixel(x, LINE_ROW)[1])
    return {
        "mode": mode,
        "texture_gradient_excess_over_base": _mean(texture_excess),
        "mean_abs_delta_from_base": _mean(tone_distance),
        "crossing_line_contrast": _mean(line_columns),
        "line_contrast_samples": len(line_columns),
    }


def compare_modes(out_dir: str | Path) -> dict:
    sample = build_sample(out_dir)
    out_path = Path(out_dir)
    base = read_rgb(sample["base"])
    patch = read_rgb(sample["patch"])
    mask = build_mask()
    report: dict = {"sample": sample, "canvas": {"width": base.width, "height": base.height}}
    for mode in ("overlay", "illumination", "edge"):
        result = composite_patch(base, patch, mask, OFFSET, mode)
        output = out_path / f"comparison_{mode}.png"
        write_rgb(output, result.image)
        report[mode] = {
            "output": str(output),
            "seam_error": result.stats["seam_error"],
            "coverage": result.stats["coverage"],
            "regions": result.stats["regions"],
            "holes": result.stats["holes"],
            "outside_selection": _outside_check(base, result.image, result.alpha.data),
            "inside_selection": _inside_metrics(base, patch, result, mode),
        }
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="mural-composite-sample",
        description="Build the sample images and compare overlay, illumination and edge fusion")
    parser.add_argument("--out-dir", required=True)
    args = parser.parse_args(argv)
    sample = build_sample(args.out_dir)
    print(json.dumps(sample, indent=2))
    report = compare_modes(args.out_dir)
    (Path(args.out_dir) / "comparison.json").write_text(
        json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    for mode in ("overlay", "illumination", "edge"):
        entry = report[mode]
        seam = entry["seam_error"]["mean_abs"] or float("nan")
        outside = entry["outside_selection"]
        inside = entry["inside_selection"]
        print(
            f"{mode:12s} seam {seam:5.2f}  "
            f"outside identical {outside['pixels_identical']:5d}/"
            f"{outside['pixels_compared']:5d}  "
            f"texture +{inside['texture_gradient_excess_over_base']:5.2f}  "
            f"line contrast {inside['crossing_line_contrast']:6.2f}  "
            f"tone distance {inside['mean_abs_delta_from_base']:5.2f}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
