"""图像读取、sRGB 线性化与像素可靠性判定。

只依赖 numpy 与 Pillow。所有计算在 0..1 线性光域进行；
输入统一为 sRGB PNG（8/16 位、RGB/RGBA/灰度均可），输出为 8 位 sRGB。
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from PIL import Image

# sRGB 分段线性化参数
_SRGB_K0 = 0.04045
_SRGB_PHI = 12.92
_SRGB_GAMMA = 2.4

# 可靠性阈值（线性光域）
# 8 位 sRGB 编码 255 对应线性 1.0；距离最大值一个编码级以内视为高光截断
HIGHLIGHT_CLIP_LINEAR = 1.0 - (1.0 / 255.0) ** _SRGB_GAMMA
# 暗部噪声底：线性值低于该值时认为落在传感器噪声底/量化底，暗部不可靠
SHADOW_FLOOR_LINEAR = (4.0 / 255.0) ** _SRGB_GAMMA

MODE_RGB = "RGB"


class InputError(ValueError):
    """输入参数或图像不满足要求。"""


def srgb_to_linear(x: np.ndarray) -> np.ndarray:
    """sRGB 编码值（0..1）转线性光。"""
    x = np.asarray(x, dtype=np.float64)
    return np.where(x <= _SRGB_K0, x / _SRGB_PHI, ((x + 0.055) / 1.055) ** _SRGB_GAMMA)


def linear_to_srgb(x: np.ndarray) -> np.ndarray:
    """线性光（0..1）转 sRGB 编码值，结果裁剪到 0..1。"""
    x = np.clip(np.asarray(x, dtype=np.float64), 0.0, 1.0)
    return np.where(
        x <= _SRGB_K0 / _SRGB_PHI,
        x * _SRGB_PHI,
        1.055 * np.power(x, 1.0 / _SRGB_GAMMA) - 0.055,
    )


@dataclass(frozen=True)
class LoadedImage:
    """读入的一张图。

    name      源图标签（A / B），用于报告
    path      文件路径
    rgb_u8    (H, W, 3) uint8，sRGB 编码
    linear    (H, W, 3) float64，线性光 0..1
    exposure  曝光时间（秒，任意统一单位均可，只需两张同单位）
    size      (宽, 高)
    """

    name: str
    path: str
    rgb_u8: np.ndarray
    linear: np.ndarray
    exposure: float
    size: tuple[int, int]


def load_png(path: str, exposure: float, name: str) -> LoadedImage:
    """读取一张 sRGB PNG 并线性化。

    灰度图按三通道相同值扩展；RGBA 取 RGB（固定机位产品图不做透明合成）。
    16 位 PNG 按其位深归一化到 0..1。
    """
    if not np.isfinite(exposure) or exposure <= 0.0:
        raise InputError(f"{name} 的曝光时间必须为正数，当前为 {exposure!r}")

    try:
        im = Image.open(path)
    except FileNotFoundError:
        raise InputError(f"{name} 的文件不存在：{path}")
    except OSError as exc:
        raise InputError(f"{name}({path}) 无法作为图像打开：{exc}")

    with im:
        if im.format != "PNG":
            raise InputError(f"{name}({path}) 不是 PNG 文件，实际格式为 {im.format!r}")
        mode = im.mode
        if mode not in ("L", "RGB", "RGBA", "LA", "I;16", "I"):
            raise InputError(
                f"{name}({path}) 的像素模式 {mode!r} 不受支持，"
                "请使用 RGB/RGBA/灰度 PNG"
            )
        if mode in ("RGBA", "LA"):
            im = im.convert("RGBA")
            if np.asarray(im.getchannel("A")).min() < 255:
                # 透明像素在产品图中通常是背景抠图，这里明确拒绝以免静默变黑
                raise InputError(f"{name}({path}) 含透明像素，本工具只处理不透明照片")
            im = im.convert("RGB")
        elif mode == "L":
            im = im.convert("RGB")
        elif mode in ("I;16", "I"):
            im = im.convert("I")
            arr16 = np.asarray(im, dtype=np.float64)
            maxv = float(arr16.max())
            if maxv > 255.0:
                arr_u8 = np.clip(np.round(arr16 / maxv * 255.0), 0, 255).astype(np.uint8)
            else:
                arr_u8 = np.clip(np.round(arr16), 0, 255).astype(np.uint8)
            im = Image.fromarray(arr_u8, mode="L").convert("RGB")
        else:
            im = im.convert("RGB")
        rgb_u8 = np.asarray(im, dtype=np.uint8)

    if not np.isfinite(exposure) or exposure <= 0.0:
        raise InputError(f"{name} 的曝光时间必须为正数，当前为 {exposure!r}")

    linear = srgb_to_linear(rgb_u8.astype(np.float64) / 255.0)
    return LoadedImage(
        name=name,
        path=path,
        rgb_u8=rgb_u8,
        linear=linear,
        exposure=float(exposure),
        size=(rgb_u8.shape[1], rgb_u8.shape[0]),
    )


def check_pair(a: LoadedImage, b: LoadedImage) -> None:
    """校验两张图等尺寸。"""
    if a.size != b.size:
        raise InputError(
            "两张图尺寸不同，无法按固定机位像素对齐融合："
            f"{a.name}={a.size[0]}x{a.size[1]}，{b.name}={b.size[0]}x{b.size[1]}"
        )


def reliability_masks(linear: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """逐通道可靠性判定。

    返回三个 (H, W, 3) bool 数组：
      reliable       通道既未高光截断也未跌入噪声底
      high_clip      通道高光截断（接近或达到编码最大值）
      shadow_clip    通道跌入暗部噪声底
    """
    high_clip = linear >= HIGHLIGHT_CLIP_LINEAR
    shadow_clip = linear <= SHADOW_FLOOR_LINEAR
    reliable = ~high_clip & ~shadow_clip
    return reliable, high_clip, shadow_clip


def save_srgb_png(path: str, linear: np.ndarray) -> None:
    """把线性光数组编码为 8 位 sRGB PNG 保存。"""
    srgb = linear_to_srgb(linear)
    u8 = np.clip(np.round(srgb * 255.0), 0, 255).astype(np.uint8)
    Image.fromarray(u8, mode="RGB").save(path, format="PNG")
