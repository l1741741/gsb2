"""Geometry for mip levels, tile grids, overlap, and manifest records.

Coordinate systems
------------------
* **Source coordinates** are pixels of the original image, origin top-left,
  ``x`` growing right and ``y`` growing down.
* **Level coordinates** are pixels of the downsampled level image.  Level
  ``n`` has width ``ceil(W / 2**n)`` and height ``ceil(H / 2**n)`` (repeated
  halving, clamped by ceiling).  Its continuous mapping to the source is
  ``x_src = x_level * W / level_width`` and likewise for ``y``.
* Every level and tile carries an explicit ``origin`` (always ``(0, 0)`` at
  the level, and the top-left of the tile's *file* rectangle in level
  coordinates), so a reader never has to infer coordinates from the file
  name.

Tile files hold both the **content** rectangle and a configurable **overlap**
margin.  The overlap is clipped to the level image: a tile never invents
pixels outside the level's real extent.
"""

from __future__ import annotations

import math


def level_dimensions(width, height, index):
    shift = index
    return max(1, math.ceil(width / (1 << shift))), max(1, math.ceil(height / (1 << shift)))


def level_count(width, height, tile_size):
    """Number of levels, 0..N, until the whole image fits in one tile."""
    index = 0
    while max(level_dimensions(width, height, index)) > tile_size:
        index += 1
    return index + 1


def rect(x, y, width, height):
    return {"x": x, "y": y, "width": width, "height": height}


def intersects(a, b):
    return (
        a["x"] < b["x"] + b["width"]
        and b["x"] < a["x"] + a["width"]
        and a["y"] < b["y"] + b["height"]
        and b["y"] < a["y"] + a["height"]
    )


def clamp_source_rect(width, height, x, y, w, h):
    """Clip a source-coordinate rectangle to the image.

    Returns ``None`` when the rectangle is entirely outside the image.
    """
    x0 = max(0, x)
    y0 = max(0, y)
    x1 = min(width, x + w)
    y1 = min(height, y + h)
    if x0 >= x1 or y0 >= y1:
        return None
    return rect(x0, y0, x1 - x0, y1 - y0)


def source_rect_to_level(width, height, level_width, level_height, source_rect):
    """Map a source rectangle to the level whose pixels it covers.

    Uses the continuous scale so the mapping is exact at level 0 and never
    loses a column/row at odd sizes.
    """
    sx = level_width / width
    sy = level_height / height
    x0 = int(math.floor(source_rect["x"] * sx))
    y0 = int(math.floor(source_rect["y"] * sy))
    x1 = int(math.ceil((source_rect["x"] + source_rect["width"]) * sx))
    y1 = int(math.ceil((source_rect["y"] + source_rect["height"]) * sy))
    x0 = max(0, min(level_width, x0))
    y0 = max(0, min(level_height, y0))
    x1 = max(0, min(level_width, x1))
    y1 = max(0, min(level_height, y1))
    if x0 >= x1 or y0 >= y1:
        return None
    return rect(x0, y0, x1 - x0, y1 - y0)


class LevelLayout:
    """Geometry for one level: dimensions, grid, tile rectangles."""

    def __init__(self, index, width, height, tile_size, overlap):
        if tile_size < 1:
            raise ValueError("tile_size must be >= 1")
        if overlap < 0:
            raise ValueError("overlap must be >= 0")
        if overlap > tile_size:
            raise ValueError("overlap must not exceed tile_size")
        self.index = index
        self.width = width
        self.height = height
        self.tile_size = tile_size
        self.overlap = overlap
        self.columns = math.ceil(width / tile_size)
        self.rows = math.ceil(height / tile_size)
        self.scale = 1.0 / (1 << index)

    def content_rect(self, column, row):
        x0 = column * self.tile_size
        y0 = row * self.tile_size
        return rect(
            x0,
            y0,
            min(self.tile_size, self.width - x0),
            min(self.tile_size, self.height - y0),
        )

    def file_rect(self, column, row):
        """Content plus overlap, clipped to the real level extent."""
        content = self.content_rect(column, row)
        x0 = max(0, content["x"] - self.overlap)
        y0 = max(0, content["y"] - self.overlap)
        x1 = min(self.width, content["x"] + content["width"] + self.overlap)
        y1 = min(self.height, content["y"] + content["height"] + self.overlap)
        return rect(x0, y0, x1 - x0, y1 - y0)

    def tile_margins(self, column, row):
        content = self.content_rect(column, row)
        file_r = self.file_rect(column, row)
        return {
            "left": content["x"] - file_r["x"],
            "top": content["y"] - file_r["y"],
            "right": (file_r["x"] + file_r["width"]) - (content["x"] + content["width"]),
            "bottom": (file_r["y"] + file_r["height"]) -
            (content["y"] + content["height"]),
        }

    def tile_name(self, column, row):
        return f"L{self.index}/{row}_{column}.png"

    def tile_records(self):
        records = []
        for row in range(self.rows):
            for column in range(self.columns):
                content = self.content_rect(column, row)
                file_r = self.file_rect(column, row)
                records.append(
                    {
                        "column": column,
                        "row": row,
                        "path": self.tile_name(column, row),
                        "origin": {"x": file_r["x"], "y": file_r["y"]},
                        "file_rect": dict(file_r),
                        "content_rect": dict(content),
                        "overlap_margins": self.tile_margins(column, row),
                    }
                )
        return records

    def to_json(self):
        return {
            "index": self.index,
            "width": self.width,
            "height": self.height,
            "scale": self.scale,
            "columns": self.columns,
            "rows": self.rows,
            "origin": {"x": 0, "y": 0},
            "tile_size": self.tile_size,
            "overlap": self.overlap,
            "tiles": self.tile_records(),
        }

    def tiles_for_level_rect(self, query):
        """Tile records whose *content* rectangle intersects ``query``."""
        if query is None:
            return []
        return [
            record
            for record in self.tile_records()
            if intersects(record["content_rect"], query)
        ]

    def tiles_for_source_rect(self, source_width, source_height, query):
        """Look up tiles from a source-coordinate rectangle.

        A rectangle completely outside the source image yields ``[]``; a
        rectangle crossing the boundary is clipped to the real extent.
        """
        clipped = clamp_source_rect(
            source_width, source_height, query["x"], query["y"], query["width"], query["height"]
        )
        if clipped is None:
            return []
        level_query = source_rect_to_level(
            source_width, source_height, self.width, self.height, clipped
        )
        return self.tiles_for_level_rect(level_query)


def build_layouts(width, height, tile_size, overlap):
    count = level_count(width, height, tile_size)
    layouts = []
    for index in range(count):
        lw, lh = level_dimensions(width, height, index)
        layouts.append(LevelLayout(index, lw, lh, tile_size, overlap))
    return layouts
