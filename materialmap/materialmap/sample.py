"""Synthetic sample asset generator.

Builds the fixture described in the task:

* a **two-color diagonal edge** (metal / wood) — after a bilinear upscale its
  boundary pixels become illegal blend colors;
* a **one-pixel-wide, full-height exact-color trim line** (fabric) that must
  survive repair untouched even though neighboring materials outnumber it;
* **three materials meeting in one corner** — metal, wood and fabric converge
  around the junction at (8, 8), producing genuinely ambiguous blend pixels
  that no rule can settle and that must remain pending for the artist.

The clean source is rendered at 16x16 and upscaled 2x with bilinear
sampling, so even/odd coordinates carry exact colors and 50/50 blends
respectively. Everything is deterministic: no RNG, no timestamps.
"""

from __future__ import annotations

import json
import math
import os

from .png import write_rgba

# Sample color table (ids are palette order).
BACKGROUND = (40, 40, 48)
METAL = (220, 60, 60)
WOOD = (90, 170, 70)
FABRIC = (70, 110, 220)
TRIM = (240, 200, 40)

SAMPLE_PALETTE = [
    {"id": 0, "name": "background", "rgb": list(BACKGROUND)},
    {"id": 1, "name": "metal", "rgb": list(METAL)},
    {"id": 2, "name": "wood", "rgb": list(WOOD)},
    {"id": 3, "name": "fabric", "rgb": list(FABRIC)},
    {"id": 4, "name": "trim", "rgb": list(TRIM)},
]

SOURCE_SIZE = 16
SCALE = 2

# Column of the one-pixel-wide exact trim line in source coordinates.
TRIM_COLUMN = 7


def clean_source(size: int = SOURCE_SIZE) -> bytearray:
    """Render the ideal marker map before export scaling (RGBA8, opaque)."""
    rgba = bytearray(size * size * 4)
    for y in range(size):
        for x in range(size):
            if x == TRIM_COLUMN:
                color = TRIM
            elif x + y >= size:  # below the anti-diagonal
                color = FABRIC
            elif y >= x:          # lower triangle of the remaining square
                color = WOOD
            else:
                color = METAL
            i = (y * size + x) * 4
            rgba[i:i + 4] = (*color, 255)
    return rgba


def bilinear_upscale(rgba: bytearray, size: int, scale: int) -> bytearray:
    """Bilinear upscale with edge clamping.

    Uses the corner convention ``source = output / scale`` (the affine
    transform variant used by Java2D/GDI+ style exporters): even output
    coordinates land exactly on source texels and stay palette-legal, odd
    coordinates are 50/50 blends. That is what leaves a one-pixel-wide exact
    trim line alive while edges pick up illegal blend colors.
    """
    out_size = size * scale
    out = bytearray(out_size * out_size * 4)
    for oy in range(out_size):
        sy = oy / scale
        y0 = math.floor(sy)
        fy = sy - y0
        y0c = min(max(y0, 0), size - 1)
        y1c = min(max(y0 + 1, 0), size - 1)
        for ox in range(out_size):
            sx = ox / scale
            x0 = math.floor(sx)
            fx = sx - x0
            x0c = min(max(x0, 0), size - 1)
            x1c = min(max(x0 + 1, 0), size - 1)
            p00 = rgba[(y0c * size + x0c) * 4:(y0c * size + x0c) * 4 + 4]
            p10 = rgba[(y0c * size + x1c) * 4:(y0c * size + x1c) * 4 + 4]
            p01 = rgba[(y1c * size + x0c) * 4:(y1c * size + x0c) * 4 + 4]
            p11 = rgba[(y1c * size + x1c) * 4:(y1c * size + x1c) * 4 + 4]
            w00 = (1 - fx) * (1 - fy)
            w10 = fx * (1 - fy)
            w01 = (1 - fx) * fy
            w11 = fx * fy
            sample = []
            for channel in range(4):
                value = (
                    p00[channel] * w00
                    + p10[channel] * w10
                    + p01[channel] * w01
                    + p11[channel] * w11
                )
                sample.append(min(255, max(0, round(value))))
            out[(oy * out_size + ox) * 4:(oy * out_size + ox) * 4 + 4] = sample
    return out


def generate(out_dir: str) -> dict[str, str]:
    """Write palette, clean source, scaled sample and expectation notes."""
    os.makedirs(out_dir, exist_ok=True)
    paths = {
        "palette": os.path.join(out_dir, "sample_palette.json"),
        "clean": os.path.join(out_dir, "sample_clean.png"),
        "scaled": os.path.join(out_dir, "sample_scaled.png"),
        "expectations": os.path.join(out_dir, "expectations.json"),
    }

    clean = clean_source()
    scaled_size = SOURCE_SIZE * SCALE
    scaled = bilinear_upscale(clean, SOURCE_SIZE, SCALE)

    with open(paths["palette"], "w", encoding="utf-8") as handle:
        json.dump({"background_id": 0, "materials": SAMPLE_PALETTE}, handle, indent=2)
        handle.write("\n")
    write_rgba(paths["clean"], clean, SOURCE_SIZE, SOURCE_SIZE)
    write_rgba(paths["scaled"], scaled, scaled_size, scaled_size)

    expectations = {
        "description": "Deterministic checks for the bundled sample; coordinates "
        "address the 32x32 scaled image.",
        "image": "sample_scaled.png",
        "size": scaled_size,
        "trim_column_scaled": TRIM_COLUMN * SCALE,
        "trim_width_scaled": SCALE,
        "junction": {"x": SOURCE_SIZE * SCALE // 2, "y": SOURCE_SIZE * SCALE // 2},
        "checks": [
            {
                "name": "trim_line_exact_and_kept",
                "x": TRIM_COLUMN * SCALE,
                "y": 2,
                "expect_status": "exact",
                "expect_id": 4,
            },
            {
                "name": "trim_line_bottom_exact_and_kept",
                "x": TRIM_COLUMN * SCALE,
                "y": 30,
                "expect_status": "exact",
                "expect_id": 4,
            },
            {
                "name": "metal_interior_exact",
                "x": 4,
                "y": 2,
                "expect_status": "exact",
                "expect_id": 1,
            },
            {
                "name": "wood_interior_exact",
                "x": 2,
                "y": 12,
                "expect_status": "exact",
                "expect_id": 2,
            },
            {
                "name": "fabric_interior_exact",
                "x": 24,
                "y": 24,
                "expect_status": "exact",
                "expect_id": 3,
            },
            {
                "name": "diagonal_edge_blend_reclaimed",
                "x": 4,
                "y": 3,
                "expect_status_one_of": ["auto_distance", "auto_neighbor"],
                "expect_id_one_of": [1, 2],
            },
            {
                "name": "three_way_corner_needs_artist_a",
                "x": 15,
                "y": 15,
                "expect_status": "pending",
            },
            {
                "name": "three_way_corner_needs_artist_b",
                "x": 17,
                "y": 14,
                "expect_status": "pending",
            },
        ],
        "manual_assignment_demo": [
            {"x": 15, "y": 15, "id": 3},
            {"x": 17, "y": 14, "id": 1},
        ],
    }
    with open(paths["expectations"], "w", encoding="utf-8") as handle:
        json.dump(expectations, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    return paths
