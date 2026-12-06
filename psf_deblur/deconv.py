"""带正则约束的频域复原(Tikhonov / 正则化最小二乘)。

模型(在延拓后的 FFT 网格上):  Y = H X + N
解:  X_λ = H* / (|H|² + λ) · Y
  - λ 越大越强正则: 结果越平滑, 噪声放大越小, 但刻线细节越钝;
  - λ 越小越接近逆滤波: 刻线越锐, 但平坦高噪区会出现明显颗粒/振铃。

每一档同时返回:
  x      复原图(与输入同尺寸, 归一化亮度, 可能超出 [0,1], 不做裁剪)
  yhat   用同一核把 x 重新模糊后的预测观测(同尺寸)
  resid  观测 - yhat(误差图数据)
所有档位共用同一个边界延拓网格与同一个 H, 仅 λ 不同, 保证横向可比。
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .conv import forward_setup


@dataclass
class DeconvResult:
    label: str
    lam: float
    x: np.ndarray          # 同尺寸复原(未裁剪, float, [0,1] 尺度)
    yhat: np.ndarray       # 同尺寸重模糊
    resid: np.ndarray      # 观测 - 重模糊
    x_ext: np.ndarray      # 延拓网格上的复原(供诊断)
    p: int                 # 每侧延拓宽度
    grid_shape: tuple[int, int]


def deconvolve_multi(
    img01: np.ndarray,
    psf: np.ndarray,
    origin: tuple[int, int],
    strengths: list[float],
    labels: list[str] | None = None,
    boundary: str = "mirror",
    pad: int | None = None,
) -> list[DeconvResult]:
    """对一张(归一化到 [0,1] 的)图像跑全部强度档。"""
    img01 = np.asarray(img01, dtype=np.float64)
    setup = forward_setup(img01, psf, origin, boundary, pad)
    Hf = setup["Hf"]
    Yf = np.fft.rfft2(setup["ext"])
    denom_base = np.abs(Hf) ** 2

    H, W = img01.shape
    p = setup["p"]
    Ny, Nx = setup["grid_shape"]
    results: list[DeconvResult] = []

    for i, lam in enumerate(strengths):
        lam = float(lam)
        Xf = np.conj(Hf) / (denom_base + lam) * Yf
        x_ext = np.fft.irfft2(Xf, s=(Ny, Nx))
        g_ext = np.fft.irfft2(Hf * Xf, s=(Ny, Nx))  # = H*X 的正向重模糊

        if boundary == "wrap" or p == 0:
            x = x_ext
            yhat = g_ext
        else:
            x = x_ext[p:p + H, p:p + W]
            yhat = g_ext[p:p + H, p:p + W]
        resid = img01 - yhat

        results.append(
            DeconvResult(
                label=(labels[i] if labels else f"强度{i + 1}"),
                lam=lam,
                x=x,
                yhat=yhat,
                resid=resid,
                x_ext=x_ext,
                p=p,
                grid_shape=setup["grid_shape"],
            )
        )
    return results
