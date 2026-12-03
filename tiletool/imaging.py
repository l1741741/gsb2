"""Alpha-correct, separable area-average downsampling.

The invariant this module exists to guarantee:

    resample_region(image, level_w, level_h, x, y, w, h)
        == crop(resample_region(image, level_w, level_h, 0, 0, level_w, level_h), x, y, w, h)

bit-for-bit.  Both calls use the same per-destination-pixel source weights
(the global geometry depends only on ``image.width/level_w`` and
``image.height/level_h``) and accumulate in the same order, so a tile built
in isolation is identical to the same tile cut from a whole finished level.
That is what keeps a diagonal stroke looking the same across a tile seam.

Filtering is a separable exact-area (box) average: destination pixel ``d``
covers source interval ``[d*s, (d+1)*s)``; every touched source pixel
contributes by overlap length, normalised so weights sum to one.  The final
destination interval ends exactly on the source edge, so a 7-px-wide source
halved to 4 px still covers all 7 columns (no dropped column for odd sizes).

Colour is accumulated *premultiplied by alpha*.  A fully transparent pixel
therefore contributes exactly zero RGB regardless of whatever colour an
encoder left in its channels, so residual RGB under transparent pixels can
never tint the edge of a semi-transparent brush stroke.  Straight RGB is
recovered afterwards; pixels whose filtered alpha is below ``ALPHA_CUTOFF``
are stored as (0,0,0,0), with no residual colour of their own.
"""

from __future__ import annotations

import array
import math

from .pngio import Image

ALPHA_CUTOFF = 0.004

_WEIGHT_CACHE = {}


def _weights(src_len, dst_len):
    """Exact-area weights plus the source radius a destination pixel needs."""
    key = (src_len, dst_len)
    cached = _WEIGHT_CACHE.get(key)
    if cached is not None:
        return cached
    scale = src_len / dst_len
    result = []
    for d in range(dst_len):
        left = d * scale
        right = (d + 1) * scale
        lo = max(0, int(math.floor(left)))
        hi = min(src_len, int(math.ceil(right)))
        raw = []
        total = 0.0
        for j in range(lo, hi):
            overlap = min(right, j + 1) - max(left, j)
            if overlap > 0.0:
                raw.append((j, overlap))
                total += overlap
        if not raw:  # only reachable for a defenceless 1-px upscale
            nearest = min(src_len - 1, max(0, int(math.floor(left))))
            result.append(([(nearest, 1.0)], nearest, nearest))
        else:
            result.append(([(j, w / total) for j, w in raw], lo, hi - 1))
    _WEIGHT_CACHE[key] = result
    return result


def resample_region(image, dst_width, dst_height, x=0, y=0, width=None, height=None):
    """Resample ``image`` to ``dst_width`` x ``dst_height``.

    Returns an :class:`Image` for the destination rectangle
    ``(x, y, width, height)`` only.  Values are independent of the chosen
    rectangle; the rectangle merely selects which pixels are produced.
    """
    if width is None:
        width = dst_width - x
    if height is None:
        height = dst_height - y
    if dst_width < 1 or dst_height < 1:
        raise ValueError("destination dimensions must be positive")
    if x < 0 or y < 0 or width < 0 or height < 0:
        raise ValueError("region must be non-negative")
    if x + width > dst_width or y + height > dst_height:
        raise ValueError("region exceeds destination image")
    if width == 0 or height == 0:
        return _EmptyImage(image.bit_depth, image.has_alpha)

    taps_x = _weights(image.width, dst_width)
    taps_y = _weights(image.height, dst_height)
    source = image.pixels
    src_w = image.width
    maxval = image.maxval
    invmax = 1.0 / maxval

    horizontal_cache = {}

    def horizontal(src_y):
        row = horizontal_cache.get(src_y)
        if row is not None:
            return row
        row = [0.0] * (width * 4)
        base = src_y * src_w * 4
        for local_x in range(width):
            dx = x + local_x
            ar = ag = ab = aa = 0.0
            for sx, wgt in taps_x[dx][0]:
                b = base + sx * 4
                a = source[b + 3] * invmax
                if a:
                    ar += source[b] * invmax * a * wgt
                    ag += source[b + 1] * invmax * a * wgt
                    ab += source[b + 2] * invmax * a * wgt
                aa += a * wgt
            o = local_x * 4
            row[o] = ar
            row[o + 1] = ag
            row[o + 2] = ab
            row[o + 3] = aa
        horizontal_cache[src_y] = row
        return row

    out = array.array("H", bytes(width * height * 8))
    for local_y in range(height):
        dy = y + local_y
        taps = taps_y[dy][0]
        accumulate = [0.0] * (width * 4)
        for sy, wgt in taps:
            row = horizontal(sy)
            for k in range(width * 4):
                accumulate[k] += row[k] * wgt
        # Drop source rows that the next destination row no longer needs.
        if local_y + 1 < height:
            next_first = taps_y[y + local_y + 1][0][0][0]
            for key in [k for k in horizontal_cache if k < next_first]:
                del horizontal_cache[key]
        out_base = local_y * width * 4
        for local_x in range(width):
            o = local_x * 4
            a = accumulate[o + 3]
            t = out_base + o
            if a <= ALPHA_CUTOFF:
                continue  # buffer starts zeroed -> (0,0,0,0)
            out[t] = _clip(accumulate[o] / a * maxval, maxval)
            out[t + 1] = _clip(accumulate[o + 1] / a * maxval, maxval)
            out[t + 2] = _clip(accumulate[o + 2] / a * maxval, maxval)
            out[t + 3] = _clip(a * maxval, maxval)
    return Image(width, height, image.bit_depth, image.has_alpha, out)


class _EmptyImage:
    """Placeholder returned for a zero-sized region (never written to disk)."""

    width = 0
    height = 0

    def __init__(self, bit_depth, has_alpha):
        self.bit_depth = bit_depth
        self.has_alpha = has_alpha
        self.pixels = array.array("H")


def resample_level(image, level_width, level_height):
    return resample_region(image, level_width, level_height)


def _clip(value, maxval):
    if value <= 0.0:
        return 0
    if value >= maxval:
        return maxval
    return int(round(value))


def images_equal(a, b):
    """Exact pixel equality, including dimensions and channel order."""
    return (
        a.width == b.width
        and a.height == b.height
        and a.bit_depth == b.bit_depth
        and a.pixels == b.pixels
    )


def diff_summary(a, b):
    """Return a human-readable description of the first pixel difference."""
    if a.width != b.width or a.height != b.height:
        return f"size {a.width}x{a.height} != {b.width}x{b.height}"
    if a.bit_depth != b.bit_depth:
        return f"bit depth {a.bit_depth} != {b.bit_depth}"
    n = len(a.pixels)
    for i in range(n):
        if a.pixels[i] != b.pixels[i]:
            pixel = i // 4
            return (
                f"pixel ({pixel % a.width},{pixel // a.width}) "
                f"channel {i % 4}: {a.pixels[i]} != {b.pixels[i]}"
            )
    return "identical"
