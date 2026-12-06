"""测量参数与质量门限。

所有门限均以归一化线性强度 (0~1) 或像素为单位, 与位深无关;
命令行可覆盖其中常用项, 其余保持固定以保证多支镜头按同一口径比较。
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class MeasurementConfig:
    # ---- ESF 重采样 ----
    # 每个输入像素的采样箱数 (ISO 12233 推荐 4)。
    bins_per_pixel: int = 4
    # 单个采样箱至少落入多少像素才纳入 ESF, 不足的边缘箱丢弃。
    min_bin_count: int = 4
    # 有效 ESF 至少包含多少个采样箱, 否则判不可测。
    min_valid_bins: int = 16
    # 有效边长 (沿边方向的实际像素数) 下限。
    min_edge_length_px: float = 12.0

    # ---- 边拟合 ----
    # 近水平/近垂直判定: 边与坐标轴夹角不超过该度数才接受。
    max_edge_angle_deg: float = 10.0
    # 亚像素边位置逐行(列)拟合的最小决定系数 R^2。
    min_fit_r2: float = 0.8

    # ---- 质量门限 ----
    # 明暗两侧中位数之差 (归一化) 低于该值 -> 对比不足。
    min_contrast: float = 0.10
    # 任一侧的相对标准差 (标准差/全量程) 超过该值且对比度不高 -> 平坦度异常。
    max_side_relative_std: float = 0.10
    # 达到该归一化强度视为触顶; 低于 (1-该值) 视为触底。
    saturation_level: float = 0.99
    # 触顶或触底像素占比超过该值 -> 严重饱和。
    max_saturation_fraction: float = 0.05

    # ---- 双条边检查 ----
    # 梯度投影中第二峰相对主峰的高度比超过该值 -> 框内存在两条可比强度的边。
    double_edge_peak_ratio: float = 0.5
    # 第二峰与主峰的最小间距 (像素), 避免把单峰的展宽误判成两条边。
    double_edge_min_separation_px: float = 2.0

    # ---- MTF ----
    # 报告/插值使用的最高频率 (每像素周期数); 0.5 即奈奎斯特。
    max_frequency_cpp: float = 0.5
    # 可用频率上限的噪声门限: MTF 首次低于该值后不再外推。
    mtf_noise_floor: float = 0.05

    # ---- 选框 ----
    # 选框过小时直接拒绝 (宽、高都需不小于该像素数)。
    min_roi_size: int = 8
