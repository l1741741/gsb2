"""亮度 / 纸色场估计: 从纸面参考样本推断每像素的局部纸色。

思路: 纸框内的干净纸像素反映了"无墨条件下"纸面的局部颜色。
对每个通道独立拟合一个关于归一化坐标的二次曲面
(常数 + x + y + x² + xy + y²), 用两次迭代重加权最小二乘 (IRLS)
抑制框内偶尔混入的浅墨 / 污点。框外的亮度变化只在该曲面可推断的
范围内外推, 拟合曲面落到经验合理区间之外时钳制到该区间, 并把
钳制比例写进报告 —— 即"在可从纸面样本推断的范围内"校正。
"""

from __future__ import annotations

import numpy as np

# 归一化坐标与实际反射率之间允许的合理区间 (0-1)
MIN_PAPER_REFLECTANCE = 0.35
MAX_PAPER_REFLECTANCE = 1.0


def _design_grid(height: int, width: int) -> np.ndarray:
    """整图的二次回归设计矩阵, 坐标归一化到 [-1, 1]。"""
    xs = np.linspace(-1.0, 1.0, width, dtype=np.float32)
    ys = np.linspace(-1.0, 1.0, height, dtype=np.float32)
    gx, gy = np.meshgrid(xs, ys)
    return np.stack(
        [np.ones_like(gx), gx, gy, gx * gx, gx * gy, gy * gy], axis=-1
    )


def _robust_fit(design: np.ndarray, values: np.ndarray) -> np.ndarray:
    """IRLS 稳健最小二乘, 返回 6 个系数。"""
    weights = np.ones(values.shape[0], dtype=np.float32)
    coef = None
    for _ in range(4):
        w_sqrt = np.sqrt(weights)[:, None]
        a = design * w_sqrt
        b = values * w_sqrt
        coef, *_ = np.linalg.lstsq(a, b, rcond=None)
        resid = values - design @ coef
        sigma = np.median(np.abs(resid)) + 1e-6
        # Huber 风格降权 (按像素的综合残差)
        weights = 1.0 / np.maximum(
            1.0, np.linalg.norm(resid, axis=1) / (2.0 * sigma)
        )
    return coef


def fit_paper_field(rgb: np.ndarray, paper_boxes: list[tuple[int, int, int, int]]):
    """拟合局部纸色场。

    返回 (field, info):
      field: HxWx3 float32, 每像素局部纸色 (反射率, 0-1)
      info:  dict, 含采用的拟合方式与钳制比例
    """
    height, width = rgb.shape[:2]
    grid = _design_grid(height, width)

    rows, cols, vals = [], [], []
    for x0, y0, x1, y1 in paper_boxes:
        sub_grid = grid[y0:y1, x0:x1].reshape(-1, 6)
        sub_rgb = rgb[y0:y1, x0:x1].reshape(-1, 3).astype(np.float32) / 255.0
        rows.append(sub_grid)
        vals.append(sub_rgb)
    design = np.concatenate(rows, axis=0)
    values = np.concatenate(vals, axis=0)

    info: dict = {"n_paper_samples": int(values.shape[0]), "method": "quadratic_irls"}
    if values.shape[0] < 12:
        # 样本太少时二次曲面欠定, 退化为全局均值, 不做空间外推
        info["method"] = "global_mean_fallback"
        mean = values.mean(axis=0)
        field = np.broadcast_to(mean, (height, width, 3)).copy()
    else:
        coef = _robust_fit(design, values)  # (6, 3)
        field = grid @ coef

    below = field < MIN_PAPER_REFLECTANCE
    above = field > MAX_PAPER_REFLECTANCE
    info["clamped_fraction"] = round(
        float((below | above).any(axis=2).mean()), 6
    )
    np.clip(field, MIN_PAPER_REFLECTANCE, MAX_PAPER_REFLECTANCE, out=field)
    return field.astype(np.float32), info
