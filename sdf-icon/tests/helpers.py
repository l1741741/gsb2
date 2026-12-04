"""Shared helpers for the test suite (stdlib unittest only)."""

import math

from sdfkit.samples import (make_edge_bar, make_empty, make_ring, make_solid,
                            make_two_blobs)
from sdfkit.sdf import build_sdf


SAMPLES = {
    "ring": make_ring,
    "edge_bar": make_edge_bar,
    "two_blobs": make_two_blobs,
    "empty": make_empty,
    "solid": make_solid,
}


def sample(name):
    return SAMPLES[name]()


def contour_crossings(icon, zoom, horizontal_y=None, vertical_x=None, x_max=None):
    """Zero crossings of the sampled signed distance along a scanline.

    Returns positions in *canvas* coordinates, computed by linear
    interpolation between adjacent preview samples.  ``horizontal_y`` is a
    canvas y coordinate; ``vertical_x`` is a canvas x coordinate.
    """
    if horizontal_y is not None:
        positions = range(int(icon.width * zoom))
        def value(i):
            return icon.sample_distance((i + 0.5) / zoom, horizontal_y)
    else:
        positions = range(int(icon.height * zoom))
        def value(i):
            return icon.sample_distance(vertical_x, (i + 0.5) / zoom)

    values = [value(i) for i in positions]
    out = []
    prev = None
    for i, v in enumerate(values):
        cur = v >= 0
        if prev is not None and cur != prev:
            v0, v1 = values[i - 1], values[i]
            t = v0 / (v0 - v1) if v0 != v1 else 0.0
            out.append((i - 1 + t) / zoom)
        prev = cur
    return out


def build(name, distance_range=8, threshold=0.5):
    return build_sdf(sample(name), threshold=threshold,
                     distance_range=distance_range)


def interior_hole_ratio(image, threshold=127):
    """Fraction of pixels inside the artwork bbox-left region that are empty.

    Used for the ring: the central hole must be empty both in the source
    alpha and in the SDF reconstruction.
    """
    total = 0
    filled = 0
    for y in range(image.height):
        for x in range(image.width):
            a = image.pixels[(y * image.width + x) * 4 + 3]
            total += 1
            if a >= threshold:
                filled += 1
    return filled / total if total else 0.0
