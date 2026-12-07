"""Rebuildable synthetic sample set for end-to-end verification.

The scene is a 128x128 16-bit grayscale plate containing three features the
proofing outputs can be checked against:

1. ``spot_peak30``  - a polarized bright patch with a known peak angle
   (30 degrees) and known mean/amplitude.
2. ``white_marker`` - a constant-angle white marker sitting inside the same
   patch, identical in all four frames, so the uniform-marker preservation
   path can be exercised.
3. ``clip_peak30``  - a second polarized patch, identical modulation, where
   only the 0-degree frame clips to the codec ceiling; its pixels must come
   out as *not estimable* while keeping viewable reference data.

A slow radial glaze ripple gives the background mild, angle-independent
variation so the images are not flat fields.
"""

from __future__ import annotations

import math
import os
from dataclasses import dataclass

from .pngio import GrayImage, write_png

WIDTH = 128
HEIGHT = 128
BIT_DEPTH = 16
MAX_VALUE = 65535
BACKGROUND = 12000
GLAZE_AMPLITUDE = 800

# feature: name, x, y, size, mean, amplitude, peak angle
SPOT = dict(name="spot_peak30", x=14, y=14, size=24,
            mean=28000.0, amplitude=14000.0, peak=30.0)
MARKER = dict(name="white_marker", x=22, y=22, size=8, level=58000.0)
CLIP = dict(name="clip_peak30", x=82, y=14, size=24,
            mean=28000.0, amplitude=14000.0, peak=30.0, clip_angle=0)

# Sample-table points (region coordinates; shifts are zero for the sample).
KNOWN_POINTS = (
    ("spot_peak30", SPOT["x"] + 4, SPOT["y"] + 4),
    ("white_marker", MARKER["x"] + 2, MARKER["y"] + 2),
    ("clip_peak30", CLIP["x"] + 4, CLIP["y"] + 4),
    ("background", 64, 100),
)


@dataclass
class SampleSet:
    images: list
    points: tuple
    parameters: dict


def _in_box(x, y, box):
    return (
        box["x"] <= x < box["x"] + box["size"]
        and box["y"] <= y < box["y"] + box["size"]
    )


def _modulation(mean, amplitude, peak_deg, angle_deg):
    # I(theta) = mean + amplitude * cos(2*(theta - peak))
    return mean + amplitude * math.cos(
        math.radians(2.0 * (angle_deg - peak_deg))
    )


def generate_images():
    """Render the four angle frames as 16-bit GrayImages."""
    frames = []
    angle_list = (0.0, 45.0, 90.0, 135.0)
    cx, cy = WIDTH / 2.0, HEIGHT / 2.0
    for angle in angle_list:
        image = GrayImage(WIDTH, HEIGHT, BIT_DEPTH)
        for y in range(HEIGHT):
            for x in range(WIDTH):
                # Angle-independent ceramic glaze ripple.
                r = math.hypot(x - cx, y - cy)
                value = (
                    BACKGROUND
                    + GLAZE_AMPLITUDE * math.cos(r / 9.0)
                )
                if _in_box(x, y, SPOT):
                    value = _modulation(
                        SPOT["mean"], SPOT["amplitude"], SPOT["peak"], angle
                    )
                if _in_box(x, y, CLIP):
                    value = _modulation(
                        CLIP["mean"], CLIP["amplitude"], CLIP["peak"], angle
                    )
                    if angle == CLIP["clip_angle"]:
                        value = float(MAX_VALUE)
                if _in_box(x, y, MARKER):
                    value = MARKER["level"]
                image.set(x, y, min(MAX_VALUE, max(0, int(round(value)))))
        frames.append(image)
    parameters = {
        "width": WIDTH,
        "height": HEIGHT,
        "bit_depth": BIT_DEPTH,
        "angles": angle_list,
        "spot": SPOT,
        "marker": MARKER,
        "clip": CLIP,
        "background": BACKGROUND,
    }
    return SampleSet(frames, KNOWN_POINTS, parameters)


def write_sample_set(out_dir):
    """Write ``sample_000.png`` ... ``sample_135.png`` and return paths."""
    os.makedirs(out_dir, exist_ok=True)
    sample = generate_images()
    paths = []
    for angle, image in zip(sample.parameters["angles"], sample.images):
        path = os.path.join(out_dir, f"sample_{int(angle):03d}.png")
        write_png(path, image)
        paths.append(path)
    return paths, sample
