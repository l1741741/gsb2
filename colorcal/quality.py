"""色块可用性判定。

判定只依据图像自身的统计证据（裁切、反光、欠曝、几何），
**不**用"校正后与参考色的残差"来淘汰色块——残差是校正结果，
用它筛选会造成循环论证。

不可用（blocking）原因代码：
- ``coords_out_of_bounds``  坐标与图像无交集
- ``roi_too_small``        有效采样区太小
- ``overexposed_clipped``   过曝/硬裁切（高光通道大量到 254/255，或中位亮度近白）
- ``underexposed``          欠曝（中位亮度接近黑）
- ``specular_highlight``    局部镜面反光（高亮近中性像素成簇 + ROI 方差大）

警告（不淘汰）：``near_clipping_warning``、``high_roi_variance``。
"""
from __future__ import annotations

from dataclasses import dataclass, field

from .sample import PatchSample


@dataclass(frozen=True)
class QualityThresholds:
    min_roi_side: int = 8
    hard_clip_frac: float = 0.02        # 任一通道硬裁切像素比例阈值
    median_clip_luma: float = 252.0     # 中位亮度 >= 此值视为整体过曝
    dark_median_luma: float = 12.0      # 中位亮度 <= 此值视为欠曝
    dark_p95_luma: float = 22.0
    spec_bright_min: int = 190
    spec_neutral_range: int = 30
    spec_frac: float = 0.06             # 高亮近中性像素比例
    spec_std_luma: float = 14.0         # 且亮度标准差足够大（局部亮斑）
    hotspot_ratio: float = 1.35         # p99 亮度 / 中位亮度
    hotspot_bright_frac: float = 0.03
    # 彩色色块上的反光：加色白光在强反光区才趋近中性，中度反光仍带色块
    # 色调，因此再用"局部高对比"判据——平坦色块噪声 std≈1-2，反光斑 std≫15
    spec_local_std: float = 15.0
    spec_local_ratio: float = 1.25
    near_clip_warn_frac: float = 0.25
    high_variance_std: float = 22.0


@dataclass
class QualityVerdict:
    patch_id: str
    usable: bool
    reasons: list[str] = field(default_factory=list)        # blocking 代码
    reason_texts: list[str] = field(default_factory=list)   # 中文说明
    warnings: list[str] = field(default_factory=list)
    evidence: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {
            "patch_id": self.patch_id,
            "usable": self.usable,
            "reasons": self.reasons,
            "reason_texts": self.reason_texts,
            "warnings": self.warnings,
            "evidence": self.evidence,
        }


def evaluate_patch(sample: PatchSample,
                   th: QualityThresholds = QualityThresholds()) -> QualityVerdict:
    p = sample.patch
    verdict = QualityVerdict(patch_id=p.id, usable=True)

    # ---- 几何类问题 ----
    if sample.geometry_error is not None or sample.stats is None:
        code = "coords_out_of_bounds" if sample.stats is None else "roi_too_small"
        verdict.usable = False
        verdict.reasons.append(code)
        verdict.reason_texts.append(sample.geometry_error or "无法采样该色块")
        return verdict

    s = sample.stats
    verdict.evidence = s.evidence()
    ux0, uy0, ux1, uy1 = s.used_box
    if (ux1 - ux0) < th.min_roi_side or (uy1 - uy0) < th.min_roi_side:
        verdict.usable = False
        verdict.reasons.append("roi_too_small")
        verdict.reason_texts.append(
            f"有效采样区仅 {ux1 - ux0}x{uy1 - uy0} px，小于最小 "
            f"{th.min_roi_side} px")
        return verdict

    # ---- 过曝 / 裁切 ----
    overexposed = False
    if s.hard_clip_frac >= th.hard_clip_frac:
        overexposed = True
        verdict.reasons.append("overexposed_clipped")
        verdict.reason_texts.append(
            f"过曝裁切：{s.hard_clip_frac:.1%} 像素存在通道值 ≥254"
            f"（各通道硬裁切比例 R/G/B="
            f"{s.channel_clip_frac[0]:.1%}/{s.channel_clip_frac[1]:.1%}/"
            f"{s.channel_clip_frac[2]:.1%}），色块真实颜色已丢失")
    if s.median_luma >= th.median_clip_luma:
        if "overexposed_clipped" not in verdict.reasons:
            verdict.reasons.append("overexposed_clipped")
        overexposed = True
        verdict.reason_texts.append(
            f"整体过曝：ROI 中位亮度 {s.median_luma:.1f} ≥ "
            f"{th.median_clip_luma:.0f}，中位 RGB=("
            f"{s.median[0]:.0f},{s.median[1]:.0f},{s.median[2]:.0f})")
    if overexposed:
        verdict.usable = False

    # ---- 欠曝 ----
    if s.median_luma <= th.dark_median_luma or s.p95_luma <= th.dark_p95_luma:
        verdict.usable = False
        verdict.reasons.append("underexposed")
        verdict.reason_texts.append(
            f"欠曝：中位亮度 {s.median_luma:.1f}、p95 亮度 {s.p95_luma:.1f} "
            f"过低，暗部量化噪声大、颜色不可信")

    # ---- 局部镜面反光 / 高光斑 ----
    spec_by_frac = (
        s.bright_neutral_frac >= th.spec_frac and s.std_luma >= th.spec_std_luma)
    spec_by_hotspot = (
        s.median_luma > 1.0
        and (s.p99_luma / s.median_luma) >= th.hotspot_ratio
        and s.bright_neutral_frac >= th.hotspot_bright_frac
        and s.std_luma >= th.spec_std_luma)
    # 彩色块上的反光不一定出现足量近中性像素；用 ROI 内强烈的局部亮度
    # 对比（高标准差 + 高亮尾/或局部硬裁切）识别。均匀过曝块 std 极低，
    # 不会被此判据误伤。
    luma_ratio = s.p99_luma / max(s.median_luma, 1.0)
    spec_by_contrast = (
        s.std_luma >= th.spec_local_std
        and (luma_ratio >= th.spec_local_ratio
             or s.hard_clip_frac >= th.hard_clip_frac))
    if spec_by_frac or spec_by_hotspot or spec_by_contrast:
        verdict.usable = False
        verdict.reasons.append("specular_highlight")
        trigger = []
        if spec_by_frac or spec_by_hotspot:
            trigger.append(
                f"高亮近中性像素占比 {s.bright_neutral_frac:.1%}"
                f"（阈值 {th.spec_frac:.0%}）")
        if spec_by_contrast:
            trigger.append(
                f"ROI 亮度标准差 {s.std_luma:.1f}（≥{th.spec_local_std:g}）、"
                f"p99/中位亮度比 {luma_ratio:.2f}、硬裁切比例 "
                f"{s.hard_clip_frac:.1%}，呈局部亮斑而非均匀色块")
        verdict.reason_texts.append(
            "局部反光/高光：" + "；".join(trigger)
            + "；反光区颜色是光源/镜面反射而非色块本身")

    # ---- 警告（不淘汰） ----
    if s.near_clip_frac >= th.near_clip_warn_frac and not overexposed:
        verdict.warnings.append(
            f"near_clipping_warning: {s.near_clip_frac:.1%} 像素接近裁切(≥248)")
    if s.std_luma >= th.high_variance_std and "specular_highlight" not in verdict.reasons:
        verdict.warnings.append(
            f"high_roi_variance: ROI 亮度标准差 {s.std_luma:.1f} 偏高，"
            f"可能有纹理/阴影/轻微反光")

    verdict.usable = not verdict.reasons
    return verdict


def evaluate_chart(samples: list[PatchSample],
                   th: QualityThresholds = QualityThresholds()
                   ) -> dict[str, QualityVerdict]:
    return {s.patch.id: evaluate_patch(s, th) for s in samples}
