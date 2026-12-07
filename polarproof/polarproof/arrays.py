"""Lightweight float plane / mask containers built on the standard library."""

from __future__ import annotations

import array

from .pngio import GrayImage


class FloatPlane:
    """A width x height plane of float values stored in a flat array."""

    __slots__ = ("width", "height", "values")

    def __init__(self, width, height, values=None):
        self.width = int(width)
        self.height = int(height)
        if values is None:
            self.values = array.array("d", [0.0]) * (width * height)
        else:
            if len(values) != width * height:
                raise ValueError("value count does not match dimensions")
            self.values = array.array("d", values)

    def index(self, x, y):
        return y * self.width + x

    def get(self, x, y):
        return self.values[self.index(x, y)]

    def set(self, x, y, value):
        self.values[self.index(x, y)] = value


class Mask:
    """A width x height boolean mask (1 = set), stored packed-free as bytes."""

    __slots__ = ("width", "height", "bits")

    def __init__(self, width, height, bits=None):
        self.width = int(width)
        self.height = int(height)
        if bits is None:
            self.bits = bytearray(width * height)
        else:
            if len(bits) != width * height:
                raise ValueError("mask count does not match dimensions")
            self.bits = bytearray(bits)

    def index(self, x, y):
        return y * self.width + x

    def get(self, x, y):
        return self.bits[self.index(x, y)] != 0

    def set(self, x, y, flag):
        self.bits[self.index(x, y)] = 1 if flag else 0

    def count(self):
        return sum(self.bits)


def mask_to_image(mask):
    """Render a mask as an 8-bit image (255 set / 0 unset)."""
    samples = array.array("B", (255 if b else 0 for b in mask.bits))
    return GrayImage(mask.width, mask.height, 8, samples)


def normalize_plane(plane, max_value):
    """Scale a float plane by 1/max_value, used for normalized intensity maps."""
    scaled = FloatPlane(plane.width, plane.height)
    scaled.values = array.array("d", (v / max_value for v in plane.values))
    return scaled


def plane_to_display_image(plane, bit_depth, lo=0.0, hi=1.0):
    """Map a normalized float plane linearly to an integer image.

    Values outside ``[lo, hi]`` are clamped so the display image never wraps.
    """
    max_value = (1 << bit_depth) - 1
    span = hi - lo
    if span <= 0:
        raise ValueError("display range must have positive width")
    samples = array.array(
        "B" if bit_depth == 8 else "H",
        (
            min(
                max_value,
                max(0, int(round((min(hi, max(lo, v)) - lo) / span * max_value))),
            )
            for v in plane.values
        ),
    )
    return GrayImage(plane.width, plane.height, bit_depth, samples)
