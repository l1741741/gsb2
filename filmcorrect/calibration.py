"""暗场/亮场的稳健合成与校准可靠性掩码。

校正模型（全部在归一化 [0,1] 浮点域计算，8/16 位等价）：

    D(x,y) = 暗场稳健主图（相机偏置 + 暗电流空间分布）
    L(x,y) = 亮场稳健主图（灯箱照度 × 相机/镜头不均匀 + 偏置）
    F(x,y) = L - D               # 纯照明场（平场信号）
    C(x,y) = (I - D) / F * R     # 校正后的底片密度传递，R = 参考平场电平

多张校准图里某一张偶然带尘点时：
1. 逐像素中位数 + MAD 截尾，使单帧离群值不进入主图；
2. 再做逐帧空间离群检测（尘点是局部强残差），把该帧尘点邻域剔除；
3. 主图取“被采纳帧”的均值，帧数不足/帧间不一致会写入问题掩码。

因此一张脏校准帧不会通过均值扩散到所有底片的同一位置。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from .errors import CalibrationError, SizeMismatchError
from .flags import (
    FLAG_DARK_SAT,
    FLAG_EDGE_MISSING,
    FLAG_LIGHT_SAT,
    FLAG_LOW_FLAT,
    FLAG_LOW_SUPPORT,
)
from .plan import RunOptions
from .pngcodec import png_info, read_gray_png


@dataclass
class Calibration:
    group: str
    shape: tuple[int, int]          # (H, W)，与底片一致
    dark_master: np.ndarray         # float64 [0,1]
    light_master: np.ndarray
    flat: np.ndarray                # L - D
    reference: float                # R：平场参考电平
    flat_floor: float               # 低平场判定阈值（归一化）
    mask: np.ndarray                # uint8 组级问题位掩码
    dark_count: int
    light_count: int
    dark_bits: list[int] = field(default_factory=list)
    light_bits: list[int] = field(default_factory=list)
    light_gain_factors: list[float] = field(default_factory=list)
    accepted_dark_counts: np.ndarray | None = None
    accepted_light_counts: np.ndarray | None = None
    mask_counts: dict[str, int] = field(default_factory=dict)


def _dilate4(mask: np.ndarray) -> np.ndarray:
    """四邻域二值膨胀一次（覆盖尘点边缘的模糊像素）。"""
    out = mask.copy()
    out[1:, :] |= mask[:-1, :]
    out[:-1, :] |= mask[1:, :]
    out[:, 1:] |= mask[:, :-1]
    out[:, :-1] |= mask[:, 1:]
    return out


def robust_master(
    stack: np.ndarray,
    saturated: np.ndarray | None = None,
    *,
    clip_k: float = 6.0,
    mad_floor: float = 0.002,
    spatial_floor: float = 0.02,
    spatial_k: float = 8.0,
) -> tuple[np.ndarray, np.ndarray]:
    """把 N×H×W 的归一化栈合成为稳健主图。

    返回 ``(master, accepted_count)``。算法：逐像素中位数 → MAD 稳健截尾 →
    逐帧全局尺度的空间离群点剔除（尘点/坏点）→ 采纳帧均值；
    某像素全部被拒时回退中位数。
    """
    n = stack.shape[0]
    med = np.median(stack, axis=0)
    resid = stack - med[None, :, :]

    mad = np.median(np.abs(resid), axis=0)
    pixel_thr = np.maximum(clip_k * 1.4826 * mad, mad_floor)
    accepted = np.abs(resid) <= pixel_thr[None, :, :]

    if saturated is not None:
        accepted &= ~saturated

    # 逐帧空间离群检测：残差的全局稳健尺度对稀疏尘点不敏感
    global_scale = 1.4826 * float(np.median(np.abs(resid)))
    spatial_thr = max(spatial_k * global_scale, spatial_floor)
    for f in range(n):
        bad = np.abs(resid[f]) > spatial_thr
        if np.any(bad):
            accepted[f] &= ~_dilate4(bad)

    counts = accepted.sum(axis=0)
    master = (np.where(accepted, stack, 0.0).sum(axis=0)
              / np.maximum(counts, 1))
    fell_back = counts == 0
    if np.any(fell_back):
        master = master.copy()
        master[fell_back] = med[fell_back]
    return master.astype(np.float64), counts.astype(np.int16)


def read_normalized_stack(paths: list[Path], expected_shape: tuple[int, int]
                          ) -> tuple[np.ndarray, list[int]]:
    """读取一组灰度 PNG 并归一化到各自满量程；同时校验尺寸。"""
    arrs: list[np.ndarray] = []
    bits: list[int] = []
    h, w = expected_shape
    for p in paths:
        info = png_info(p)
        if (info["height"], info["width"]) != (h, w):
            raise SizeMismatchError(
                f"尺寸不匹配：{p} 为 {info['width']}x{info['height']}，"
                f"本组底片/校准要求 {w}x{h}。按要求拒绝校正，"
                "不会拉伸任何校准图。"
            )
        arr, bit = read_gray_png(p)
        maxv = float((1 << bit) - 1)
        arrs.append(arr.astype(np.float64) / maxv)
        bits.append(bit)
    return np.stack(arrs, axis=0), bits


def check_group_shapes(group_name: str, darks: list[Path], lights: list[Path],
                       jobs_sources: list[Path]) -> tuple[int, int]:
    """读取组内所有 PNG 的 IHDR，强制全部同尺寸；返回 (H, W)。"""
    ref: tuple[int, int] | None = None
    for p in [*darks, *lights, *jobs_sources]:
        info = png_info(p)
        shape = (info["height"], info["width"])
        if info["color_type"] != 0 or info["bit_depth"] not in (8, 16):
            raise SizeMismatchError(
                f"{p} 不是受支持的 8/16 位灰度 PNG"
                f"（color_type={info['color_type']}, bit_depth={info['bit_depth']}）"
            )
        if ref is None:
            ref = shape
        elif shape != ref:
            raise SizeMismatchError(
                f"校准组 {group_name!r} 内尺寸不一致：{p} 为 "
                f"{info['width']}x{info['height']}，基准为 {ref[1]}x{ref[0]}。"
                "按需求拒绝执行；请重新导出同尺寸校准图，工具不会拉伸校准图。"
            )
    assert ref is not None
    return ref


def _align_light_gain(stack: np.ndarray) -> tuple[np.ndarray, list[float]]:
    """对每张亮场做保守的全局增益对齐（仅标量，不做任何空间拉伸）。

    以中位数主图的中心区域为基准估计每张帧的增益并钳制在 [0.8, 1.25]，
    用于容忍个别亮场曝光轻微不一致；系数会写入运行清单。
    """
    n, h, w = stack.shape
    med = np.median(stack, axis=0)
    core = np.zeros((h, w), dtype=bool)
    core[h // 5 : (4 * h) // 5, w // 5 : (4 * w) // 5] = True
    core &= med > 0.2
    aligned = stack.copy()
    factors: list[float] = []
    for f in range(n):
        if np.count_nonzero(core) < 16:
            factors.append(1.0)
            continue
        ratio = med[core] / np.maximum(stack[f][core], 1e-6)
        g = float(np.median(ratio))
        g = min(1.25, max(0.8, g))
        aligned[f] = stack[f] * g
        factors.append(round(g, 6))
    return aligned, factors


def build_calibration(group_name: str, darks: list[Path], lights: list[Path],
                      shape: tuple[int, int], opts: RunOptions) -> Calibration:
    """构建一个校准组的暗/亮主图与组级问题掩码。"""
    h, w = shape
    dark_stack, dark_bits = read_normalized_stack(darks, shape)
    light_stack_raw, light_bits = read_normalized_stack(lights, shape)

    dark_sat = dark_stack >= opts.sat_frac
    light_sat = light_stack_raw >= opts.sat_frac

    d_master, d_counts = robust_master(dark_stack, saturated=dark_sat)

    gain_factors: list[float] = []
    light_stack = light_stack_raw
    if opts.align_light_gain and len(lights) >= 2:
        light_stack, gain_factors = _align_light_gain(light_stack_raw)
    l_master, l_counts = robust_master(light_stack, saturated=light_sat)

    flat = l_master - d_master
    positive = flat[flat > 0]
    if positive.size < max(16, flat.size // 1000):
        raise CalibrationError(
            f"校准组 {group_name!r} 的亮场与暗场几乎重合（有效平场信号像素过少），"
            "无法可靠扣除不均匀；请检查暗场/亮场拍摄条件。"
        )
    reference = float(np.median(positive))
    if not np.isfinite(reference) or reference <= 1e-6:
        raise CalibrationError(
            f"校准组 {group_name!r} 的平场参考电平异常（R={reference}），拒绝校正。"
        )
    flat_floor = max(opts.flat_min_ratio * reference, opts.flat_min_abs)

    mask = np.zeros((h, w), dtype=np.uint8)

    low_flat = flat <= flat_floor
    mask[low_flat] |= FLAG_LOW_FLAT

    mask[np.any(dark_sat, axis=0)] |= FLAG_DARK_SAT
    mask[np.any(light_sat, axis=0)] |= FLAG_LIGHT_SAT

    # 缺边 / 过暗边角：外缘带内平场偏弱，或最外侧若干行/列整体几乎无信号
    edge_margin = opts.edge_margin
    if edge_margin < 0:
        edge_margin = max(4, int(round(0.02 * min(h, w))))
    if edge_margin > 0:
        border = np.zeros((h, w), dtype=bool)
        m = min(edge_margin, h // 2, w // 2)
        border[:m, :] = True
        border[-m:, :] = True
        border[:, :m] = True
        border[:, -m:] = True
        edge_weak = border & (flat < opts.edge_flat_ratio * reference)

        hard_border = np.zeros((h, w), dtype=bool)
        dead_line = 0.05 * reference
        for i in range(m):
            if float(np.median(flat[i, :])) < dead_line:
                hard_border[i, :] = True
            if float(np.median(flat[h - 1 - i, :])) < dead_line:
                hard_border[h - 1 - i, :] = True
            if float(np.median(flat[:, i])) < dead_line:
                hard_border[:, i] = True
            if float(np.median(flat[:, w - 1 - i])) < dead_line:
                hard_border[:, w - 1 - i] = True
        mask[edge_weak | hard_border] |= FLAG_EDGE_MISSING

    # 帧支持不足：帧数 >=2 但某像素被采纳的帧不足一半（且至少 1 帧被拒）
    low_support = np.zeros((h, w), dtype=bool)
    if len(darks) >= 2:
        need_d = (len(darks) + 1) // 2
        low_support |= (d_counts < need_d) & (d_counts < len(darks))
    if len(lights) >= 2:
        need_l = (len(lights) + 1) // 2
        low_support |= (l_counts < need_l) & (l_counts < len(lights))
    mask[low_support] |= FLAG_LOW_SUPPORT

    from .flags import count_reasons
    cal = Calibration(
        group=group_name,
        shape=shape,
        dark_master=d_master,
        light_master=l_master,
        flat=flat,
        reference=reference,
        flat_floor=float(flat_floor),
        mask=mask,
        dark_count=len(darks),
        light_count=len(lights),
        dark_bits=dark_bits,
        light_bits=light_bits,
        light_gain_factors=gain_factors,
        accepted_dark_counts=d_counts,
        accepted_light_counts=l_counts,
        mask_counts=count_reasons(mask),
    )
    return cal
