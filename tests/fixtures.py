"""Shared fixtures for the mural compositor tests."""

from __future__ import annotations

from pathlib import Path

from mural_composite.pngio import GrayImage, RGBImage, write_gray, write_rgb


def solid(width: int, height: int, colour: tuple[int, int, int]) -> RGBImage:
    return RGBImage(width, height, bytes(colour) * (width * height))


def paper(width: int, height: int, level: int = 210,
          grain: int = 0) -> RGBImage:
    """Flat paper with an optional deterministic 1-pixel grain."""
    data = bytearray()
    for y in range(height):
        for x in range(width):
            delta = grain if (x + 2 * y) % 5 == 0 else 0
            data.extend((level, level - delta, level))
    return RGBImage(width, height, bytes(data))


def diagonal_weave(width: int, height: int, level: int = 170,
                   period: int = 4, drop: int = 40) -> RGBImage:
    """A patch with a small diagonal weave, on darker paper than ``paper``."""
    data = bytearray()
    for y in range(height):
        for x in range(width):
            value = level - drop if (x + y) % period == 0 else level
            data.extend((value, value, value))
    return RGBImage(width, height, bytes(data))


def mask_from(width: int, height: int, values: list[int]) -> GrayImage:
    return GrayImage(width, height, bytes(values))


def rect_mask(width: int, height: int, x0: int, y0: int, x1: int, y1: int,
              value: int = 255, base: list[int] | None = None) -> GrayImage:
    data = bytearray(base if base is not None else [0] * (width * height))
    for y in range(y0, y1):
        for x in range(x0, x1):
            data[y * width + x] = value
    return GrayImage(width, height, bytes(data))


def write_inputs(directory: Path, base: RGBImage, patch: RGBImage,
                 mask: GrayImage) -> tuple[Path, Path, Path]:
    directory.mkdir(parents=True, exist_ok=True)
    base_path = directory / "base.png"
    patch_path = directory / "patch.png"
    mask_path = directory / "mask.png"
    write_rgb(base_path, base)
    write_rgb(patch_path, patch)
    write_gray(mask_path, mask)
    return base_path, patch_path, mask_path
