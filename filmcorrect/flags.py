"""问题像素的位掩码定义、原因名称与问题图配色。

掩码是 ``uint8`` 二维数组，每个像素按位记录不可靠原因；
``write_mask_png`` 直接把它存成 8 位灰度 PNG（取值即位标志），
``colorize_mask`` 生成同尺寸 RGB 问题区域图。两者与原图逐像素对齐。
"""

from __future__ import annotations

import numpy as np

# 位标志（可组合；单字节内足够）
FLAG_LOW_FLAT = 1 << 0        # 亮场与暗场太接近，平场信号不足
FLAG_DARK_SAT = 1 << 1        # 一张或多张暗场在该像素饱和/削顶
FLAG_LIGHT_SAT = 1 << 2       # 一张或多张亮场在该像素饱和/削顶
FLAG_EDGE_MISSING = 1 << 3    # 校准图缺边/边缘无有效覆盖（黑边、过暗边角）
FLAG_LOW_SUPPORT = 1 << 4     # 参与合成的校准帧太少或帧间严重不一致
FLAG_SOURCE_CLIP = 1 << 5     # 底片自身在该像素撞到 0 或满量程（削波/坏点）

ALL_FLAGS = (
    FLAG_LOW_FLAT,
    FLAG_DARK_SAT,
    FLAG_LIGHT_SAT,
    FLAG_EDGE_MISSING,
    FLAG_LOW_SUPPORT,
    FLAG_SOURCE_CLIP,
)

# 机器可读名称（写入 manifest / CSV）
REASON_NAMES: dict[int, str] = {
    FLAG_LOW_FLAT: "low_flat_signal",
    FLAG_DARK_SAT: "dark_saturated",
    FLAG_LIGHT_SAT: "light_saturated",
    FLAG_EDGE_MISSING: "calibration_edge_missing",
    FLAG_LOW_SUPPORT: "low_frame_support",
    FLAG_SOURCE_CLIP: "negative_clipped",
}

# RGB 问题图配色（黑底；多原因叠加时按 _DISPLAY_PRIORITY 取最高优先级颜色）
REASON_COLORS: dict[int, tuple[int, int, int]] = {
    FLAG_LIGHT_SAT: (255, 226, 0),    # 黄：亮场饱和
    FLAG_DARK_SAT: (255, 153, 0),     # 橙：暗场饱和
    FLAG_SOURCE_CLIP: (255, 255, 255),  # 白：底片削波/坏点
    FLAG_LOW_SUPPORT: (255, 0, 255),  # 品红：帧支持不足
    FLAG_LOW_FLAT: (235, 45, 45),     # 红：亮暗场过于接近
    FLAG_EDGE_MISSING: (56, 176, 255),  # 蓝：缺边/过暗边角
}

# 配色优先级：越靠前越优先显示（位掩码 PNG 仍保留全部原因）
_DISPLAY_PRIORITY = (
    FLAG_LIGHT_SAT,
    FLAG_DARK_SAT,
    FLAG_SOURCE_CLIP,
    FLAG_LOW_SUPPORT,
    FLAG_LOW_FLAT,
    FLAG_EDGE_MISSING,
)


def count_reasons(mask: np.ndarray) -> dict[str, int]:
    """统计每种原因命中的像素数（一个像素可计入多个原因）。"""
    out: dict[str, int] = {}
    for flag in ALL_FLAGS:
        name = REASON_NAMES[flag]
        out[name] = int(np.count_nonzero(mask & flag))
    out["problem_total"] = int(np.count_nonzero(mask != 0))
    out["total_pixels"] = int(mask.size)
    return out


def colorize_mask(mask: np.ndarray) -> np.ndarray:
    """把位掩码渲染成 HxWx3 的 uint8 RGB 问题区域图（与输入同尺寸）。"""
    rgb = np.zeros(mask.shape + (3,), dtype=np.uint8)
    for flag in _DISPLAY_PRIORITY:
        color = np.array(REASON_COLORS[flag], dtype=np.uint8)
        rgb[mask & flag != 0] = color
    return rgb
