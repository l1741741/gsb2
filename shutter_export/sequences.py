"""Numbered RGBA PNG sequence discovery and lossless-ish I/O."""

from __future__ import annotations

import re
from pathlib import Path

import numpy as np
from PIL import Image

_NATURAL_PART = re.compile(r"(\d+)")


def natural_sort_key(path: Path) -> list[object]:
    """Sort ``frame_2.png`` before ``frame_10.png``."""
    parts = _NATURAL_PART.split(path.name)
    key: list[object] = []
    for part in parts:
        if part.isdigit():
            key.append((0, int(part)))
        else:
            key.append((1, part.lower()))
    return key


def discover_pngs(input_dir: str | Path, pattern: str = "*.png") -> list[Path]:
    """Return sorted PNG paths in ``input_dir`` matching ``pattern``.

    The default pattern is ``*.png``; pass e.g. ``frame_*.png`` to narrow it.
    Matching is case-insensitive on the extension.
    """
    directory = Path(input_dir)
    if not directory.is_dir():
        raise FileNotFoundError(f"input directory does not exist: {directory}")
    paths = [
        p
        for p in directory.glob(pattern)
        if p.is_file() and p.suffix.lower() == ".png"
    ]
    if not paths:
        raise FileNotFoundError(
            f"no PNG files matching {pattern!r} in {directory}"
        )
    return sorted(paths, key=natural_sort_key)


def load_rgba_sequence(paths: list[Path]) -> tuple[list[np.ndarray], tuple[int, int]]:
    """Load all PNGs as uint8 RGBA arrays; enforce identical dimensions."""
    frames: list[np.ndarray] = []
    size: tuple[int, int] | None = None  # (width, height)
    for path in paths:
        with Image.open(path) as image:
            rgba = image.convert("RGBA")
            arr = np.asarray(rgba, dtype=np.uint8)
        if arr.ndim != 3 or arr.shape[2] != 4:  # pragma: no cover
            raise ValueError(f"{path}: expected an RGBA image")
        frame_size = (arr.shape[1], arr.shape[0])
        if size is None:
            size = frame_size
        elif frame_size != size:
            raise ValueError(
                f"{path}: size {frame_size[0]}x{frame_size[1]} differs from "
                f"first frame {size[0]}x{size[1]}; all frames must be identical"
            )
        frames.append(arr)
    assert size is not None
    return frames, size


def save_rgba_png(path: str | Path, rgba: np.ndarray) -> Path:
    """Write a uint8 HxWx4 RGBA array as a PNG (lossless)."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    arr = np.asarray(rgba, dtype=np.uint8)
    if arr.ndim != 3 or arr.shape[2] != 4:
        raise ValueError("save_rgba_png requires an HxWx4 uint8 array")
    Image.fromarray(arr, mode="RGBA").save(path, format="PNG")
    return path


def save_rgb_png(path: str | Path, rgb: np.ndarray) -> Path:
    """Write a uint8 HxWx3 RGB array as a PNG."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    arr = np.asarray(rgb, dtype=np.uint8)
    if arr.ndim != 3 or arr.shape[2] != 3:
        raise ValueError("save_rgb_png requires an HxWx3 uint8 array")
    Image.fromarray(arr, mode="RGB").save(path, format="PNG")
    return path
