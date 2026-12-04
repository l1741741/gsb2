"""二值 PNG 色版的读写与输入校验。"""

from __future__ import annotations

from pathlib import Path

import numpy as np
from PIL import Image


class InputValidationError(ValueError):
    """输入色版/蒙版不满足要求(非二值、尺寸不符等)。"""


def _to_grayscale(path: Path) -> np.ndarray:
    """以灰度方式打开 PNG, 避免调色板/alpha 干扰二值判断。"""
    with Image.open(path) as im:
        if im.format != "PNG":
            raise InputValidationError(f"{path}: 只支持 PNG 格式, 实际为 {im.format}")
        gray = im.convert("L")
        return np.asarray(gray, dtype=np.uint8)


def load_binary_png(path: str | Path, role: str) -> np.ndarray:
    """读入一张二值黑白色版, 返回 bool 数组(True = 黑色着墨)。

    ``role`` 用于报错时指出是哪一张图有问题(如“色版A”“保护蒙版”)。
    允许的灰度值只有 0(黑/着墨)和 255(白/纸面); 出现任何中间灰度
    都会报错并点名该文件。
    """
    path = Path(path)
    if not path.exists():
        raise InputValidationError(f"{role} {path}: 文件不存在")
    try:
        gray = _to_grayscale(path)
    except InputValidationError:
        raise
    except Exception as exc:  # Pillow 抛出的各类解码错误统一归类
        raise InputValidationError(f"{role} {path}: 无法读取为 PNG 图像({exc})") from exc

    unique = np.unique(gray)
    illegal = [int(v) for v in unique if v not in (0, 255)]
    if illegal:
        preview = ", ".join(str(v) for v in illegal[:8])
        more = " ..." if len(illegal) > 8 else ""
        raise InputValidationError(
            f"{role} {path}: 不是二值图像, 出现中间灰度值 {preview}{more}"
            f"(只允许 0 和 255)"
        )
    return gray == 0


def load_optional_mask(path: str | Path | None) -> np.ndarray | None:
    """读入可选保护蒙版。约定黑色(0)=受保护, 禁止新增着墨。"""
    if path is None:
        return None
    return load_binary_png(path, "保护蒙版")


def require_same_shape(plates: dict[str, np.ndarray]) -> tuple[int, int]:
    """校验所有输入图同尺寸, 不一致时点名具体是哪一张。"""
    items = list(plates.items())
    ref_role, ref = items[0]
    ref_h, ref_w = ref.shape
    for role, plate in items[1:]:
        h, w = plate.shape
        if (h, w) != (ref_h, ref_w):
            raise InputValidationError(
                f"尺寸对不上: {ref_role} 为 {ref_w}x{ref_h}, "
                f"{role} 为 {w}x{h}"
            )
    return ref_h, ref_w


def save_binary_png(path: str | Path, plate: np.ndarray) -> None:
    """把 bool 色版写回 8 位二值 PNG(True -> 黑 0, False -> 白 255)。"""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    gray = np.where(plate.astype(bool), 0, 255).astype(np.uint8)
    Image.fromarray(gray, mode="L").save(path, format="PNG")
