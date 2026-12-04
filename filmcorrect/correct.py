"""逐张底片校正、问题像素处置、整组黑白点与反相。"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .calibration import Calibration
from .flags import FLAG_SOURCE_CLIP


@dataclass
class GroupPoints:
    """整组共用的反相黑白点。

    坐标约定：所有点都先在「校正后的底片方向归一化图」 ``C`` 上定义，
    反相域为 ``inv = 1 - C``（底片暗端=密度高→正片白）。

    - ``black_inv``：inv 域中映射到正片输出 0（黑）的电平，
      对应底片域较亮（片基透明）的一端；
    - ``white_inv``：inv 域中映射到正片输出满量程（白）的电平，
      对应底片域较暗（密度高）的一端。

    整组只计算/指定一次，所有底片的 16 位/8 位输出与 8 位预览都走同一变换。
    """

    group: str
    bit_depth: int
    black_inv: float
    white_inv: float
    black_pct: float
    white_pct: float
    source: str  # "percentiles" | "fixed" | "degenerate_fallback"
    sample_count: int = 0

    @property
    def max_dn(self) -> int:
        return (1 << self.bit_depth) - 1

    @property
    def neg_black_dn(self) -> float:
        """校正后底片域中映射到正片黑的 DN（亮端）。"""
        return (1.0 - self.black_inv) * self.max_dn

    @property
    def neg_white_dn(self) -> float:
        """校正后底片域中映射到正片白的 DN（暗端）。"""
        return (1.0 - self.white_inv) * self.max_dn

    def to_manifest(self) -> dict:
        return {
            "scope": f"group:{self.group}",
            "bit_depth": self.bit_depth,
            "domain": "inverted_corrected_negative_normalized",
            "black_point_norm": round(self.black_inv, 8),
            "white_point_norm": round(self.white_inv, 8),
            "black_point_in_corrected_negative_dn": round(self.neg_black_dn, 3),
            "white_point_in_corrected_negative_dn": round(self.neg_white_dn, 3),
            "black_percentile": self.black_pct,
            "white_percentile": self.white_pct,
            "source": self.source,
            "sample_pixels": self.sample_count,
            "transform": "positive = clip(((1 - C) - black_point_norm) "
                         "/ (white_point_norm - black_point_norm), 0, 1)",
        }


def source_clip_flags(img_u: np.ndarray, max_dn: int) -> np.ndarray:
    """底片自身撞到 0 / 满量程的像素（削波或坏点），返回位掩码。"""
    flags = np.zeros(img_u.shape, dtype=np.uint8)
    flags[(img_u == 0) | (img_u == max_dn)] |= FLAG_SOURCE_CLIP
    return flags


def correct_negative(img_u: np.ndarray, bit_depth: int,
                    cal: Calibration) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """执行暗场扣除 + 亮场除法。

    返回 ``(C, img_flags, problem_bool)``：
    - ``C``：校正后的底片方向浮点图（归一化，未做问题像素处置）；
    - ``img_flags``：组级校准掩码与本张底片削波标志的按位或；
    - ``problem_bool``：不可靠像素布尔图（与原图同坐标）。
    """
    max_dn = (1 << bit_depth) - 1
    i_norm = img_u.astype(np.float64) / max_dn

    flat = cal.flat
    # 分母下限取判定阈值与极小量，避免除零；不可靠像素随后由掩码处置
    denom = np.maximum(flat, max(cal.flat_floor, 1e-6))
    c = (i_norm - cal.dark_master) / denom * cal.reference

    src_flags = source_clip_flags(img_u, max_dn)
    img_flags = cal.mask | src_flags
    problem = img_flags != 0
    return c, img_flags, problem


def _shift_zero(a: np.ndarray, dy: int, dx: int) -> np.ndarray:
    """带零填充的平移。"""
    out = np.zeros_like(a)
    h, w = a.shape
    y0, y1 = max(0, dy), min(h, h + dy)
    x0, x1 = max(0, dx), min(w, w + dx)
    sy0, sy1 = max(0, -dy), min(h, h - dy)
    sx0, sx1 = max(0, -dx), min(w, w - dx)
    if y1 > y0 and x1 > x0:
        out[y0:y1, x0:x1] = a[sy0:sy1, sx0:sx1]
    return out


def _box3_sum(a: np.ndarray) -> np.ndarray:
    """3x3 邻域求和（含中心），边界零填充。"""
    s = a.copy()
    for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1),
                   (-1, -1), (-1, 1), (1, -1), (1, 1)):
        s += _shift_zero(a, dy, dx)
    return s


def inpaint_neighborhood(corrected: np.ndarray, problem: np.ndarray,
                         max_iter: int = 256) -> np.ndarray:
    """用可靠邻域逐层补齐问题像素（归一化卷积/洋葱式扩散）。

    每轮把与已填充区域相邻的待补像素设为其 8 邻域已填充值的平均，
    每层向内推进一格；对缺边条、暗角、坏点等局部缺陷足够平滑且坐标不变。
    """
    work = corrected.astype(np.float64, copy=True)
    if not np.any(problem):
        return work
    known = ~problem
    if not np.any(known):
        # 整图都不可靠时没有邻域可用：交回调用方按原值处理
        return work

    filled = known.copy()
    values = np.where(filled, work, 0.0)
    for _ in range(max(1, int(max_iter))):
        count = _box3_sum(filled.astype(np.float64))
        total = _box3_sum(values)
        candidates = (~filled) & (count > 0)
        if not np.any(candidates):
            break
        work[candidates] = total[candidates] / count[candidates]
        filled[candidates] = True
        values = np.where(filled, work, 0.0)

    remaining = ~filled
    if np.any(remaining):
        work[remaining] = float(np.median(work[known]))
    return work


def build_negative_outputs(
    img_u: np.ndarray,
    bit_depth: int,
    c: np.ndarray,
    problem: np.ndarray,
    policy: str,
    inpaint_iterations: int,
) -> np.ndarray:
    """按策略生成底片方向的校正输出（原位深整数数组）。

    - ``keep``：可靠像素写校正值；问题像素**原样保留输入 DN**（精确不变）；
    - ``inpaint``：问题像素用邻域补齐后的校正值。
    """
    if policy not in ("keep", "inpaint"):
        raise ValueError(f"未知 problem_policy: {policy!r}（应为 keep/inpaint）")
    max_dn = (1 << bit_depth) - 1
    dtype = np.uint8 if bit_depth == 8 else np.uint16

    if policy == "keep":
        out = img_u.copy()
        reliable = ~problem
        corrected_dn = np.clip(np.rint(c[reliable] * max_dn), 0, max_dn)
        out[reliable] = corrected_dn.astype(dtype)
        return out

    filled = inpaint_neighborhood(c, problem, max_iter=inpaint_iterations)
    out = np.clip(np.rint(filled * max_dn), 0, max_dn).astype(dtype)
    return out


def estimate_group_points(
    group: str,
    bit_depth: int,
    samples: list[np.ndarray],
    black_pct: float,
    white_pct: float,
    fixed_neg_black_dn: int | None = None,
    fixed_neg_white_dn: int | None = None,
) -> GroupPoints:
    """用组内所有底片的可靠校正像素估计一组共享黑白点（反相域百分位）。"""
    max_dn = (1 << bit_depth) - 1
    if fixed_neg_black_dn is not None and fixed_neg_white_dn is not None:
        bn = float(fixed_neg_black_dn)
        wn = float(fixed_neg_white_dn)
        if not (0 <= wn < bn <= max_dn):
            raise ValueError(
                "强制黑白点需满足 0 <= neg_white_dn < neg_black_dn <= "
                f"{max_dn}（底片域：亮端黑点位 > 暗端白点位），"
                f"收到 black={bn}, white={wn}"
            )
        return GroupPoints(
            group=group, bit_depth=bit_depth,
            black_inv=1.0 - bn / max_dn,
            white_inv=1.0 - wn / max_dn,
            black_pct=black_pct, white_pct=white_pct,
            source="fixed", sample_count=0,
        )

    pooled = np.concatenate([s.reshape(-1) for s in samples if s.size])
    if pooled.size == 0:
        raise ValueError(f"校准组 {group!r} 没有可用于估计黑白点的可靠像素")
    inv = 1.0 - pooled
    black_inv = float(np.quantile(inv, black_pct / 100.0))
    white_inv = float(np.quantile(inv, white_pct / 100.0))
    source = "percentiles"
    if white_inv - black_inv < 1e-6:
        # 图像近乎单一密度：放宽到全量程，避免除零
        black_inv = max(0.0, black_inv - 0.01)
        white_inv = min(1.0, white_inv + 0.01)
        source = "degenerate_fallback"
    return GroupPoints(
        group=group, bit_depth=bit_depth,
        black_inv=black_inv, white_inv=white_inv,
        black_pct=black_pct, white_pct=white_pct,
        source=source, sample_count=int(pooled.size),
    )


def apply_positive(neg_out_u: np.ndarray, bit_depth: int,
                   points: GroupPoints) -> np.ndarray:
    """把底片方向的原位深校正图按整组共享黑白点反相为正片（同深度）。"""
    max_dn = (1 << bit_depth) - 1
    dtype = np.uint8 if bit_depth == 8 else np.uint16
    c = neg_out_u.astype(np.float64) / max_dn
    inv = 1.0 - c
    span = points.white_inv - points.black_inv
    positive = np.clip((inv - points.black_inv) / span, 0.0, 1.0)
    return np.clip(np.rint(positive * max_dn), 0, max_dn).astype(dtype)


def to_preview_uint8(out_u: np.ndarray, bit_depth: int) -> np.ndarray:
    """把任意位深输出转成 8 位预览（线性按满量程缩放，不做额外拉伸）。"""
    max_dn = (1 << bit_depth) - 1
    return np.clip(np.rint(out_u.astype(np.float64) * 255.0 / max_dn),
                   0, 255).astype(np.uint8)


def dn_statistics(arr_u: np.ndarray) -> dict:
    """整数 DN 图的基础统计。"""
    a = arr_u.astype(np.float64)
    return {
        "width": int(arr_u.shape[1]),
        "height": int(arr_u.shape[0]),
        "bit_depth": 8 if arr_u.dtype == np.uint8 else 16,
        "mean": round(float(a.mean()), 4),
        "std": round(float(a.std()), 4),
        "min": int(arr_u.min()),
        "max": int(arr_u.max()),
        "p0_1": round(float(np.quantile(a, 0.001)), 3),
        "p99_9": round(float(np.quantile(a, 0.999)), 3),
    }


def block_mean_cv(arr_u: np.ndarray, grid: int = 16) -> float:
    """把图像分成约 grid×grid 个块，返回块均值的变异系数（衡量空间不均匀）。

    内容会影响该指标，但同一组图校正前后对比时可直接反映梯度/暗角被压低。
    """
    a = arr_u.astype(np.float64)
    h, w = a.shape
    bh = max(1, h // grid)
    bw = max(1, w // grid)
    means = []
    for y in range(0, h - bh + 1, bh):
        for x in range(0, w - bw + 1, bw):
            block = a[y:y + bh, x:x + bw]
            if block.size:
                means.append(float(block.mean()))
    means_arr = np.asarray(means)
    m = means_arr.mean()
    if m <= 0:
        return 0.0
    return round(float(means_arr.std() / m), 6)
