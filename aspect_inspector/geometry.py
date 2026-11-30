"""Display-geometry helpers.

All analysis runs on *coded* frames (ffmpeg is told not to auto-rotate), so
rotation and non-square pixels have to be applied explicitly when reporting
boundaries.  Everything the report emits is expressed in final display
coordinates, including display-normalized fractions (0..1) that are invariant
under scaling.

Coordinate conventions
----------------------
* Coded coordinates: origin top-left of the coded frame, x right, y down,
  width ``cw`` / height ``ch``.
* A pixel's aspect ratio is ``sar`` (storage width of a pixel / storage
  height), so a coded rectangle ``(x0, y0, w, h)`` covers a display area of
  ``w * sar`` by ``h`` (in arbitrary display units).
* Rotation is applied *after* SAR correction, about the frame centre, using
  the mathematical convention (counter-clockwise positive).  ffmpeg's
  ``rotate=PI/2`` and display-matrix side data both use this convention,
  while the legacy QuickTime ``rotation`` tag stores the negative of it.
"""

from __future__ import annotations

from dataclasses import dataclass
from math import cos, isclose, sin
from typing import Iterable, List, Sequence, Tuple


@dataclass(frozen=True)
class Rect:
    """Axis-aligned rectangle.

    ``x0``/``y0`` are absolute display-pixel coordinates on the rotated,
    SAR-corrected canvas; ``norm_*`` are fractions of that canvas.
    """

    x0: float
    y0: float
    x1: float
    y1: float
    disp_w: float
    disp_h: float

    @property
    def width(self) -> float:
        return self.x1 - self.x0

    @property
    def height(self) -> float:
        return self.y1 - self.y0

    @property
    def aspect(self) -> float:
        return self.width / self.height if self.height > 0 else float("nan")

    @property
    def norm_x0(self) -> float:
        return self.x0 / self.disp_w if self.disp_w else 0.0

    @property
    def norm_y0(self) -> float:
        return self.y0 / self.disp_h if self.disp_h else 0.0

    @property
    def norm_x1(self) -> float:
        return self.x1 / self.disp_w if self.disp_w else 0.0

    @property
    def norm_y1(self) -> float:
        return self.y1 / self.disp_h if self.disp_h else 0.0

    @property
    def norm(self) -> Tuple[float, float, float, float]:
        return (self.norm_x0, self.norm_y0, self.norm_x1, self.norm_y1)

    def to_dict(self) -> dict:
        return {
            "x": round(self.x0, 2),
            "y": round(self.y0, 2),
            "width": round(self.width, 2),
            "height": round(self.height, 2),
            "canvas_width": round(self.disp_w, 2),
            "canvas_height": round(self.disp_h, 2),
            "norm": [
                round(self.norm_x0, 5),
                round(self.norm_y0, 5),
                round(self.norm_x1, 5),
                round(self.norm_y1, 5),
            ],
            "aspect": round(self.aspect, 4) if self.height > 0 else None,
        }


def display_canvas_size(coded_w: int, coded_h: int, sar: float, rotation: int) -> Tuple[float, float]:
    """Canvas size (display units) after SAR correction and rotation."""
    base_w, base_h = coded_w * sar, coded_h
    if rotation % 180 == 90:
        return base_h, base_w
    return base_w, base_h


def coded_rect_to_display(
    rect: Tuple[int, int, int, int],
    coded_w: int,
    coded_h: int,
    sar: float,
    rotation: int,
) -> Rect:
    """Map a coded-pixel rectangle ``(x0, y0, x1, y1)`` to a display rect.

    The four corners are transformed in a single canonical frame:
    normalize about the coded centre, apply SAR scaling, rotate CCW, then
    re-denormalize onto the (possibly swapped) display canvas.
    """
    x0, y0, x1, y1 = rect
    theta = _canonical_rotation(rotation)
    rad = _to_radians(theta)
    c, s = cos(rad), sin(rad)
    swapped = theta % 180 == 90
    disp_w, disp_h = display_canvas_size(coded_w, coded_h, sar, rotation)
    hx, hy = (coded_w * sar) / 2.0, coded_h / 2.0

    points: List[Tuple[float, float]] = []
    for px, py in ((x0, y0), (x1, y0), (x1, y1), (x0, y1)):
        qx, qy = px * sar - hx, py - hy
        rx, ry = qx * c - qy * s, qx * s + qy * c
        points.append((rx + disp_w / 2.0, ry + disp_h / 2.0))

    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    return Rect(min(xs), min(ys), max(xs), max(ys), disp_w, disp_h)


def display_point_to_coded(
    dx: float,
    dy: float,
    coded_w: int,
    coded_h: int,
    sar: float,
    rotation: int,
) -> Tuple[float, float]:
    """Inverse of :func:`coded_rect_to_display` for a single point.

    Used when overlaying the reported display-space boundary back onto a
    frame for evidence screenshots.
    """
    theta = _canonical_rotation(rotation)
    rad = _to_radians(_canonical_rotation(-theta))  # invert the rotation
    c, s = cos(rad), sin(rad)
    disp_w, disp_h = display_canvas_size(coded_w, coded_h, sar, rotation)
    hx, hy = (coded_w * sar) / 2.0, coded_h / 2.0

    qx, qy = dx - disp_w / 2.0, dy - disp_h / 2.0
    rx, ry = qx * c - qy * s, qx * s + qy * c
    return (rx + hx) / sar, ry + hy


def display_rect_to_coded_box(
    rect: Rect, coded_w: int, coded_h: int, sar: float, rotation: int
) -> Tuple[int, int, int, int]:
    """Convert a display :class:`Rect` back to a coded-pixel bounding box."""
    corners = [(rect.x0, rect.y0), (rect.x1, rect.y0), (rect.x1, rect.y1), (rect.x0, rect.y1)]
    pts = [display_point_to_coded(x, y, coded_w, coded_h, sar, rotation) for x, y in corners]
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    return (
        max(0, int(min(xs) + 0.5)),
        max(0, int(min(ys) + 0.5)),
        min(coded_w, int(max(xs) + 0.5)),
        min(coded_h, int(max(ys) + 0.5)),
    )


def normalized_box(
    rect: Tuple[int, int, int, int], coded_w: int, coded_h: int, sar: float, rotation: int
) -> Tuple[float, float, float, float]:
    """Display-normalized content box ``(nx0, ny0, nx1, ny1)``.

    Fractions of the *display* canvas, so two files with different coded
    resolutions / SAR / rotation can be compared directly.
    """
    return coded_rect_to_display(rect, coded_w, coded_h, sar, rotation).norm  # type: ignore[attr-defined]


def rects_match(a: Sequence[float], b: Sequence[float], tol: float) -> bool:
    """True when two display-normalized boxes agree within ``tol``."""
    return all(isclose(x, y, abs_tol=tol) for x, y in zip(a, b))


def union_boxes(boxes: Iterable[Sequence[float]]) -> Sequence[float]:
    boxes = list(boxes)
    if not boxes:
        raise ValueError("union_boxes needs at least one box")
    return (
        min(b[0] for b in boxes),
        min(b[1] for b in boxes),
        max(b[2] for b in boxes),
        max(b[3] for b in boxes),
    )


def _canonical_rotation(rotation: int) -> int:
    r = int(round(rotation)) % 360
    if r not in (0, 90, 180, 270):
        raise ValueError(f"unsupported rotation {rotation}; only 0/90/180/270 supported")
    return r


def _to_radians(theta: int) -> float:
    # Exact values avoid tiny floating-point drift on quarter turns.
    return {0: 0.0, 90: 1.5707963267948966, 180: 3.141592653589793, 270: 4.71238898038469}[theta]
