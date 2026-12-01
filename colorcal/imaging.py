"""PNG 读入/写出。

约定：
- 输入为 PNG（8-bit；16-bit PNG 会被 Pillow 转成 8-bit 数组——本工具面向
  相机交付的 8-bit sRGB PNG）。
- 彩色像素始终取 RGB 三通道；灰度图复制为三通道。
- Alpha 通道单独取出并在写出时**逐字节原样放回**，不参与任何颜色计算。
- 输出尺寸与输入完全一致；不覆盖输入文件（调用方负责输出到新路径）。
- 若原图带 ICC profile / EXIF，写出时尽量随 PNG 保留。
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image


@dataclass
class LoadedImage:
    path: Path
    rgb: np.ndarray          # uint8, shape (H, W, 3)
    alpha: np.ndarray | None  # uint8, shape (H, W)；无 alpha 时为 None
    mode: str                # Pillow 原始模式
    width: int
    height: int
    info: dict[str, Any]

    @property
    def has_alpha(self) -> bool:
        return self.alpha is not None


def load_png(path: str | Path) -> LoadedImage:
    """读取 PNG 为 RGB 数组 + 可选 alpha 数组。"""
    p = Path(path)
    if not p.exists():
        raise FileNotFoundError(f"待校正图片不存在: {p}")
    with Image.open(p) as im:
        im.load()
        mode = im.mode
        info = dict(im.info)
        if mode == "RGB":
            rgb = np.asarray(im, dtype=np.uint8).copy()
            alpha = None
        elif mode == "RGBA":
            arr = np.asarray(im, dtype=np.uint8)
            rgb = arr[:, :, :3].copy()
            alpha = arr[:, :, 3].copy()
        elif mode == "L":
            gray = np.asarray(im, dtype=np.uint8)
            rgb = np.repeat(gray[:, :, None], 3, axis=2)
            alpha = None
        elif mode == "LA":
            arr = np.asarray(im, dtype=np.uint8)
            gray = arr[:, :, 0]
            rgb = np.repeat(gray[:, :, None], 3, axis=2)
            alpha = arr[:, :, 1].copy()
        elif mode == "P":
            rgba = im.convert("RGBA")
            arr = np.asarray(rgba, dtype=np.uint8)
            rgb = arr[:, :, :3].copy()
            alpha = arr[:, :, 3].copy()
        else:
            # CMYK / PA / 1 / I; 等：统一转 RGBA
            rgba = im.convert("RGBA")
            arr = np.asarray(rgba, dtype=np.uint8)
            rgb = arr[:, :, :3].copy()
            alpha = arr[:, :, 3].copy()
        width, height = im.size

    if rgb.shape[:2] != (height, width):
        raise RuntimeError(f"图像数组形状异常: {p} -> {rgb.shape}, size={width}x{height}")
    return LoadedImage(path=p, rgb=rgb, alpha=alpha, mode=mode,
                       width=width, height=height, info=info)


def save_png(path: str | Path, rgb: np.ndarray,
             alpha: np.ndarray | None = None,
             info: dict[str, Any] | None = None) -> Path:
    """保存 RGB（或 RGBA）uint8 数组为 PNG。

    - ``alpha`` 非空时输出 RGBA，且调用方应传入与原图完全相同的 alpha；
    - 不做任何色彩管理转换（数组即 sRGB 编码字节）。
    """
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    rgb = np.asarray(rgb, dtype=np.uint8)
    if rgb.ndim != 3 or rgb.shape[2] != 3:
        raise ValueError(f"save_png 需要 HxWx3 的 RGB 数组，得到 {rgb.shape}")

    save_kwargs: dict[str, Any] = {}
    if info:
        if info.get("icc_profile"):
            save_kwargs["icc_profile"] = info["icc_profile"]
        if info.get("exif"):
            save_kwargs["exif"] = info["exif"]

    if alpha is not None:
        alpha = np.asarray(alpha, dtype=np.uint8)
        if alpha.shape != rgb.shape[:2]:
            raise ValueError(
                f"alpha 形状 {alpha.shape} 与 RGB {rgb.shape[:2]} 不一致")
        arr = np.concatenate([rgb, alpha[:, :, None]], axis=2)
        image = Image.fromarray(arr, mode="RGBA")
    else:
        image = Image.fromarray(rgb, mode="RGB")

    image.save(p, format="PNG", **save_kwargs)
    return p


def save_gray_png(path: str | Path, mask: np.ndarray) -> Path:
    """把二维 uint8 数组（如掩码）保存为灰度 PNG。"""
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    arr = np.asarray(mask, dtype=np.uint8)
    Image.fromarray(arr, mode="L").save(p, format="PNG")
    return p


def png_size(path: str | Path) -> tuple[int, int]:
    with Image.open(path) as im:
        return im.size  # (width, height)
