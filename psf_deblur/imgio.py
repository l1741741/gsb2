"""灰度 PNG 读写: 完整保留 8 位 / 16 位位深与尺寸。

内部计算一律使用 float64, 亮度归一到 [0,1](除以 255 或 65535)。
输出时按原配置位深量化写回; 超范围值先由调用方统计, 写入前裁剪。
"""
from __future__ import annotations

import os
import numpy as np
from PIL import Image

BITDEPTH_MAX = {8: 255, 16: 65535}


class ImageReadError(Exception):
    pass


def read_gray(path: str) -> tuple[np.ndarray, int, dict]:
    """读取灰度 PNG。

    返回 (uint8/uint16 数组, 位深 8|16, 元信息 dict)。
    对 RGB/RGBA/调色板 PNG 会转灰度并在 meta["converted"] 中记录。
    """
    if not os.path.isfile(path):
        raise ImageReadError(f"文件不存在: {path}")
    im = Image.open(path)
    meta = {"mode": im.mode, "size": im.size, "converted": None}

    if im.mode == "L":
        arr = np.asarray(im, dtype=np.uint8)
        return arr, 8, meta

    if im.mode in ("I;16", "I;16B", "I;16L"):
        arr = np.asarray(im)
        if arr.dtype != np.uint16:
            arr = arr.astype(np.uint16)
        return arr, 16, meta

    if im.mode == "I":
        a = np.asarray(im)
        if a.dtype == np.uint16:
            return a, 16, meta
        if np.issubdtype(a.dtype, np.integer) and a.size and a.min() >= 0 and a.max() <= 65535:
            return a.astype(np.uint16), 16, meta
        raise ImageReadError(
            f"{path}: 32 位整数灰度 PNG 超出支持范围(仅支持 8/16 位), dtype={a.dtype}, "
            f"range=[{a.min()}, {a.max()}]"
        )

    if im.mode in ("RGB", "RGBA", "LA", "P", "PA"):
        gray = im.convert("L")
        meta["converted"] = f"{im.mode}->L"
        arr = np.asarray(gray, dtype=np.uint8)
        return arr, 8, meta

    raise ImageReadError(f"{path}: 不支持的图像模式 {im.mode}")


def to_float01(arr: np.ndarray, bitdepth: int) -> np.ndarray:
    return arr.astype(np.float64) / float(BITDEPTH_MAX[bitdepth])


def from_float01(norm: np.ndarray, bitdepth: int, clip: bool = True) -> np.ndarray:
    """[0,1] 浮点 → 指定位深无符号整数数组(四舍五入)。"""
    a = np.asarray(norm, dtype=np.float64)
    if clip:
        a = np.clip(a, 0.0, 1.0)
    maxv = BITDEPTH_MAX[bitdepth]
    q = np.rint(a * maxv)
    if bitdepth == 8:
        return q.astype(np.uint8)
    return q.astype(np.uint16)


def write_gray_png(path: str, norm_or_arr: np.ndarray, bitdepth: int,
                   clip: bool = True) -> str:
    """把归一化浮点结果(或已是目标位深的整数数组)写成灰度 PNG。"""
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    a = np.asarray(norm_or_arr)
    if a.dtype == np.uint8 and bitdepth == 8:
        out = a
    elif a.dtype == np.uint16 and bitdepth == 16:
        out = a
    else:
        out = from_float01(a, bitdepth, clip=clip)
    # uint8 -> mode L; uint16 -> mode I;16, Pillow 均可直接写成对应位深 PNG
    Image.fromarray(out).save(path, format="PNG")
    return path


def write_rgb_png(path: str, rgb: np.ndarray) -> str:
    """写 8 位 RGB PNG(rgb 形状 H×W×3, uint8)。"""
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    arr = np.asarray(rgb, dtype=np.uint8)
    if arr.ndim != 3 or arr.shape[2] != 3:
        raise ValueError(f"write_rgb_png 需要 HxWx3 数组, 得到 {arr.shape}")
    Image.fromarray(arr, mode="RGB").save(path, format="PNG")
    return path


def write_npy(path: str, arr: np.ndarray) -> str:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    np.save(path, np.asarray(arr, dtype=np.float64))
    return path
