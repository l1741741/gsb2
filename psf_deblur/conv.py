"""带边界延拓的 FFT 卷积, 以及复原共用的频域核放置。

边界模式:
  mirror : 镜像反射延拓(关于边缘反射, 不重复边缘像素) —— 默认, 亮物不会跨边
  edge   : 边缘像素延拓(clamp)
  zero   : 零填充延拓
  wrap   : 不延拓, 直接循环卷积(故意保留对侧环绕伪影, 仅作对照)

所有卷积都走 rfft2; 正向模型与 deconv.py 的逆滤波器使用同一个 K 频谱,
保证"用同一核重新模糊"与复原严格自洽。
"""
from __future__ import annotations

import numpy as np

from .psf import PSFError

BOUNDARY_MODES = ("mirror", "edge", "zero", "wrap")


def mirror_index(n: int, pad: int) -> np.ndarray:
    """生成长度 n+2p 的反射索引(reflect 语义, 边缘像素不重复)。

    原数组位于输出坐标 [p, p+n); 左侧外坐标 q=k-p 的映射满足
    q=-1 -> 源索引 1, q=-2 -> 2 ...; 右侧同理。
    """
    if n == 1:
        return np.zeros(n + 2 * pad, dtype=np.int64)
    period = 2 * (n - 1)
    k = np.arange(n + 2 * pad) - pad  # 相对原数组起点的坐标 q
    t = np.mod(k, period)
    idx = np.where(t <= n - 1, t, period - t)
    return idx.astype(np.int64)


def extend_image(a: np.ndarray, pad: int, mode: str) -> np.ndarray:
    """把二维图像按指定模式向外延拓 pad 像素。"""
    if pad is None or pad <= 0 or mode == "wrap":
        return a
    if mode == "edge":
        return np.pad(a, pad, mode="edge")
    if mode == "zero":
        return np.pad(a, pad, mode="constant", constant_values=0.0)
    if mode == "mirror":
        iy = mirror_index(a.shape[0], pad)
        ix = mirror_index(a.shape[1], pad)
        return a[np.ix_(iy, ix)]
    raise ValueError(f"未知边界模式: {mode}")


def choose_pad(img_shape: tuple[int, int], psf_shape: tuple[int, int],
               boundary: str, pad: int | None) -> int:
    """确定延拓宽度。默认取核长边(足以吸收核支撑范围内的卷绕)。"""
    H, W = img_shape
    ph, pw = psf_shape
    if boundary == "wrap":
        if ph > H or pw > W:
            raise PSFError(
                f"wrap(循环)边界要求核不大于图像: 图像 {H}×{W}, 核 {ph}×{pw}; "
                f"请改用 mirror/edge/zero, 或增大处理框。"
            )
        return 0
    if pad is not None:
        return int(pad)
    return int(max(ph, pw))


def kernel_fft(psf: np.ndarray, origin: tuple[int, int], grid_shape: tuple[int, int]):
    """把带非中心原点的 PSF 放到网格上并做 rfft。

    返回 (Hf, K_canvas)。K_canvas 仅用于调试/可视化。
    """
    Ny, Nx = grid_shape
    ph, pw = psf.shape
    oy, ox = origin
    if ph > Ny or pw > Nx:
        raise PSFError(
            f"FFT 网格 {Ny}×{Nx} 放不下核 {ph}×{pw}(原点循环放置后需要网格每维 >= 核对应维)。"
        )
    K = np.zeros((Ny, Nx), dtype=np.float64)
    rows = np.mod(np.arange(ph) - oy, Ny)
    cols = np.mod(np.arange(pw) - ox, Nx)
    K[np.ix_(rows, cols)] = psf
    return np.fft.rfft2(K), K


def forward_setup(img: np.ndarray, psf: np.ndarray, origin: tuple[int, int],
                  boundary: str, pad: int | None):
    """构建正向卷积的全套量, 供 blur 与 deconv 共用。

    返回 dict: ext(延拓后图像), p(每侧延拓宽度), grid_shape, Hf, K。
    """
    if boundary not in BOUNDARY_MODES:
        raise ValueError(f"未知边界模式: {boundary}")
    p = choose_pad(img.shape, psf.shape, boundary, pad)
    ext = extend_image(img, p, boundary)
    grid_shape = ext.shape
    Hf, K = kernel_fft(psf, origin, grid_shape)
    return {"ext": ext, "p": p, "grid_shape": grid_shape, "Hf": Hf, "K": K}


def blur_image(img: np.ndarray, psf: np.ndarray, origin: tuple[int, int],
               boundary: str = "mirror", pad: int | None = None) -> np.ndarray:
    """用同一核做正向模糊, 返回与 img 同尺寸的结果(用于重模糊误差图)。"""
    setup = forward_setup(img, psf, origin, boundary, pad)
    g_ext = np.fft.irfft2(setup["Hf"] * np.fft.rfft2(setup["ext"]),
                          s=setup["grid_shape"])
    p = setup["p"]
    if boundary == "wrap" or p == 0:
        return g_ext
    H, W = img.shape
    return g_ext[p:p + H, p:p + W]
