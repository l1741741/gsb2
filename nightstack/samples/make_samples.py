"""Generate the synthetic sample set committed under nightstack/samples.

Everything is deterministic: fixed seed, star positions, shifts, exposures.
The generated PNGs are committed so the sample stacks without regenerating
them; ``params.json`` records every generating parameter and
``verify_samples.py`` checks the stack against those parameters.

Scene: 64x48, 16-bit linear counts.

* constant sky background of 1000 counts plus Gaussian noise (sigma 6),
* five faint stars (peak 12..30 counts above background), a 3x3 kernel,
  present in every frame at the same sky coordinates,
* one bright diagonal trail, present in a single frame only,
* one hot pixel in a single frame, declared in that frame's bad mask,
* masked edge strips in four frames, overlapping over the reference
  top-left corner so that only two frames remain valid there.
"""

from __future__ import annotations

import json
import os
import random
import sys
from typing import Dict, List, Optional, Sequence

HERE = os.path.dirname(os.path.abspath(__file__))
PACKAGE_ROOT = os.path.dirname(HERE)

if PACKAGE_ROOT not in sys.path:
    sys.path.insert(0, PACKAGE_ROOT)

from nightpng import write_gray  # noqa: E402

WIDTH = 64
HEIGHT = 48
BIT_DEPTH = 16
BACKGROUND = 1000
NOISE_SIGMA = 6.0
SEED = 20261125

STARS = [
    {"x": 20, "y": 18, "peak": 26},
    {"x": 44, "y": 26, "peak": 18},
    {"x": 52, "y": 40, "peak": 30},
    {"x": 30, "y": 35, "peak": 12},
    {"x": 12, "y": 28, "peak": 22},
]

FRAMES = [
    {"id": "f0", "dx": 0, "dy": 0, "exposure": 1.0},
    {"id": "f1", "dx": 3, "dy": 1, "exposure": 0.8},
    {"id": "f2", "dx": -2, "dy": 2, "exposure": 1.2},
    {"id": "f3", "dx": 5, "dy": -1, "exposure": 0.9},
    {"id": "f4", "dx": -4, "dy": -3, "exposure": 1.1},
    {"id": "f5", "dx": 2, "dy": 4, "exposure": 1.0},
]

TRAIL = {"frame": "f3", "x0": 10, "y0": 4, "x1": 40, "y1": 22, "peak": 700}

HOT_PIXEL = {"frame": "f1", "x": 10, "y": 40, "value": 60000}

# (frame x0, x1, frame y0, y1) inclusive, in that frame's own coordinates.
MASKED_STRIPS = {
    "f0": (0, 5, 0, 5),
    "f1": (3, 8, 1, 6),
    "f2": (0, 3, 2, 7),
    "f4": (0, 1, 0, 2),
}

KERNEL_WEIGHT = 0.3


def _star_signal(sx: int, sy: int) -> float:
    for star in STARS:
        offset = max(abs(sx - star["x"]), abs(sy - star["y"]))
        if offset == 0:
            return float(star["peak"])
        if offset == 1:
            return star["peak"] * KERNEL_WEIGHT
    return 0.0


def _trail_signal(px: int, py: int, cfg) -> float:
    x0, y0, x1, y1, peak = cfg
    dx, dy = x1 - x0, y1 - y0
    length2 = dx * dx + dy * dy
    t = ((px - x0) * dx + (py - y0) * dy) / float(length2)
    if not 0.0 <= t <= 1.0:
        return 0.0
    cx, cy = x0 + t * dx, y0 + t * dy
    dist = ((px - cx) ** 2 + (py - cy) ** 2) ** 0.5
    if dist <= 0.6:
        return float(peak)
    if dist <= 1.6:
        return float(peak) * 0.2
    return 0.0


def _frame_pixels(frame: Dict, index: int) -> List[int]:
    rng = random.Random(SEED + 7919 * index)
    dx, dy = frame["dx"], frame["dy"]
    exposure = frame["exposure"]
    trail_cfg: Optional[tuple] = None
    if frame["id"] == TRAIL["frame"]:
        trail_cfg = (
            TRAIL["x0"], TRAIL["y0"], TRAIL["x1"], TRAIL["y1"], TRAIL["peak"]
        )
    star_count = HEIGHT * WIDTH
    stars = [0.0] * star_count
    for star in STARS:
        for oy in (-1, 0, 1):
            for ox in (-1, 0, 1):
                sx, sy = star["x"] + ox, star["y"] + oy
                fx, fy = sx + dx, sy + dy
                if 0 <= fx < WIDTH and 0 <= fy < HEIGHT:
                    stars[fy * WIDTH + fx] += _star_signal(sx, sy)
    pixels: List[int] = []
    for py in range(HEIGHT):
        for px in range(WIDTH):
            value = BACKGROUND + stars[py * WIDTH + px]
            if trail_cfg is not None:
                value += _trail_signal(px, py, trail_cfg)
            value += rng.gauss(0.0, NOISE_SIGMA)
            if (
                frame["id"] == HOT_PIXEL["frame"]
                and px == HOT_PIXEL["x"]
                and py == HOT_PIXEL["y"]
            ):
                value = HOT_PIXEL["value"]
            pixels.append(max(0, min(65535, int(round(value * exposure)))))
    return pixels


def _mask_pixels(frame_id: str) -> List[int]:
    pixels = [0] * (WIDTH * HEIGHT)
    if frame_id == HOT_PIXEL["frame"]:
        pixels[HOT_PIXEL["y"] * WIDTH + HOT_PIXEL["x"]] = 255
    strip = MASKED_STRIPS.get(frame_id)
    if strip:
        x0, x1, y0, y1 = strip
        for y in range(y0, y1 + 1):
            for x in range(x0, x1 + 1):
                if 0 <= x < WIDTH and 0 <= y < HEIGHT:
                    pixels[y * WIDTH + x] = 255
    return pixels


def _params() -> dict:
    return {
        "description": (
            "Synthetic short-exposure night frames for nightstack's sample. "
            "Linear 16-bit grayscale, 64x48; the same faint stars in every frame."
        ),
        "width": WIDTH,
        "height": HEIGHT,
        "bit_depth": BIT_DEPTH,
        "background_counts": BACKGROUND,
        "noise_sigma_counts": NOISE_SIGMA,
        "seed": SEED,
        "reference": "f0",
        "shift_convention": "output(x,y) reads frame(x+dx, y+dy)",
        "stars": STARS,
        "star_kernel": {"size": 3, "neighbour_weight": KERNEL_WEIGHT},
        "trail": dict(TRAIL, note="present in one frame only"),
        "hot_pixel": dict(HOT_PIXEL, note="declared in the frame's bad mask"),
        "masked_strips": {
            key: {"x0": v[0], "x1": v[1], "y0": v[2], "y1": v[3]}
            for key, v in MASKED_STRIPS.items()
        },
        "frames": [
            dict(
                frame,
                file="frames/%s.png" % frame["id"],
                mask="masks/%s.png" % frame["id"],
            )
            for frame in FRAMES
        ],
        "expected": {
            "robust_stack": "faint stars retained; trail and hot pixel absent",
            "mean_stack": "trail visible; hot pixel absent because masked",
            "insufficient_reference_region": {
                "x0": 0,
                "x1": 5,
                "y0": 0,
                "y1": 5,
                "max_valid_samples": 2,
            },
        },
    }


def main(argv: Optional[Sequence[str]] = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    out_dir = os.path.abspath(argv[0]) if argv else HERE
    frames_dir = os.path.join(out_dir, "frames")
    masks_dir = os.path.join(out_dir, "masks")
    os.makedirs(frames_dir, exist_ok=True)
    os.makedirs(masks_dir, exist_ok=True)

    manifest = []
    for index, frame in enumerate(FRAMES):
        pixels = _frame_pixels(frame, index)
        frame_path = os.path.join(frames_dir, frame["id"] + ".png")
        write_gray(frame_path, WIDTH, HEIGHT, BIT_DEPTH, pixels)
        mask_path = os.path.join(masks_dir, frame["id"] + ".png")
        write_gray(mask_path, WIDTH, HEIGHT, 8, _mask_pixels(frame["id"]))
        manifest.append(
            {
                "id": frame["id"],
                "path": os.path.relpath(frame_path, out_dir),
                "bad_mask": os.path.relpath(mask_path, out_dir),
                "dx": frame["dx"],
                "dy": frame["dy"],
                "exposure": frame["exposure"],
            }
        )

    with open(os.path.join(out_dir, "manifest.json"), "w", encoding="utf-8") as handle:
        json.dump(manifest, handle, indent=2, ensure_ascii=False)
        handle.write("\n")
    with open(os.path.join(out_dir, "params.json"), "w", encoding="utf-8") as handle:
        json.dump(_params(), handle, indent=2, ensure_ascii=False)
        handle.write("\n")
    print("wrote %d frames and masks into %s" % (len(manifest), out_dir))
    return 0


if __name__ == "__main__":
    sys.exit(main())
