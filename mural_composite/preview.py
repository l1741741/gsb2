"""Selection overlay preview.

The preview makes it easy to judge coverage without opening the mask:

* every patch's selected pixels get a faint tint in its own colour;
* the actual selection outline is drawn solid in the same colour;
* the patch's clipped canvas intersection is drawn dashed;
* unchanged base pixels keep their original colour; the canvas border is
  yellow for orientation.

The tint is faint on purpose: it is meant to show where the repair lands
without hiding the texture underneath.
"""

from __future__ import annotations

from .fusion import PatchResult
from .pngio import RGBImage

PALETTE = (
    (255, 64, 64),
    (64, 160, 255),
    (255, 190, 40),
    (60, 220, 120),
    (220, 90, 255),
    (255, 130, 60),
    (90, 230, 230),
    (200, 200, 90),
)
TINT = 0.18
OUTLINE = (255, 255, 0)
NEIGHBOURS = ((1, 0), (-1, 0), (0, 1), (0, -1))


def build_overlay_preview(base: RGBImage,
                          layers: list[tuple[PatchResult, str]]) -> RGBImage:
    width, height = base.width, base.height
    pixels = bytearray(base.data)
    for order, (result, _label) in enumerate(layers):
        colour = PALETTE[order % len(PALETTE)]
        alpha = result.alpha.data
        for index, value in enumerate(alpha):
            if value == 0:
                continue
            weight = TINT * (value / 255.0)
            offset = index * 3
            for channel in range(3):
                pixels[offset + channel] = int(
                    pixels[offset + channel] * (1.0 - weight) + colour[channel] * weight
                    + 0.5)
            x = index % width
            y = index // width
            if _is_boundary(alpha, width, height, x, y):
                for channel in range(3):
                    pixels[offset + channel] = colour[channel]
        # Solid: the actual selection outline.  Dashed: the patch's clipped
        # canvas intersection, which may extend past the selection.
        _draw_box(pixels, width, height, colour,
                  result.stats.get("intersection"), dashed=True)
    _draw_box(pixels, width, height, OUTLINE, {
        "x": 0, "y": 0, "width": width, "height": height})
    return RGBImage(width, height, bytes(pixels))


def _is_boundary(alpha: bytes, width: int, height: int, x: int, y: int) -> bool:
    """True when this selected pixel touches an unselected pixel.

    Canvas borders are deliberately excluded: a patch clipped by the canvas
    has no real selection edge there, so no outline is drawn along the canvas
    border.
    """
    for dx, dy in NEIGHBOURS:
        nx, ny = x + dx, y + dy
        if nx < 0 or ny < 0 or nx >= width or ny >= height:
            continue
        if alpha[ny * width + nx] == 0:
            return True
    return False


def _draw_box(pixels: bytearray, width: int, height: int,
              colour: tuple[int, int, int], box: dict | None,
              dashed: bool = False) -> None:
    if not box or box.get("width", 0) <= 0 or box.get("height", 0) <= 0:
        return
    x0, y0 = box["x"], box["y"]
    x1, y1 = x0 + box["width"] - 1, y0 + box["height"] - 1
    for x in range(x0, x1 + 1):
        if dashed and x % 4 >= 2:
            continue
        _put(pixels, width, height, x, y0, colour)
        _put(pixels, width, height, x, y1, colour)
    for y in range(y0, y1 + 1):
        if dashed and y % 4 >= 2:
            continue
        _put(pixels, width, height, x0, y, colour)
        _put(pixels, width, height, x1, y, colour)


def _put(pixels: bytearray, width: int, height: int, x: int, y: int,
         colour: tuple[int, int, int]) -> None:
    if 0 <= x < width and 0 <= y < height:
        offset = (y * width + x) * 3
        pixels[offset:offset + 3] = bytes(colour)
