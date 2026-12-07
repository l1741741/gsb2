"""Integer-pixel alignment and common-region extraction."""

from __future__ import annotations

from dataclasses import dataclass

from .arrays import FloatPlane, Mask
from .pngio import GrayImage


@dataclass(frozen=True)
class CommonRegion:
    """The overlap of all shifted inputs, expressed in image-0 coordinates."""

    x0: int
    y0: int
    width: int
    height: int

    @property
    def x1(self):
        return self.x0 + self.width

    @property
    def y1(self):
        return self.y0 + self.height


@dataclass
class AlignedStack:
    """Four aligned float planes plus per-pixel validity and location info."""

    images: list  # list[FloatPlane], length 4, common-region sized
    valid: Mask  # True where every angle has an in-bounds, unmasked sample
    region: CommonRegion
    shifts: list  # list[(dx, dy)] applied to each input
    bit_depth: int
    max_value: int


def parse_shifts(spec, count):
    """Parse a ``dx0:dy0,dx1:dy1,...`` shift spec into tuples.

    Missing entries default to ``(0, 0)``; a single ``""`` means no shifts.
    """
    shifts = [(0, 0)] * count
    if not spec:
        return shifts
    for i, part in enumerate(spec.split(",")):
        if i >= count:
            raise ValueError(f"too many shifts (expected {count})")
        pieces = part.split(":")
        if len(pieces) != 2:
            raise ValueError(
                f"shift {part!r} must look like dx:dy in integer pixels"
            )
        shifts[i] = (int(pieces[0]), int(pieces[1]))
    return shifts


def compute_common_region(images, shifts):
    """Intersect the shifted bounding boxes; return the box in image-0 space."""
    x0, y0 = 0, 0
    x1, y1 = images[0].width, images[0].height
    for image, (dx, dy) in zip(images, shifts):
        # Output pixel (ox, oy) samples this image at (ox-dx, oy-dy).
        lo_x = dx
        lo_y = dy
        hi_x = image.width + dx
        hi_y = image.height + dy
        x0 = max(x0, lo_x)
        y0 = max(y0, lo_y)
        x1 = min(x1, hi_x)
        y1 = min(y1, hi_y)
    if x1 <= x0 or y1 <= y0:
        raise ValueError(
            "inputs have no overlapping region after applying shifts "
            f"(intersection: x {x0}..{x1}, y {y0}..{y1})"
        )
    return CommonRegion(x0, y0, x1 - x0, y1 - y0)


def align_images(images, shifts, validity_masks=None):
    """Build an :class:`AlignedStack` over the common region.

    ``validity_masks`` optionally lists one :class:`Mask` per input, in each
    input's own coordinates. Pixels outside a mask are carried through as
    float data but flagged unreliable rather than dropped, so reference
    outputs remain viewable.
    """
    if len(images) != 4:
        raise ValueError("exactly four input images are required")
    widths = {im.width for im in images}
    heights = {im.height for im in images}
    if len(widths) != 1 or len(heights) != 1:
        raise ValueError("all four input images must have the same dimensions")
    bit_depths = {im.bit_depth for im in images}
    if len(bit_depths) != 1:
        raise ValueError(
            f"all four input images must share a bit depth, got {bit_depths}"
        )
    if validity_masks is not None and len(validity_masks) != 4:
        raise ValueError("validity masks must match the four input images")

    base: GrayImage = images[0]
    region = compute_common_region(images, shifts)
    planes = []

    # Phase 1: copy float samples for every frame over the common region.
    for image, (dx, dy) in zip(images, shifts):
        plane = FloatPlane(region.width, region.height)
        for oy in range(region.height):
            sy = region.y0 + oy - dy
            for ox in range(region.width):
                sx = region.x0 + ox - dx
                idx = plane.index(ox, oy)
                plane.values[idx] = float(image.samples[image.index(sx, sy)])
        planes.append(plane)

    # Phase 2: the valid mask requires all four frames unmasked at the point.
    valid = Mask(region.width, region.height)
    for oy in range(region.height):
        for ox in range(region.width):
            idx = valid.index(ox, oy)
            ok = 1
            for k, (dx, dy) in enumerate(shifts):
                if validity_masks is None:
                    break
                sx = region.x0 + ox - dx
                sy = region.y0 + oy - dy
                if not validity_masks[k].get(sx, sy):
                    ok = 0
                    break
            valid.bits[idx] = ok

    return AlignedStack(
        images=planes,
        valid=valid,
        region=region,
        shifts=list(shifts),
        bit_depth=base.bit_depth,
        max_value=base.max_value,
    )
