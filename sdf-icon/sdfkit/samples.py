"""Sample icon artwork drawn procedurally, with alpha coverage.

All samples are single-colour white with variable alpha, matching the
"monochrome indicator PNG" input contract.  Each one exercises a specific
SDF failure mode:

``ring``       a thin annulus with a transparent hole -> holes must survive.
``edge_bar``   a diagonal bar touching the canvas edge -> edge pixels must be
               treated as exterior, not as a wall.
``two_blobs``  two separate 3x3-ish squares close together -> separate
               components with a narrow exterior channel.
"""

from .pngcodec import Image


def _blank(width, height):
    return Image(width, height, bytearray(width * height * 4))


def _put(image, x, y, alpha):
    if 0 <= x < image.width and 0 <= y < image.height:
        o = (y * image.width + x) * 4
        a = min(255, max(0, int(alpha)))
        image.pixels[o:o + 4] = bytes((255, 255, 255, a))


def _coverage_box(image, x0, y0, x1, y1):
    """Fill [x0, x1) x [y0, y1) with anti-aliased box coverage."""
    for y in range(max(0, int(y0) - 1), min(image.height, int(y1) + 2)):
        for x in range(max(0, int(x0) - 1), min(image.width, int(x1) + 2)):
            cx0, cx1 = max(x, x0), min(x + 1, x1)
            cy0, cy1 = max(y, y0), min(y + 1, y1)
            cover = max(0.0, cx1 - cx0) * max(0.0, cy1 - cy0)
            if cover > 0:
                _put(image, x, y, cover * 255)


def _coverage_disc(image, cx, cy, r):
    """Fill a disc of radius ``r`` with 4x4 anti-aliased coverage."""
    for y in range(max(0, int(cy - r) - 1), min(image.height, int(cy + r) + 2)):
        for x in range(max(0, int(cx - r) - 1), min(image.width, int(cx + r) + 2)):
            hits = 0
            for j in range(4):
                for i in range(4):
                    px = x + (i + 0.5) / 4
                    py = y + (j + 0.5) / 4
                    if (px - cx) ** 2 + (py - cy) ** 2 <= r * r:
                        hits += 1
            if hits:
                _put(image, x, y, hits / 16.0 * 255)


def _coverage_capsule(image, ax, ay, bx, by, r):
    """Capsule (thick line) with 4x4 anti-aliased coverage."""
    x0 = int(min(ax, bx) - r) - 2
    x1 = int(max(ax, bx) + r) + 2
    y0 = int(min(ay, by) - r) - 2
    y1 = int(max(ay, by) + r) + 2
    for y in range(max(0, y0), min(image.height, y1)):
        for x in range(max(0, x0), min(image.width, x1)):
            hits = 0
            for j in range(4):
                for i in range(4):
                    px = x + (i + 0.5) / 4
                    py = y + (j + 0.5) / 4
                    # distance to segment
                    vx, vy = bx - ax, by - ay
                    wx, wy = px - ax, py - ay
                    L2 = vx * vx + vy * vy
                    t = 0.0 if L2 == 0 else max(0.0, min(1.0, (wx * vx + wy * vy) / L2))
                    qx, qy = ax + t * vx, ay + t * vy
                    if (px - qx) ** 2 + (py - qy) ** 2 <= r * r:
                        hits += 1
            if hits:
                _put(image, x, y, hits / 16.0 * 255)


def make_ring(size=25, radius=9.0, thickness=2.0):
    """Annulus: thin ring with a transparent centre.  25px is sample-scale."""
    img = _blank(size, size)
    c = size / 2.0
    _coverage_disc(img, c, c, radius + thickness / 2)
    # Cut the hole by recomputing coverage from an annular predicate.
    inner = radius - thickness / 2
    for y in range(size):
        for x in range(size):
            hits = 0
            for j in range(4):
                for i in range(4):
                    px = x + (i + 0.5) / 4
                    py = y + (j + 0.5) / 4
                    d = ((px - c) ** 2 + (py - c) ** 2) ** 0.5
                    if inner <= d <= radius + thickness / 2:
                        hits += 1
            _put(img, x, y, hits / 16.0 * 255)
    return img


def make_edge_bar(size=24, thickness=4.0):
    """Diagonal bar that runs into the bottom-left corner and canvas edge."""
    img = _blank(size, size)
    _coverage_capsule(img, -6.0, size + 6.0, size - 6.0, 6.0, thickness / 2)
    return img


def make_two_blobs(size=24, gap=1, side=5):
    """Two small separated squares with a one-pixel exterior channel."""
    img = _blank(size, size)
    total = side * 2 + gap
    x0 = (size - total) // 2
    y0 = (size - side) // 2
    _coverage_box(img, x0, y0, x0 + side, y0 + side)
    _coverage_box(img, x0 + side + gap, y0, x0 + side + gap + side, y0 + side)
    return img


def make_empty(size=24):
    return _blank(size, size)


def make_solid(size=24):
    img = _blank(size, size)
    _coverage_box(img, 0, 0, size, size)
    return img


SAMPLES = {
    "ring": make_ring,
    "edge_bar": make_edge_bar,
    "two_blobs": make_two_blobs,
    "empty": make_empty,
    "solid": make_solid,
}
