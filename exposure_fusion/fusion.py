"""双曝光融合核心。

融合全部在线性光域进行：
  辐照度 E = 线性像素值 / 曝光时间
静态区域按曝光时间做可靠性加权；一张截断的通道不会覆盖另一张仍有效的通道。
移动区域整块取参考图，边缘用羽化 alpha 过渡，避免新旧位置各留一个轮廓。
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from .imaging import (
    LoadedImage,
    reliability_masks,
    save_srgb_png,
)
from .regions import detect_motion, unreliable_regions

# 源图标签
SRC_A = "A"
SRC_B = "B"
SRC_BOTH = "A+B"          # 两张都可靠，曝光时间加权
SRC_A_ONLY = "A-only"     # 仅 A 的该通道可靠
SRC_B_ONLY = "B-only"
SRC_NONE = "none"         # 两张都截断，按规则取最大/最小值


@dataclass
class FusionConfig:
    diff_threshold: float = 0.06
    min_component_area: int = 64
    motion_dilate_radius: int = 6
    motion_feather_radius: int = 5
    unreliable_min_area: int = 64


@dataclass
class FusionResult:
    fused_linear: np.ndarray                 # (H,W,3) 线性光，参考图曝光尺度
    motion_alpha: np.ndarray                 # (H,W) 0..1，1=完全采用参考图
    high_mask: np.ndarray                    # (H,W) 两图均无可靠高光
    shadow_mask: np.ndarray                  # (H,W) 两图均无可靠暗部
    channel_source: np.ndarray               # (H,W,3) 每通道所用源，SRC_* 字符串
    pixel_source: np.ndarray                # (H,W) 像素级主导来源
    reference: str                           # "A" / "B"
    exposure_a: float = 0.0
    exposure_b: float = 0.0
    config: FusionConfig = field(default_factory=FusionConfig)


def _blend_static(
    lin_a: np.ndarray,
    lin_b: np.ndarray,
    rel_a: np.ndarray,
    rel_b: np.ndarray,
    high_a: np.ndarray,
    high_b: np.ndarray,
    t_a: float,
    t_b: float,
) -> tuple[np.ndarray, np.ndarray]:
    """静态区域逐通道融合，返回 (单位曝光辐照度, 每通道来源标签)。

    所有分支统一输出“单位曝光时间的辐照度”，调用方再乘参考曝光时间，
    避免单边可靠分支漏掉曝光尺度换算。
    """
    h, w, c = lin_a.shape
    # 辐照度（单位曝光时间的线性光）
    irr_a = lin_a / t_a
    irr_b = lin_b / t_b

    both = rel_a & rel_b
    only_a = rel_a & ~rel_b
    only_b = rel_b & ~rel_a
    neither = ~rel_a & ~rel_b

    # 两张都可靠：以曝光时间为权重的辐照度加权平均（长曝光信噪比更高）
    w_a = t_a / (t_a + t_b)
    w_b = t_b / (t_a + t_b)
    blended_irr = np.where(both, irr_a * w_a + irr_b * w_b, 0.0)
    # 单边可靠：直接采用可靠边的辐照度（不做尺度混用）
    blended_irr = np.where(only_a, irr_a, blended_irr)
    blended_irr = np.where(only_b, irr_b, blended_irr)

    # 两张都不可靠：高光截断取较大者（保住尽量多的高光层次），
    # 暗部截断取较小者（避免被另一张的本底噪声抬亮）
    both_high = high_a & high_b & neither
    both_shadow = (~high_a) & (~high_b) & neither
    blended_irr = np.where(both_high, np.maximum(irr_a, irr_b), blended_irr)
    blended_irr = np.where(both_shadow, np.minimum(irr_a, irr_b), blended_irr)
    # 一边高光一边暗部等混合截断：取均值，保证确定性
    mixed_clip = neither & ~both_high & ~both_shadow
    blended_irr = np.where(mixed_clip, 0.5 * (irr_a + irr_b), blended_irr)

    source = np.full((h, w, c), SRC_NONE, dtype=object)
    source[both] = SRC_BOTH
    source[only_a] = SRC_A_ONLY
    source[only_b] = SRC_B_ONLY
    # neither 保留 SRC_NONE，高/低截断定性在区域图与报告中单独给出
    return blended_irr, source


def fuse(
    img_a: LoadedImage,
    img_b: LoadedImage,
    reference: str,
    config: FusionConfig | None = None,
) -> FusionResult:
    """执行融合。reference 为 "A" 或 "B"。"""
    cfg = config or FusionConfig()
    if reference not in ("A", "B"):
        raise ValueError(f"参考图必须是 'A' 或 'B'，当前为 {reference!r}")

    lin_a, lin_b = img_a.linear, img_b.linear
    t_a, t_b = img_a.exposure, img_b.exposure
    rel_a, high_a, shadow_a = reliability_masks(lin_a)
    rel_b, high_b, shadow_b = reliability_masks(lin_b)

    irr_a = lin_a / t_a
    irr_b = lin_b / t_b

    # 1) 运动检测（在统一辐照度尺度上比较）
    motion_alpha = detect_motion(
        irr_a,
        irr_b,
        rel_a,
        rel_b,
        diff_threshold=cfg.diff_threshold,
        min_component_area=cfg.min_component_area,
        dilate_radius=cfg.motion_dilate_radius,
        feather_radius=cfg.motion_feather_radius,
    )

    # 2) 无可靠曝光区域
    high_mask, shadow_mask = unreliable_regions(
        rel_a, high_a, shadow_a,
        rel_b, high_b, shadow_b,
        min_component_area=cfg.unreliable_min_area,
    )

    # 3) 静态融合（结果先以单位曝光辐照度表示）
    static_irr, channel_source = _blend_static(
        lin_a, lin_b, rel_a, rel_b, high_a, high_b, t_a, t_b
    )

    # 4) 换算到参考图曝光尺度：让静态色块在输出里的相对亮度次序与参考一致，
    #    且换参考图时该次序不变（同一辐照度 × 不同曝光时间只是整体线性缩放）
    t_ref = t_a if reference == "A" else t_b
    ref_lin = lin_a if reference == "A" else lin_b
    static_lin = static_irr * t_ref

    # 5) 运动区取参考图，羽化 alpha 过渡。
    # 注意这里不做 clip：超范围的线性值保留真实辐照度信息，
    # 仅在编码成 sRGB PNG 时由 imaging.save_srgb_png 裁剪，
    # 便于报告与测试在辐照度域核对。
    alpha = motion_alpha[..., None]
    fused_lin = static_lin * (1.0 - alpha) + ref_lin * alpha

    # 6) 像素级来源标签（运动区记参考图；静态区按通道来源归纳）
    pixel_source = _summarize_pixel_source(channel_source, motion_alpha, reference)

    return FusionResult(
        fused_linear=fused_lin,
        motion_alpha=motion_alpha,
        high_mask=high_mask,
        shadow_mask=shadow_mask,
        channel_source=channel_source,
        pixel_source=pixel_source,
        reference=reference,
        exposure_a=t_a,
        exposure_b=t_b,
        config=cfg,
    )


def _summarize_pixel_source(
    channel_source: np.ndarray,
    motion_alpha: np.ndarray,
    reference: str,
) -> np.ndarray:
    """把每通道来源投票归纳为像素级标签。

    每通道四选一（A+B / A-only / B-only / none），像素取多数票；
    运动区（含羽化带内侧）整块记为参考图来源。
    """
    h, w = channel_source.shape[:2]
    tags = (SRC_BOTH, SRC_A_ONLY, SRC_B_ONLY, SRC_NONE)
    counts = np.stack([(channel_source == t).sum(axis=2) for t in tags], axis=2)
    # argmax 平手时按 tags 顺序优先：都可靠 > 仅A > 仅B > 无
    out = np.asarray(tags, dtype=object)[counts.argmax(axis=2)]
    moving = motion_alpha > 0.5
    out[moving] = f"ref-{reference}"
    return out


def save_fused(result: FusionResult, path: str) -> None:
    save_srgb_png(path, result.fused_linear)
