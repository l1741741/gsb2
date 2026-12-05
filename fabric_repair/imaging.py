"""PNG / 遮罩读写与坐标框解析。

只依赖 NumPy 与 Pillow；所有图像内部统一为 ``uint8`` RGB 或布尔遮罩。
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Iterable

import numpy as np
from PIL import Image


@dataclass(frozen=True)
class Box:
    """图像坐标矩形，约定 x 为水平列方向、y 为垂直行方向，单位像素。"""

    x: int
    y: int
    w: int
    h: int

    def as_tuple(self) -> tuple[int, int, int, int]:
        return (self.x, self.y, self.w, self.h)

    def to_json(self) -> list[int]:
        return [self.x, self.y, self.w, self.h]

    @property
    def x1(self) -> int:
        return self.x + self.w

    @property
    def y1(self) -> int:
        return self.y + self.h

    def contains(self, x: int, y: int) -> bool:
        return self.x <= x < self.x1 and self.y <= y < self.y1


def parse_box(text: str) -> Box:
    """解析 ``x,y,w,h`` 形式的参考框。"""
    parts = [p.strip() for p in text.replace(";", ",").split(",") if p.strip() != ""]
    if len(parts) != 4:
        raise ValueError(
            f"参考框格式应为 x,y,w,h（4 个整数），收到: {text!r}"
        )
    try:
        x, y, w, h = (int(float(p)) for p in parts)
    except ValueError as exc:
        raise ValueError(f"参考框坐标必须是整数: {text!r}") from exc
    if w <= 0 or h <= 0:
        raise ValueError(f"参考框宽高必须为正数: {text!r}")
    return Box(x, y, w, h)


def parse_boxes(items: Iterable[str] | None) -> list[Box]:
    return [parse_box(s) for s in (items or [])]


def load_rgb(path: str | Path) -> np.ndarray:
    """读取 RGB PNG，返回 ``(H, W, 3) uint8``。"""
    with Image.open(path) as im:
        im.load()
        if im.mode != "RGB":
            im = im.convert("RGB")
        arr = np.asarray(im, dtype=np.uint8)
    if arr.ndim != 3 or arr.shape[2] != 3:
        raise ValueError(f"不是 RGB 图像: {path}")
    return np.ascontiguousarray(arr)


def load_mask(path: str | Path, shape: tuple[int, int] | None = None) -> np.ndarray:
    """读取二值修补遮罩（非零即修补），返回 ``(H, W) bool``。"""
    with Image.open(path) as im:
        im.load()
        mask_img = im.convert("L")
        arr = np.asarray(mask_img, dtype=np.uint8)
    if shape is not None and arr.shape != shape:
        raise ValueError(
            f"遮罩尺寸 {arr.shape[1]}x{arr.shape[0]} 与图像 "
            f"{shape[1]}x{shape[0]} 不一致"
        )
    return arr > 127


def save_rgb(path: str | Path, rgb: np.ndarray) -> None:
    arr = np.clip(np.rint(rgb), 0, 255).astype(np.uint8)
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(np.ascontiguousarray(arr), mode="RGB").save(path)


def save_mask(path: str | Path, mask: np.ndarray) -> None:
    arr = (mask.astype(bool).astype(np.uint8)) * 255
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(arr, mode="L").save(path)


def clip_box(box: Box, width: int, height: int) -> tuple[Box, bool]:
    """把参考框裁剪到图像范围内，返回 (裁剪后框, 是否与图像相交)。"""
    x0 = max(0, box.x)
    y0 = max(0, box.y)
    x1 = min(width, box.x1)
    y1 = min(height, box.y1)
    if x1 <= x0 or y1 <= y0:
        return Box(x0, y0, 0, 0), False
    return Box(x0, y0, x1 - x0, y1 - y0), True
