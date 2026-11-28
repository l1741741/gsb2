"""色块可用性质检。

不可用原因（reasons 中的取值，可叠加）
--------------------------------------
- no_opaque_pixels:      采样区内没有不透明像素（透明贴片/矩形落到图外）
- partially_transparent: 不透明像素占比不足，alpha 不完整
- clipped_high:          过曝——超过阈值比例的像素至少一个通道被截断到 1.0
- specular_highlight:    反光——局部高光像素显著偏离色块中位数（不一定截断）
- clipped_low:           欠曝截断——超过阈值比例的像素至少一个通道压到 0
- non_uniform:           采样区内方差过大（照明不均、遮挡、卡面污损）
- residual_outlier:      初步拟合后残差明显大于其他色块（疑似污染/错配参考色）

前 6 类只依赖单张照片的测光统计，第 7 类在初步最小二乘拟合后追加。
所有阈值集中在 QCConfig，默认值针对 0..1 的 sRGB 编码值标定。
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from .geometry import PatchSample


@dataclass
class QCConfig:
    opaque_fraction_min: float = 0.90     # 低于此值判 partially_transparent
    clip_high_fraction: float = 0.02      # 超过 2% 像素触顶判过曝
    clip_low_fraction: float = 0.10       # 超过 10% 像素触底判欠曝截断
    highlight_brighten: float = 0.15      # 比中位亮多少算高光像素
    highlight_near_white: float = 0.80    # 且高光像素本身足够亮
    highlight_fraction: float = 0.03      # 高光像素占比阈值
    std_max: float = 0.08                 # 单通道标准差上限
    residual_outlier_z: float = 2.5       # 残差离群的 z 分数
    residual_outlier_min: float = 0.10    # 且绝对 RMSE 至少这么大才剔除


@dataclass
class PatchQC:
    id: str
    name: str
    usable: bool
    reasons: list[str] = field(default_factory=list)
    detail: dict = field(default_factory=dict)


REASON_TEXT = {
    "no_opaque_pixels": "采样区无满足 alpha 阈值的像素",
    "partially_transparent": "透明像素过多，采样不完整",
    "clipped_high": "通道过曝截断（触顶像素超阈值）",
    "specular_highlight": "存在镜面反光高光斑",
    "clipped_low": "暗部截断（触底像素超阈值）",
    "non_uniform": "色块内部不均匀（方差过大）",
    "residual_outlier": "拟合残差离群，疑似污损或参考色错配",
}


def photometric_qc(samples: list[PatchSample],
                   cfg: QCConfig | None = None) -> list[PatchQC]:
    """只依赖测光统计的首轮质检。"""
    cfg = cfg or QCConfig()
    results: list[PatchQC] = []

    for s in samples:
        reasons: list[str] = []
        detail = {
            "n_pixels": s.n_pixels,
            "opaque_fraction": round(s.opaque_fraction, 4),
            "median_rgb": np.round(s.median_rgb, 4).tolist(),
            "std_max": round(float(s.std_rgb.max()), 4),
            "clipped_high_fraction": round(s.clipped_high_fraction, 4),
            "clipped_low_fraction": round(s.clipped_low_fraction, 4),
            "highlight_fraction": round(s.highlight_fraction, 4),
        }

        if s.n_pixels == 0:
            reasons.append("no_opaque_pixels")
            results.append(PatchQC(s.id, s.name, False, reasons, detail))
            continue

        if s.opaque_fraction < cfg.opaque_fraction_min:
            reasons.append("partially_transparent")

        if s.clipped_high_fraction > cfg.clip_high_fraction:
            reasons.append("clipped_high")

        if s.clipped_low_fraction > cfg.clip_low_fraction:
            reasons.append("clipped_low")

        # 反光：局部高光像素（显著比块中位亮且接近白）占比超阈值。
        # 与过曝分开判定——反光不一定触发通道截断，但同样破坏采样代表色。
        if s.highlight_fraction > cfg.highlight_fraction:
            reasons.append("specular_highlight")

        if float(s.std_rgb.max()) > cfg.std_max:
            reasons.append("non_uniform")

        results.append(PatchQC(
            s.id, s.name, usable=not reasons, reasons=reasons, detail=detail,
        ))

    return results


def mark_residual_outliers(qc: list[PatchQC], residuals: dict[str, float],
                           cfg: QCConfig | None = None) -> list[PatchQC]:
    """拟合后根据残差追加 residual_outlier 标记（原地更新并返回）。

    只评估 residuals 中出现的 id（即实际参与该轮拟合的色块），
    保留块与已剔除块不受影响。
    """
    cfg = cfg or QCConfig()
    usable_ids = [q.id for q in qc if q.usable and q.id in residuals]
    vals = np.array([residuals[i] for i in usable_ids], dtype=np.float64)
    if vals.size < 4:
        return qc

    med = float(np.median(vals))
    mad = float(np.median(np.abs(vals - med))) or float(vals.std()) or 1e-9
    for q in qc:
        if not q.usable or q.id not in residuals:
            continue
        z = (residuals[q.id] - med) / (1.4826 * mad)
        if z > cfg.residual_outlier_z and \
                residuals[q.id] > cfg.residual_outlier_min:
            q.usable = False
            q.reasons.append("residual_outlier")
            q.detail["residual_rmse"] = round(residuals[q.id], 4)
            q.detail["residual_z"] = round(z, 2)
    return qc
