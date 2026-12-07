"""对数吸收空间的两通道非负解混与像素分类。

模型 (Beer-Lambert, 多墨叠加):
    观测反射率 r = 纸色 p * exp(-(c_r * k_r + c_b * k_b))
=>  吸收度 d = -log(r/p) ≈ c_r * k_r + c_b * k_b + 残差
其中 c_r, c_b >= 0 是两路墨的浓度。对每个像素解一个两变量 NNLS,
两路独立求解, 因此同一像素可以同时拥有两路强度 (交叉笔画保留)。
"""

from __future__ import annotations

import numpy as np

from . import (
    LABEL_BLUE,
    LABEL_BOTH,
    LABEL_PAPER,
    LABEL_RED,
    LABEL_SUSPECT,
    SUSPECT_BLACK,
    SUSPECT_OVEREXPOSED,
    SUSPECT_RESIDUAL,
)

EPS = 1e-6


def nnls_two(A: np.ndarray, d: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """向量化两变量 NNLS。

    A: (..., 3, 2), d: (..., 3)。返回浓度 c (..., 2) 与欧氏残差 (...,)。
    两变量 NNLS 的可行解只有四种: 自由解、仅第一列、仅第二列、零解,
    逐一比较投影误差即可, 无需迭代优化器。
    """
    a1 = A[..., 0]
    a2 = A[..., 1]
    a11 = (a1 * a1).sum(axis=-1) + EPS
    a22 = (a2 * a2).sum(axis=-1) + EPS
    a12 = (a1 * a2).sum(axis=-1)
    b1 = (d * a1).sum(axis=-1)
    b2 = (d * a2).sum(axis=-1)

    det = a11 * a22 - a12 * a12
    c1_free = (b1 * a22 - b2 * a12) / det
    c2_free = (b2 * a11 - b1 * a12) / det
    free_ok = (c1_free >= 0) & (c2_free >= 0)

    c1_only = np.maximum(b1 / a11, 0.0)
    c2_only = np.maximum(b2 / a22, 0.0)

    c1 = np.where(free_ok, c1_free, 0.0)
    c2 = np.where(free_ok, c2_free, 0.0)

    # 自由解不可行时, 在两个单变量非负解里选残差小的
    err_free = _residual_norm(A, d, c1, c2)
    err_1 = _residual_norm(A, d, c1_only, np.zeros_like(c1_only))
    err_2 = _residual_norm(A, d, np.zeros_like(c2_only), c2_only)
    pick1 = (~free_ok) & (err_1 <= err_2)
    c1 = np.where(pick1, c1_only, c1)
    c2 = np.where(pick1, 0.0, c2)
    pick2 = (~free_ok) & ~pick1
    c1 = np.where(pick2, 0.0, c1)
    c2 = np.where(pick2, c2_only, c2)

    residual = _residual_norm(A, d, c1, c2)
    return np.stack([c1, c2], axis=-1), residual


def _residual_norm(A, d, c1, c2):
    recon = A[..., 0] * c1[..., None] + A[..., 1] * c2[..., None]
    return np.sqrt(((d - recon) ** 2).sum(axis=-1))


def calibrate_strengths(conc: np.ndarray, active_quantile: float = 0.98,
                        active_floor: float = 0.02):
    """把原始浓度归一化到 0-1 强度。

    全图绝大多数像素是干净纸 (浓度≈0), 不能直接在全图取分位, 否则
    纸面附近的微小串扰会被放大成可观的强度。尺度只在"有沉积"的像素
    (浓度 > active_floor) 上取高分位; 若一整路没有任何沉积, 回退为
    该路最大浓度, 保证尺度恒正。
    """
    scales = np.empty(conc.shape[-1], dtype=np.float32)
    for ch in range(conc.shape[-1]):
        active = conc[..., ch]
        active = active[active > active_floor]
        if active.size == 0:
            scales[ch] = max(float(conc[..., ch].max()), EPS)
        else:
            scales[ch] = float(np.quantile(active, active_quantile))
    scales = np.maximum(scales, EPS)
    strength = np.clip(conc / scales, 0.0, 1.0).astype(np.float32)
    saturated = (conc > scales).mean(axis=(0, 1))
    return strength, scales.astype(np.float32), saturated


def classify(
    rgb: np.ndarray,
    paper_field: np.ndarray,
    k_red: np.ndarray,
    k_blue: np.ndarray,
    *,
    mask_threshold: float = 0.20,
    overexposed_below_absorb: float = 0.06,
    black_max_reflectance: float = 0.08,
    residual_threshold: float = 0.12,
):
    """整图解混 + 存疑判定 + 分类。

    返回 dict, 所有空间数组与原图同尺寸同坐标。
    存疑像素优先级最高: 一旦进入存疑图, 就不会被分给任何单色标签。
    """
    height, width = rgb.shape[:2]
    r = rgb.astype(np.float32) / 255.0
    absorb = -np.log(np.clip(r, EPS, 1.0)) + np.log(
        np.clip(paper_field, EPS, 1.0)
    )

    A = np.broadcast_to(
        np.stack([k_red, k_blue], axis=1), (height, width, 3, 2)
    ).copy()
    conc, residual = nnls_two(A, absorb)
    strength, scales, saturated = calibrate_strengths(conc)

    s_red = strength[..., 0]
    s_blue = strength[..., 1]

    # ---- 三类存疑 ----
    paper_brightness = paper_field.mean(axis=2)
    observed_brightness = r.mean(axis=2)
    # 反光过曝: 正常沉积只会让像素比局部纸色暗。反光把三通道同时洗白,
    # 表现为观测明显亮于推断纸色 (负吸收), 且像素本身很亮; 或直接贴近
    # 满反射。单通道发亮 (例如蓝墨的蓝通道本来吸收就弱) 不算过曝, 因此
    # 负吸收条件取三通道的最小值。
    bright_scene = paper_brightness >= 0.60
    min_absorbance = absorb.min(axis=2)
    washed_out = (
        (min_absorbance <= -0.05)
        & (observed_brightness > paper_brightness + 0.03)
        & (observed_brightness >= 0.88)
    )
    clipped_white = observed_brightness >= 1.0 - overexposed_below_absorb
    overexposed = (washed_out | clipped_white) & bright_scene
    # 压成黑块: 三通道反射率都极低
    black = (r.max(axis=2) <= black_max_reflectance)
    # 与两种参考色都不吻合: 解混残差显著, 且确实有沉积 (比局部纸色暗,
    # 观测吸收度高于纸面吸收度), 避免把纸面噪声误判成存疑
    paper_absorb = -np.log(np.clip(paper_brightness, EPS, 1.0))
    observed_absorb = -np.log(np.clip(observed_brightness, EPS, 1.0))
    has_deposit = (observed_absorb - paper_absorb) >= 0.12
    residual_bad = (residual > residual_threshold) & has_deposit

    suspect = np.zeros((height, width), dtype=np.uint8)
    suspect[overexposed] |= SUSPECT_OVEREXPOSED
    suspect[black] |= SUSPECT_BLACK
    suspect[residual_bad] |= SUSPECT_RESIDUAL
    is_suspect = suspect != 0

    # ---- 可见笔迹遮罩 (存疑像素不进单色遮罩) ----
    red_mask = (s_red >= mask_threshold) & ~is_suspect
    blue_mask = (s_blue >= mask_threshold) & ~is_suspect
    both_mask = red_mask & blue_mask

    # ---- 分类标签图 ----
    labels = np.full((height, width), LABEL_PAPER, dtype=np.uint8)
    labels[red_mask & ~blue_mask] = LABEL_RED
    labels[blue_mask & ~red_mask] = LABEL_BLUE
    labels[both_mask] = LABEL_BOTH
    labels[is_suspect] = LABEL_SUSPECT

    return {
        "strength": strength,
        "residual": residual.astype(np.float32),
        "scales": scales,
        "saturated": saturated,
        "suspect": suspect,
        "labels": labels,
        "red_mask": red_mask,
        "blue_mask": blue_mask,
        "both_mask": both_mask,
        "overexposed": overexposed,
        "black": black,
        "residual_bad": residual_bad,
        "params": {
            "mask_threshold": mask_threshold,
            "overexposed_below_absorb": overexposed_below_absorb,
            "black_max_reflectance": black_max_reflectance,
            "residual_threshold": residual_threshold,
        },
    }
