"""Annotation masks: paper, calibration (show-through only) and protect areas.

A region is either a rectangle ``[x0, y0, x1, y1]`` or a polygon
``[[x, y], [x, y], [x, y], ...]`` (at least three vertices, even-odd fill).

Masks are flat ``bytearray(width * height)`` with 1 = inside.  All annotation
coordinates are in the front image's pixel space; a separate back annotation
set may use the back image's pixel space.
"""

from __future__ import annotations

import json
from pathlib import Path


class MaskError(ValueError):
    """Raised for malformed annotations."""


def parse_region(item, label="region"):
    """Return ``("rect", (x0, y0, x1, y1))`` or ``("polygon", [(x, y), ...])``."""
    if isinstance(item, (list, tuple)):
        if len(item) == 4 and all(isinstance(v, (int, float)) for v in item):
            x0, y0, x1, y1 = (float(v) for v in item)
            if x1 < x0:
                x0, x1 = x1, x0
            if y1 < y0:
                y0, y1 = y1, y0
            return "rect", (x0, y0, x1, y1)
        points = []
        for vertex in item:
            if (
                not isinstance(vertex, (list, tuple))
                or len(vertex) != 2
                or not all(isinstance(v, (int, float)) for v in vertex)
            ):
                raise MaskError(
                    "%s 需要 [x0,y0,x1,y1] 或 [[x,y], ...] 形式的区域" % label
                )
            points.append((float(vertex[0]), float(vertex[1])))
        if len(points) < 3:
            raise MaskError("%s 的多边形至少需要 3 个顶点" % label)
        return "polygon", points
    raise MaskError(
        "%s 需要 [x0,y0,x1,y1] 或 [[x,y], ...] 形式的区域" % label
    )


def parse_regions(raw, label):
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise MaskError("%s 必须是一个列表" % label)
    return [parse_region(item, "%s[%d]" % (label, i)) for i, item in
            enumerate(raw)]


def rasterize_polygon(width, height, points):
    """Even-odd polygon fill; sets pixels whose centre lies inside."""
    mask = bytearray(width * height)
    n = len(points)
    ys = [p[1] for p in points]
    y_min = max(0, int(min(ys) - 0.5))
    y_max = min(height - 1, int(max(ys) + 0.5) + 1)
    for y in range(y_min, y_max + 1):
        yc = y + 0.5
        crossings = []
        for i in range(n):
            x0, y0 = points[i]
            x1, y1 = points[(i + 1) % n]
            if y0 == y1:
                continue
            if (y0 <= yc < y1) or (y1 <= yc < y0):
                crossings.append(x0 + (yc - y0) / (y1 - y0) * (x1 - x0))
        crossings.sort()
        row = y * width
        for i in range(0, len(crossings) - 1, 2):
            for x in range(max(0, int(crossings[i] + 0.5)),
                           min(width, int(crossings[i + 1] + 0.5))):
                mask[row + x] = 1
    return mask


def rasterize_rect(width, height, rect):
    x0, y0, x1, y1 = rect
    mask = bytearray(width * height)
    for y in range(max(0, int(y0 + 0.5)), min(height, int(y1 + 0.5))):
        row = y * width
        for x in range(max(0, int(x0 + 0.5)), min(width, int(x1 + 0.5))):
            mask[row + x] = 1
    return mask


def build_mask(width, height, regions):
    """Rasterize regions (rects and polygons) into one mask."""
    mask = bytearray(width * height)
    for kind, shape in regions:
        if kind == "rect":
            piece = rasterize_rect(width, height, shape)
        else:
            piece = rasterize_polygon(width, height, shape)
        for i, flag in enumerate(piece):
            if flag:
                mask[i] = 1
    return mask


def dilate(mask, width, height, radius):
    """Square dilation by ``radius`` pixels (Chebyshev distance)."""
    radius = int(radius)
    if radius <= 0:
        return bytearray(mask)
    out = bytearray(width * height)
    for y in range(height):
        row = y * width
        for x in range(width):
            if not mask[row + x]:
                continue
            for yy in range(max(0, y - radius), min(height, y + radius + 1)):
                base = yy * width
                for xx in range(max(0, x - radius), min(width, x + radius + 1)):
                    out[base + xx] = 1
    return out


class Annotations:
    """One annotation set belonging to one image side."""

    __slots__ = ("paper", "calibrate", "protect")

    def __init__(self, paper=None, calibrate=None, protect=None):
        self.paper = list(paper or [])
        self.calibrate = list(calibrate or [])
        self.protect = list(protect or [])

    def mask(self, kind, width, height):
        regions = getattr(self, kind)
        return build_mask(width, height, regions)


def parse_annotations(data, side="front"):
    if data is None:
        return Annotations()
    if not isinstance(data, dict):
        raise MaskError("%s 标注必须是对象" % side)
    return Annotations(
        paper=parse_regions(data.get("paper"), "%s.paper" % side),
        calibrate=parse_regions(data.get("calibrate"), "%s.calibrate" % side),
        protect=parse_regions(data.get("protect"), "%s.protect" % side),
    )


def load_annotations(path):
    path = Path(path)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise MaskError("无法读取标注文件 %s: %s" % (path, exc)) from exc
    except json.JSONDecodeError as exc:
        raise MaskError("标注文件 %s 不是合法 JSON: %s" % (path, exc)) from exc
    if not isinstance(data, dict):
        raise MaskError("标注文件顶层必须是对象")
    return (
        data,
        parse_annotations(data.get("front"), "front"),
        parse_annotations(data.get("back"), "back"),
    )
