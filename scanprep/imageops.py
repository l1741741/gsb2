"""基础图像运算：盒式模糊、类高斯平滑、分块网格双线性上采样。

全部基于 numpy，不依赖 scipy。平滑用于羽化保护区边缘和背景面，
避免在处理边界产生新色带。
"""

from __future__ import annotations

import numpy as np


def box_blur_axis(img: np.ndarray, radius: int, axis: int) -> np.ndarray:
    """沿单轴做盒式模糊（边缘复制填充）。"""
    if radius < 1:
        return img
    a = np.moveaxis(img, axis, 0).astype(np.float64)
    pad_width = ((radius, radius),) + ((0, 0),) * (a.ndim - 1)
    a = np.pad(a, pad_width, mode="edge")
    c = np.concatenate([np.zeros_like(a[:1]), np.cumsum(a, axis=0)], axis=0)
    w = 2 * radius + 1
    out = (c[w:] - c[:-w]) / w
    return np.moveaxis(out, 0, axis)


def box_blur(img: np.ndarray, radius: int) -> np.ndarray:
    for axis in (0, 1):
        img = box_blur_axis(img, radius, axis)
    return img


def smooth(img: np.ndarray, sigma: float) -> np.ndarray:
    """三遍盒式模糊近似高斯，sigma<=0 时原样返回。"""
    if sigma <= 0:
        return img
    radius = max(1, int(round(sigma * 0.8)))
    out = img
    for _ in range(3):
        out = box_blur(out, radius)
    return out


def upsample_grid(grid: np.ndarray, out_h: int, out_w: int, tile: int) -> np.ndarray:
    """把位于 tile 中心的网格值双线性插值到全分辨率，边缘平推（不外推）。"""
    ny, nx = grid.shape
    ys = np.clip(np.arange(out_h) / tile - 0.5, 0.0, ny - 1)
    xs = np.clip(np.arange(out_w) / tile - 0.5, 0.0, nx - 1)
    y0 = np.floor(ys).astype(np.int64)
    x0 = np.floor(xs).astype(np.int64)
    y1 = np.minimum(y0 + 1, ny - 1)
    x1 = np.minimum(x0 + 1, nx - 1)
    fy = (ys - y0)[:, None]
    fx = (xs - x0)[None, :]
    g00 = grid[y0][:, x0]
    g01 = grid[y0][:, x1]
    g10 = grid[y1][:, x0]
    g11 = grid[y1][:, x1]
    return (
        g00 * (1 - fy) * (1 - fx)
        + g01 * (1 - fy) * fx
        + g10 * fy * (1 - fx)
        + g11 * fy * fx
    )


def fill_nan(grid: np.ndarray) -> np.ndarray:
    """用邻域均值迭代填充 NaN 网格块（全块被保护区遮住时出现）。"""
    grid = grid.copy()
    if not np.isnan(grid).any():
        return grid
    if np.isnan(grid).all():
        grid[:] = 0.0
        return grid
    fallback = np.nanmean(grid)
    for _ in range(grid.shape[0] * grid.shape[1]):
        nan_mask = np.isnan(grid)
        if not nan_mask.any():
            break
        padded = np.pad(grid, 1, mode="edge")
        acc = np.zeros_like(grid)
        cnt = np.zeros_like(grid)
        for dy in (0, 1, 2):
            for dx in (0, 1, 2):
                if dy == 1 and dx == 1:
                    continue
                nb = padded[dy : dy + grid.shape[0], dx : dx + grid.shape[1]]
                ok = ~np.isnan(nb)
                acc += np.where(ok, nb, 0.0)
                cnt += ok
        has_nb = cnt > 0
        fill = np.where(has_nb, acc / np.maximum(cnt, 1), fallback)
        grid = np.where(nan_mask, fill, grid)
    return np.where(np.isnan(grid), fallback, grid)
