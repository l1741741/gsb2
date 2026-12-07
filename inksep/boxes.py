"""参考框 (ROI) 的解析、校验与统计。

框坐标统一使用半开区间 [x0, x1) x [y0, y1), 与原图像素坐标一致,
这样输出遮罩可以直接按同一坐标索引。
"""

from __future__ import annotations

import numpy as np


class BoxError(ValueError):
    """参考框本身不合法 (格式错、越界、退化)。"""


def parse_box(text: str) -> tuple[int, int, int, int]:
    """解析 "x0,y0,x1,y1" 形式的框。"""
    parts = [p.strip() for p in text.split(",")]
    if len(parts) != 4:
        raise BoxError(
            f"参考框 {text!r} 格式不对: 应为 x0,y0,x1,y1 四个整数 (半开区间)"
        )
    try:
        x0, y0, x1, y1 = (int(p) for p in parts)
    except ValueError as exc:
        raise BoxError(f"参考框 {text!r} 里有非整数坐标") from exc
    return x0, y0, x1, y1


def validate_box(box: tuple[int, int, int, int], width: int, height: int,
                 name: str) -> None:
    x0, y0, x1, y1 = box
    if not (0 <= x0 < x1 <= width and 0 <= y0 < y1 <= height):
        raise BoxError(
            f"{name} 参考框 {box} 非法: 需要满足 0 <= x0 < x1 <= {width}, "
            f"0 <= y0 < y1 <= {height} (图像尺寸 {width}x{height})"
        )


def parse_point(text: str) -> tuple[int, int]:
    """解析 "x,y" 形式的像素坐标。"""
    parts = [p.strip() for p in text.split(",")]
    if len(parts) != 2:
        raise BoxError(f"坐标 {text!r} 格式不对: 应为 x,y 两个整数")
    try:
        return int(parts[0]), int(parts[1])
    except ValueError as exc:
        raise BoxError(f"坐标 {text!r} 里有非整数") from exc


def box_mask(box: tuple[int, int, int, int], shape: tuple[int, int]) -> np.ndarray:
    """返回 HxW 布尔掩码, 框内为 True。"""
    x0, y0, x1, y1 = box
    mask = np.zeros(shape, dtype=bool)
    mask[y0:y1, x0:x1] = True
    return mask


def box_pixels(rgb: np.ndarray, box: tuple[int, int, int, int]) -> np.ndarray:
    """取框内像素, 返回 (N, 3) 数组。"""
    x0, y0, x1, y1 = box
    return rgb[y0:y1, x0:x1].reshape(-1, 3)


def pixel_stats(values: np.ndarray) -> dict:
    """对 (N, 3) 像素数组做逐通道统计, 数值以 8-bit 0-255 表示。"""
    v = np.asarray(values, dtype=np.float32)
    return {
        "n": int(v.shape[0]),
        "mean": [round(float(x), 2) for x in v.mean(axis=0)],
        "median": [round(float(x), 2) for x in np.median(v, axis=0)],
        "std": [round(float(x), 2) for x in v.std(axis=0)],
        "min": [int(x) for x in v.min(axis=0)],
        "max": [int(x) for x in v.max(axis=0)],
    }
