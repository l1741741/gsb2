"""参考样本统计与墨色参考的估计、质量提示。"""

from __future__ import annotations

import numpy as np

from .boxes import box_pixels, pixel_stats
from .illumination import fit_paper_field

EPS = 1e-6


def _absorbance(rgb01: np.ndarray) -> np.ndarray:
    """反射率 -> 吸收度 (log 光学空间)。"""
    return -np.log(np.clip(rgb01, EPS, 1.0))


def estimate_paper(rgb: np.ndarray, paper_boxes):
    """纸色场 + 纸框统计。"""
    field, field_info = fit_paper_field(rgb, paper_boxes)
    stats = [pixel_stats(box_pixels(rgb, b)) for b in paper_boxes]
    return field, field_info, stats


def estimate_ink(rgb: np.ndarray, ink_box, paper_field: np.ndarray):
    """从单个墨框估计墨的吸收向量与框统计。

    墨框里通常同时有笔画和笔画间隙的纸。取吸收度最高的 1/4 像素
    (即最暗的一批) 作为纯墨代表, 再把它对局部纸色做归一化,
    得到每单位浓度的吸收向量 k (3 通道)。
    """
    x0, y0, x1, y1 = ink_box
    px = box_pixels(rgb, ink_box).astype(np.float32) / 255.0
    stats = pixel_stats(box_pixels(rgb, ink_box))

    local_paper = paper_field[y0:y1, x0:x1].reshape(-1, 3)
    absorb = _absorbance(px) - _absorbance(local_paper)
    total = absorb.sum(axis=1)
    cutoff = np.quantile(total, 0.75)
    dark = absorb[total >= cutoff]
    k = dark.mean(axis=0)
    k = np.maximum(k, 0.0)
    return k.astype(np.float32), stats, float(cutoff)


def reference_quality(paper_stats, red_stats, blue_stats, k_red, k_blue,
                      paper_cv_threshold=0.18, cosine_threshold=0.85,
                      cond_threshold=20.0) -> list[dict]:
    """检查参考样本质量, 返回可读提示列表 (空列表表示没问题)。"""
    warnings_out: list[dict] = []

    # 1) 纸框是否太杂: 各通道变异系数的最大值
    for i, st in enumerate(paper_stats):
        means = np.array(st["mean"], dtype=np.float32)
        stds = np.array(st["std"], dtype=np.float32)
        cv = float((stds / np.maximum(means, 1.0)).max())
        if cv > paper_cv_threshold:
            warnings_out.append({
                "code": "paper_heterogeneous",
                "message": (
                    f"纸色参考框 #{i + 1} 像素较杂 (最大变异系数 "
                    f"{cv:.3f} > {paper_cv_threshold}), 可能框进了笔迹或污点, "
                    "建议重选干净纸面"
                ),
            })

    # 2) 墨框自身是否太杂 (std 过大说明框里纸 / 墨混杂严重)
    for name, st in (("红墨", red_stats), ("蓝墨", blue_stats)):
        if max(st["std"]) > 55:
            warnings_out.append({
                "code": "ink_box_heterogeneous",
                "message": (
                    f"{name}参考框像素离散度大 (最大通道标准差 {max(st['std'])}), "
                    "建议把框收紧到单条笔画内部"
                ),
            })

    # 3) 两种墨的吸收向量是否过于接近 (夹角余弦 / 矩阵条件数)
    nr, nb = np.linalg.norm(k_red), np.linalg.norm(k_blue)
    cosine = float(k_red @ k_blue / max(nr * nb, EPS))
    matrix = np.stack([k_red, k_blue], axis=1)  # (3, 2)
    gram = matrix.T @ matrix
    cond = float(np.sqrt(np.linalg.eigvalsh(gram).max()
                         / max(np.linalg.eigvalsh(gram).min(), EPS)))
    if cosine > cosine_threshold:
        warnings_out.append({
            "code": "inks_too_close",
            "message": (
                f"红蓝墨参考色过于接近 (吸收向量夹角余弦 {cosine:.3f} > "
                f"{cosine_threshold}), 分离结果不可靠, 请重选更纯的墨色框"
            ),
        })
    if cond > cond_threshold:
        warnings_out.append({
            "code": "inks_poorly_conditioned",
            "message": (
                f"解混矩阵条件数 {cond:.1f} > {cond_threshold}, 两墨可分性差, "
                "交叉处强度容易互相串扰"
            ),
        })
    return warnings_out
