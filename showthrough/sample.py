"""Generate a small, deterministic duplex sample pair for trials and tests.

Three things happen on this page:

* ``calibrate``: show-through only (back text, no front ink).  It must get
  noticeably lighter.
* ``light-title``: light front ink sitting on top of dark back text, arranged
  to coincide.  It must be preserved and flagged uncertain.
* ``edge``: back ink near the back page's own edge; with the sample's small
  shift part of the front page maps past that edge.  That band must not change.

The front also carries dark line-work (kept by rule) and a seal enclosed in a
``protect`` polygon, plus a region with a per-region lightening cap.

Everything is produced from one fixed pseudo-random field, so regenerating the
sample yields byte-identical files.  Run::

    python3 -m showthrough.sample samples
"""

from __future__ import annotations

import json
import math
from pathlib import Path

from .geometry import apply_matrix, invert_matrix, sample_bilinear
from .pngio import PNGImage, write_png

# Sample page geometry and physics.
SHIFT_X = 6.0   # back page sits this far right in the front frame
SHIFT_Y = 4.0   # ... and this far down; the top-left band maps off the back
ROT_DEG = 0.4
GAIN = 0.22     # how strongly back ink reaches the front
PAPER = 0.965   # paper albedo, fraction of full scale
BACK_PAPER = 0.955
FRONT_DARK = 0.86   # dark line-work depth
FRONT_LIGHT = 0.36  # light title depth
BACK_INK = 0.78     # depth of back strokes


def _lcg(seed):
    state = seed & 0xFFFFFFFF

    def nxt():
        nonlocal state
        state = (1664525 * state + 1013904223) & 0xFFFFFFFF
        return state / 0xFFFFFFFF

    return nxt


def _texture(width, height, seed, amplitude):
    rnd = _lcg(seed)
    field = [0.0] * (width * height)
    for y in range(height):
        row = y * width
        for x in range(width):
            field[row + x] = (rnd() - 0.5) * amplitude
    return field


def _bar_field(width, height, box, gaps=3):
    """Text-like strokes: vertical bars with alternating gaps."""
    x0, y0, x1, y1 = box
    field = [0.0] * (width * height)
    bar_w = max(2, (x1 - x0) // (gaps * 4 + 3))
    for y in range(max(0, y0), min(height, y1)):
        row = y * width
        for x in range(max(0, x0), min(width, x1)):
            if (x - x0) // bar_w % 2 == 0:
                field[row + x] = 1.0
    return field


def _ring(width, height, cx, cy, radius, thickness):
    field = [0.0] * (width * height)
    r2_in = (radius - thickness) ** 2
    r2_out = radius ** 2
    for y in range(max(0, int(cy - radius)), min(height, int(cy + radius) + 1)):
        row = y * width
        for x in range(max(0, int(cx - radius)), min(width, int(cx + radius) + 1)):
            d2 = (x - cx) ** 2 + (y - cy) ** 2
            if r2_in <= d2 <= r2_out:
                field[row + x] = 1.0
    return field


def _box(width, height, box):
    x0, y0, x1, y1 = box
    field = [0.0] * (width * height)
    for y in range(max(0, y0), min(height, y1)):
        row = y * width
        for x in range(max(0, x0), min(width, x1)):
            field[row + x] = 1.0
    return field


def _fill(width, height, seed, base, additions):
    """Combine texture and ink fields into sample values."""
    rnd_field = _texture(width, height, seed, 0.006)
    values = [0.0] * (width * height)
    for i in range(width * height):
        values[i] = base + rnd_field[i]
    for field, depth in additions:
        for i, flag in enumerate(field):
            if flag:
                values[i] -= depth * flag
    return values


def _to_samples(values, bit_depth):
    top = 255 if bit_depth == 8 else 65535
    out = []
    for v in values:
        if v < 0.0:
            v = 0.0
        if v > 1.0:
            v = 1.0
        out.append(int(round(v * top)))
    return out


def _clamp(v):
    return 0.0 if v < 0.0 else 1.0 if v > 1.0 else v


def build(width=240, height=180, bit_depth=8):
    """Return ``(front, back, controls, annotations, truth)``."""
    # Known mapping: front = A * flip(back), flip = horizontal.
    theta = math.radians(ROT_DEG)
    scale = 1.0 + 0.3 / width
    a = scale * math.cos(theta)
    b = -scale * math.sin(theta)
    c = scale * math.sin(theta)
    d = scale * math.cos(theta)
    # Anchor so the back page lands SHIFT_X right / SHIFT_Y down of the front.
    tx = SHIFT_X - a * 0.0 - b * 0.0
    ty = SHIFT_Y - c * 0.0 - d * 0.0
    matrix = ((a, b, tx), (c, d, ty))

    def front_xy(bx, by):
        """Forward map: raw back pixel -> front position (with flip applied)."""
        qx, qy = width - 1 - bx, by
        return apply_matrix(matrix, qx, qy)

    # ---- back page: strokes placed by where they must appear on the front -.
    back_fields = []
    # A: show-through-only calibration band (front x 5%..55%, y 88%..95%).
    box_a = (int(width * 0.05), int(height * 0.88),
             int(width * 0.55), int(height * 0.95))
    # B: back text underneath the light front title.
    box_b = (int(width * 0.12), int(height * 0.06),
             int(width * 0.55), int(height * 0.11))
    # C: back text under the capped calibration patch.
    box_c = (int(width * 0.62), int(height * 0.05),
             int(width * 0.90), int(height * 0.14))

    def back_mask_from_front_boxes(boxes, gaps):
        field = [0.0] * (width * height)
        for by in range(height):
            row = by * width
            for bx in range(width):
                fx, fy = front_xy(bx, by)
                inside = False
                for x0, y0, x1, y1 in boxes:
                    if x0 <= fx < x1 and y0 <= fy < y1:
                        if (int(fx) - x0) % (gaps * 2) < gaps:
                            inside = True
                if inside:
                    field[row + bx] = 1.0
        return field

    back_fields.append(
        (back_mask_from_front_boxes([box_a, box_c], 3), BACK_INK)
    )
    back_fields.append(
        (back_mask_from_front_boxes([box_b], 4), BACK_INK * 0.9)
    )

    back_values = _fill(width, height, 0xBEEF, BACK_PAPER, back_fields)

    # ---- front page -------------------------------------------------------
    solid = _bar_field(
        width, height,
        (int(width * 0.12), int(height * 0.15),
         int(width * 0.42), int(height * 0.42)),
        gaps=4,
    )
    light = _bar_field(
        width, height,
        box_b,
        gaps=4,
    )
    seal = _ring(
        width, height,
        cx=width * 0.72, cy=height * 0.68,
        radius=max(8, width * 0.09), thickness=max(2, width * 0.012),
    )
    # A page-edge stroke inside the strip that maps past the back page: it
    # must survive untouched even though it is thin and dark.
    border = _box(width, height, (0, int(height * 0.10),
                                  max(2, int(width * 0.010)),
                                  int(height * 0.90)))
    front_values = _fill(
        width, height, 0xF00D, PAPER,
        [
            (solid, FRONT_DARK),
            (light, FRONT_LIGHT),
            (seal, FRONT_DARK * 0.8),
            (border, FRONT_DARK),
        ],
    )

    # Add the real show-through: sample the back image through the known map.
    inverse = invert_matrix(matrix)
    for y in range(height):
        row = y * width
        for x in range(width):
            qx, qy = apply_matrix(inverse, x, y)
            bx, by = width - 1 - qx, qy
            if not (0 <= bx <= width - 1 and 0 <= by <= height - 1):
                continue  # off the back page: no show-through available
            back_val = sample_bilinear(back_values, width, height, bx, by)
            front_values[row + x] -= GAIN * (BACK_PAPER - back_val)

    front_samples = _to_samples(front_values, bit_depth)
    back_samples = _to_samples(back_values, bit_depth)
    front = PNGImage(width, height, bit_depth, front_samples)
    back = PNGImage(width, height, bit_depth, back_samples)

    # ---- control points: four spread-out anchors, mapped exactly ----------
    anchors = [(0.15, 0.15), (0.85, 0.15), (0.85, 0.85), (0.15, 0.85)]
    controls = []
    for fx, fy in anchors:
        fpx, fpy = fx * (width - 1), fy * (height - 1)
        qx, qy = apply_matrix(inverse, fpx, fpy)
        bx, by = width - 1 - qx, qy
        controls.append([fpx, fpy, bx, by])

    def box(x0, y0, x1, y1):
        return [
            int(x0 * width), int(y0 * height),
            int(x1 * width), int(y1 * height),
        ]

    annotations = {
        "front": {
            "paper": [box(0.62, 0.30, 0.90, 0.44)],
            "calibrate": [box(0.05, 0.88, 0.55, 0.95),
                          box(0.62, 0.05, 0.90, 0.14)],
            "protect": [box(0.62, 0.56, 0.82, 0.80)],
        },
        "back": {
            "paper": [box(0.15, 0.62, 0.35, 0.78)],
        },
        "caps": {
            "regions": [
                {"region": box(0.62, 0.05, 0.90, 0.14), "max_delta": 18},
            ],
            "default_max_delta": 255,
        },
    }

    truth = {
        "flip": "horizontal",
        "matrix": matrix,
        "gain": GAIN,
        "width": width,
        "height": height,
        "bit_depth": bit_depth,
        "calibrate_boxes": [box_a, box_c],
        "light_title_box": box_b,
        "light_ink_mask": light,
        "solid_ink_mask": solid,
        "seal_mask": seal,
        "border_mask": border,
        "seal_box": box(0.62, 0.56, 0.82, 0.80),
        "uncovered_columns": list(range(int(math.ceil(SHIFT_X)))),
        "edge_bar_front": [int(width * 0.005), int(width * 0.02)],
    }
    return front, back, controls, annotations, truth


def write_sample(out_dir, width=240, height=180, bit_depth=8):
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    front, back, controls, annotations, truth = build(
        width=width, height=height, bit_depth=bit_depth
    )
    front_path = write_png(out / "front.png", front)
    back_path = write_png(out / "back.png", back)
    (out / "controls.json").write_text(
        json.dumps(controls, indent=2), encoding="utf-8"
    )
    (out / "annotations.json").write_text(
        json.dumps(annotations, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    (out / "truth.json").write_text(
        json.dumps(
            {
                "flip": truth["flip"],
                "gain": truth["gain"],
                "width": width,
                "height": height,
                "bit_depth": bit_depth,
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    return {
        "front": front_path,
        "back": back_path,
        "controls": out / "controls.json",
        "annotations": out / "annotations.json",
        "truth": truth,
    }


if __name__ == "__main__":
    import sys

    target = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("samples")
    info = write_sample(target)
    print("sample written to %s" % target)
    print("  front: %s" % info["front"])
    print("  back:  %s" % info["back"])
