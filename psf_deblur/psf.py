"""点扩散核(PSF)的读取、校验、归一与 FFT 放置。

坐标约定(全工具统一, 样例生成与复原共用):
  PSF 数组 P 形状 (ph, pw), 配置 origin=[oy, ox] 给出**点光源锚点**在 P 中的像素坐标
  (即理想点像落在核裁剪图的哪个位置; 可以不在中心)。
  P[i, j] 表示相对锚点偏移 (dy=i-oy, dx=j-ox) 处的响应。
  正向模型: g[y, x] = sum_{i,j} P[i,j] * f[y-(i-oy), x-(j-ox)]。

FFT 放置时把 P[i,j] 放到循环网格下标 ((i-oy) mod Ny, (j-ox) mod Nx),
则 ifft2(fft(f) * fft(K)) 正是上述模型(网格足够大、边界延拓吸收卷绕)。
"""
from __future__ import annotations

import os
import numpy as np

from .config import ConfigError
from .imgio import read_gray


class PSFError(ConfigError):
    pass


def load_kernel_array(path: str) -> np.ndarray:
    """读取核文件。支持灰度 PNG(8/16 位)、.npy、.csv/.txt 空白矩阵。"""
    low = path.lower()
    if low.endswith(".npy"):
        arr = np.load(path, allow_pickle=False)
        if arr.ndim != 2:
            raise PSFError(f"核 .npy 必须是二维数组, 得到 shape={arr.shape}")
        return arr.astype(np.float64)
    if low.endswith((".csv", ".txt", ".tsv")):
        try:
            with open(path, "r", encoding="utf-8") as f:
                first = f.readline()
            if "\t" in first:
                delimiter = "\t"
            elif "," in first:
                delimiter = ","
            else:
                delimiter = None  # 纯空白分隔
            arr = np.loadtxt(path, delimiter=delimiter)
        except Exception as e:  # noqa: BLE001
            raise PSFError(f"无法从文本读取核矩阵 {path}: {e}") from e
        if arr.ndim == 1:  # 单行
            arr = arr[None, :]
        return arr.astype(np.float64)
    # 默认按 PNG 灰度图读取
    p, bit, meta = read_gray(path)
    return p.astype(np.float64)


def validate_origin(origin: tuple[int, int], ph: int, pw: int) -> None:
    oy, ox = origin
    if not (0 <= oy < ph and 0 <= ox < pw):
        raise PSFError(
            f"核原点配置 [oy={oy}, ox={ox}] 超出核可用范围: 核形状为 {ph}×{pw}, "
            f"合法原点行 oy∈[0,{ph - 1}]、列 ox∈[0,{pw - 1}]。"
            f"请检查 config.origin 或核文件裁剪范围。"
        )


def validate_and_normalize_psf(
    raw: np.ndarray,
    origin: tuple[int, int],
    normalization: str = "sum",
) -> tuple[np.ndarray, dict]:
    """校验核并归一到单位能量。

    返回 (归一化后的核 float64, 诊断信息)。
    任何空核 / 负值得 / 零能量 / 原点越界都抛出 PSFError(消息可直接进报告)。
    """
    diag: dict = {}
    if raw is None or raw.size == 0 or raw.ndim != 2 or raw.shape[0] == 0 or raw.shape[1] == 0:
        raise PSFError("空核: 核文件读取后为空或维度为 0(请检查路径与文件内容)。")
    if not np.isfinite(raw).all():
        n_bad = int((~np.isfinite(raw)).sum())
        raise PSFError(f"核包含非有限值(NaN/Inf) {n_bad} 个, 点扩散核必须是有限数值。")

    ph, pw = raw.shape
    diag["shape"] = [ph, pw]
    diag["raw_min"] = float(raw.min())
    diag["raw_max"] = float(raw.max())
    diag["raw_sum"] = float(raw.sum())
    diag["raw_l2"] = float(np.sqrt((raw * raw).sum()))

    neg_mask = raw < 0
    n_neg = int(neg_mask.sum())
    if n_neg > 0:
        ys, xs = np.nonzero(neg_mask)
        k = min(5, n_neg)
        examples = [
            f"({int(ys[t])},{int(xs[t])})={float(raw[ys[t], xs[t]]):.6g}"
            for t in range(k)
        ]
        raise PSFError(
            f"核包含负值: 共 {n_neg} 个负像素, 最小值 {float(raw.min()):.6g}; "
            f"例如 {', '.join(examples)}。点光源参考的 PSF 应为非负能量分布; "
            f"若核来自去背景处理, 请先做非负化或改用原始点光源裁剪图。"
        )

    if diag["raw_sum"] <= 0:
        raise PSFError(
            "空核/零能量核: 核所有像素均为 0(求和=0), 无法归一化, 也无法用于复原。"
        )

    validate_origin(origin, ph, pw)

    p = raw.copy()
    if normalization == "l2":
        norm = float(np.sqrt((p * p).sum()))
        p = p / norm
        diag["normalization"] = "l2(‖p‖₂=1)"
    else:
        p = p / float(p.sum())
        diag["normalization"] = "sum(Σp=1, 保持直流增益/亮度)"
    diag["norm_sum"] = float(p.sum())
    diag["norm_l2"] = float(np.sqrt((p * p).sum()))
    diag["origin"] = [int(origin[0]), int(origin[1])]
    # 各方向支撑半径(相对锚点的偏移范围), 用于边界影响带与 padding 选择
    oy, ox = origin
    diag["reach"] = {
        "top": int(ph - 1 - oy),    # dy 最大正偏移 -> 输出像素需要上方? 见 conv 文档
        "bottom": int(oy),
        "left": int(pw - 1 - ox),
        "right": int(ox),
    }
    return p, diag


def load_psf_for_config(cfg) -> tuple[np.ndarray, dict]:
    """Config → (归一化 PSF, 诊断)。"""
    raw = load_kernel_array(cfg.psf_path)
    return validate_and_normalize_psf(raw, cfg.origin, cfg.psf_normalization)
