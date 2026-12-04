"""YUV->RGB 转换的矩阵/范围定义与色彩数学。

矩阵系数取自 ITU-R BT.601 (625/525 行统一系数, 即 JFIF 使用的那一组)
与 ITU-R BT.709。有限范围 (TV/ MPEG) 与全范围 (PC/JPEG) 的归一化
常数按 8 位量化定义；本工具只接受 8 位输入。

所有转换都用 float64 计算，最后按 +0.5 截断取整到 0..255 的整数，
PNG 与 JSON 报告里的 RGB 都来自同一取整结果，保证对得上。
"""

from __future__ import annotations

import numpy as np

# ---------------------------------------------------------------------------
# 范围（量化方式）
# ---------------------------------------------------------------------------

RANGE_LIMITED = "limited"   # TV/MPEG 范围: Y 16..235, C 16..240
RANGE_FULL = "full"         # PC/JPEG 范围: Y/C 均为 0..255

# 8 位量化常数
LIMITED_Y_MIN, LIMITED_Y_MAX = 16, 235
LIMITED_C_MIN, LIMITED_C_MAX = 16, 240
FULL_MIN, FULL_MAX = 0, 255


def range_constants(sample_range: str) -> dict:
    """返回某范围下 Y/C 的归一化常数（8 位）。"""
    if sample_range == RANGE_LIMITED:
        return {
            "y_min": LIMITED_Y_MIN,
            "y_max": LIMITED_Y_MAX,
            "c_min": LIMITED_C_MIN,
            "c_max": LIMITED_C_MAX,
            "y_scale": 255.0 / (LIMITED_Y_MAX - LIMITED_Y_MIN),   # 255/219
            "c_scale": 255.0 / (LIMITED_C_MAX - LIMITED_C_MIN),   # 255/224
            "c_offset": (LIMITED_C_MAX + LIMITED_C_MIN) / 2.0,    # 128
        }
    if sample_range == RANGE_FULL:
        return {
            "y_min": FULL_MIN,
            "y_max": FULL_MAX,
            "c_min": FULL_MIN,
            "c_max": FULL_MAX,
            "y_scale": 255.0 / (FULL_MAX - FULL_MIN),             # 1.0
            "c_scale": 255.0 / (FULL_MAX - FULL_MIN),             # 1.0
            "c_offset": 128.0,
        }
    raise ValueError(f"未知范围: {sample_range!r}")


# ---------------------------------------------------------------------------
# 矩阵（原色 + 白点）。Kr/Kg/Kb 为亮度组成系数，Kg = 1 - Kr - Kb。
# ---------------------------------------------------------------------------

MATRIX_BT601 = "bt601"
MATRIX_BT709 = "bt709"

MATRIX_COEFFICIENTS = {
    # ITU-R BT.601-7 §2.5.1（与 JFIF/Rec. ITU-T T.871 相同）
    MATRIX_BT601: {"Kr": 0.299, "Kb": 0.114},
    # ITU-R BT.709-6 §3
    MATRIX_BT709: {"Kr": 0.2126, "Kb": 0.0722},
}

MATRIX_LABELS = {
    MATRIX_BT601: "BT.601",
    MATRIX_BT709: "BT.709",
}
RANGE_LABELS = {
    RANGE_LIMITED: "有限范围 (16-235)",
    RANGE_FULL: "全范围 (0-255)",
}


def _yuv_to_rgb_matrix(matrix: str, sample_range: str) -> np.ndarray:
    """构造 3x3 转换矩阵，输入/输出均为归一化后的分量。

    输入列向量 [Y', Cb, Cr]（已减去 128 偏移并按各自范围归一化到
    与 RGB 同尺度的数值），输出 [R, G, B]。
    """
    coeff = MATRIX_COEFFICIENTS[matrix]
    kr, kb = coeff["Kr"], coeff["Kb"]
    kg = 1.0 - kr - kb

    # R = Y' +                 2*(1-Kr)   * Cr
    # B = Y' +   2*(1-Kb)*Cb
    # G = Y' - 2*Kb*(1-Kb)/Kg * Cb - 2*Kr*(1-Kr)/Kg * Cr
    r_cr = 2.0 * (1.0 - kr)
    b_cb = 2.0 * (1.0 - kb)
    g_cb = -2.0 * kb * (1.0 - kb) / kg
    g_cr = -2.0 * kr * (1.0 - kr) / kg

    return np.array(
        [
            [1.0, 0.0, r_cr],
            [1.0, g_cb, g_cr],
            [1.0, b_cb, 0.0],
        ],
        dtype=np.float64,
    )


def convert_yuv_to_rgb(
    y: np.ndarray,
    cb: np.ndarray,
    cr: np.ndarray,
    matrix: str,
    sample_range: str,
) -> tuple[np.ndarray, np.ndarray]:
    """把已上采样到全分辨率的 8 位 Y/Cb/Cr 平面按指定解释转成 RGB。

    参数:
        y, cb, cr: 形状均为 (H, W) 的 uint8 数组（cb/cr 已上采样）。
        matrix: MATRIX_BT601 / MATRIX_BT709。
        sample_range: RANGE_LIMITED / RANGE_FULL。

    返回:
        (rgb_uint8, rgb_float)
        rgb_uint8: (H, W, 3) uint8，取整截断后的值，PNG/报告均用它；
        rgb_float: (H, W, 3) float64，截断前的线性计算结果，用于统计。
    """
    if y.shape != cb.shape or y.shape != cr.shape:
        raise ValueError("Y/Cb/Cr 平面尺寸不一致（色度应已上采样）")
    if y.dtype != np.uint8:
        raise ValueError(f"仅支持 8 位输入，收到 dtype={y.dtype}")

    rc = range_constants(sample_range)
    yf = (y.astype(np.float64) - rc["y_min"]) * rc["y_scale"]
    cbf = (cb.astype(np.float64) - rc["c_offset"]) * rc["c_scale"]
    crf = (cr.astype(np.float64) - rc["c_offset"]) * rc["c_scale"]

    m = _yuv_to_rgb_matrix(matrix, sample_range)
    flat = np.stack(
        [yf.reshape(-1), cbf.reshape(-1), crf.reshape(-1)], axis=1
    )
    rgb_float = flat @ m.T
    h, w = y.shape
    rgb_float = rgb_float.reshape(h, w, 3)

    # 统计必须在取整之前做：254.6 与 300.0 都被截到 255，但含义不同
    rgb_uint8 = np.clip(np.floor(rgb_float + 0.5), 0, 255).astype(np.uint8)
    return rgb_uint8, rgb_float


def clipping_stats(rgb_float: np.ndarray) -> dict:
    """统计截断（clamp 到 0..255）的像素/分量数量。"""
    total_components = rgb_float.size
    total_pixels = rgb_float.shape[0] * rgb_float.shape[1]
    low = rgb_float < 0.0
    high = rgb_float > 255.0
    any_mask = low | high
    per_channel = {}
    for idx, name in enumerate(("R", "G", "B")):
        per_channel[name] = {
            "below_0": int(np.count_nonzero(low[..., idx])),
            "above_255": int(np.count_nonzero(high[..., idx])),
            "min_float": float(rgb_float[..., idx].min()),
            "max_float": float(rgb_float[..., idx].max()),
        }
    return {
        "pixels_with_any_clipped_channel": int(np.count_nonzero(any_mask.any(axis=2))),
        "total_pixels": int(total_pixels),
        "components_clipped": int(np.count_nonzero(any_mask)),
        "total_components": int(total_components),
        "per_channel": per_channel,
    }
