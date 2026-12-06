"""本地 JPEG 编码与“从文件回读”的采样因子检查。

编码统一走 Pillow 自带的 libjpeg-turbo(本地编码器, 无网络)。
采样因子不相信编码器参数, 而是直接解析 JPEG 码流里的 SOF 标记,
同时用 Pillow 解码对象的 ``layer`` 属性做交叉核对。
"""

from __future__ import annotations

import struct
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

# Pillow save(subsampling=...) 取值:
#   0 -> 4:4:4 (各分量 1x1)
#   1 -> 4:2:2 (Y 水平 2x1, 色度 1x1)
#   2 -> 4:2:0 (Y 2x2, 色度 1x1)
SUBSAMPLING_REQUEST = {0: "4:4:4", 1: "4:2:2", 2: "4:2:0"}

# JFIF 惯例的分量 id -> 语义名
COMPONENT_NAMES = {1: "Y", 2: "Cb", 3: "Cr"}

_SOF_MARKERS = {0xC0: "SOF0", 0xC1: "SOF1", 0xC2: "SOF2", 0xC3: "SOF3"}
_STANDALONE_MARKERS = {0xD8, 0xD9} | {0xD0 + i for i in range(8)}  # SOI/EOI/RSTn


@dataclass(frozen=True)
class ComponentFactor:
    component_id: int
    name: str
    h: int  # 水平采样因子
    v: int  # 垂直采样因子
    quant_table: int

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class JpegInfo:
    """从 JPEG 文件字节解析出的帧信息。"""

    path: str
    marker: str
    width: int
    height: int
    precision: int
    components: tuple[ComponentFactor, ...]

    def factor_map(self) -> dict[str, tuple[int, int]]:
        """返回 {'Y': (H,V), 'Cb': (H,V), 'Cr': (H,V)}。"""
        out: dict[str, tuple[int, int]] = {}
        for c in self.components:
            out[c.name] = (c.h, c.v)
        return out

    def sampling_label(self) -> str:
        """把读到的采样因子翻译成 4:4:4 / 4:2:2 / 4:2:0 / custom。"""
        f = self.factor_map()
        y = f.get("Y")
        cb = f.get("Cb")
        cr = f.get("Cr")
        chroma = {cb, cr}
        if y == (1, 1) and chroma == {(1, 1)}:
            return "4:4:4"
        if y == (2, 1) and chroma == {(1, 1)}:
            return "4:2:2"
        if y == (2, 2) and chroma == {(1, 1)}:
            return "4:2:0"
        parts = [f"{name} {h}x{v}" for name, (h, v) in sorted(f.items())]
        return "custom(" + ", ".join(parts) + ")"

    def as_dict(self) -> dict[str, Any]:
        d = asdict(self)
        d["factor_map"] = {k: list(v) for k, v in self.factor_map().items()}
        d["sampling_label"] = self.sampling_label()
        return d


def read_jpeg_info(path: str | Path) -> JpegInfo:
    """解析 JPEG 文件中的第一个 SOF 标记, 读出各分量采样因子。

    只做标记扫描, 不解码像素; 遇到 SOS 之前的 SOF 即可拿到帧参数。
    """
    data = Path(path).read_bytes()
    if len(data) < 4 or data[0] != 0xFF or data[1] != 0xD8:
        raise ValueError(f"不是合法 JPEG(缺少 SOI): {path}")

    i = 2
    n = len(data)
    while i < n - 1:
        if data[i] != 0xFF:
            i += 1
            continue
        # 跳过填充的 0xFF
        while i < n and data[i] == 0xFF:
            i += 1
        if i >= n:
            break
        marker = data[i]
        i += 1

        if marker in _STANDALONE_MARKERS:
            continue
        if marker == 0xDA:  # SOS: 后面是熵编码数据, SOF 一定在它之前
            break
        if i + 2 > n:
            break
        seg_len = struct.unpack(">H", data[i : i + 2])[0]
        if seg_len < 2 or i + seg_len > n:
            raise ValueError(f"JPEG 段长度越界(marker={marker:#04x}): {path}")

        if marker in _SOF_MARKERS:
            precision = data[i + 2]
            height, width = struct.unpack(">HH", data[i + 3 : i + 7])
            ncomp = data[i + 7]
            comps: list[ComponentFactor] = []
            p = i + 8
            for _ in range(ncomp):
                cid = data[p]
                sampling = data[p + 1]
                tq = data[p + 2]
                comps.append(
                    ComponentFactor(
                        component_id=cid,
                        name=COMPONENT_NAMES.get(cid, f"C{cid}"),
                        h=sampling >> 4,
                        v=sampling & 0x0F,
                        quant_table=tq,
                    )
                )
                p += 3
            return JpegInfo(
                path=str(path),
                marker=_SOF_MARKERS[marker],
                width=width,
                height=height,
                precision=precision,
                components=tuple(comps),
            )
        i += seg_len

    raise ValueError(f"JPEG 中未找到 SOF 帧标记: {path}")


def pillow_layer_factors(path: str | Path) -> list[list[int]] | None:
    """用 Pillow 打开文件并取 ``layer``(libjpeg 读到的分量采样)做交叉核对。"""
    with Image.open(path) as im:
        layer = getattr(im, "layer", None)
        if layer is None:
            return None
        return [[int(cid), int(h), int(v), int(q)] for cid, h, v, q in layer]


def encode_jpeg(
    rgb: np.ndarray,
    out_path: str | Path,
    quality: int,
    subsampling: int,
) -> dict[str, Any]:
    """把 uint8 HxWx3 RGB 数组编码为 JPEG, 并回读采样因子。

    返回记录字典: 字节数、请求配置、文件中实际读到的 SOF 因子、
    Pillow layer 交叉核对结果。
    """
    if subsampling not in SUBSAMPLING_REQUEST:
        raise ValueError(f"subsampling 必须是 0/1/2, 收到 {subsampling!r}")
    arr = np.asarray(rgb)
    if arr.ndim != 3 or arr.shape[2] != 3 or arr.dtype != np.uint8:
        raise ValueError(f"encode_jpeg 需要 uint8 HxWx3 RGB, 得到 {arr.shape} {arr.dtype}")

    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    im = Image.fromarray(arr, mode="RGB")
    # 显式传 subsampling, 绝不依赖 Pillow 按质量切换的默认值;
    # 三个版本共用同一 quality -> 量化表相同, 只剩色度采样差异。
    im.save(
        out_path,
        format="JPEG",
        quality=int(quality),
        subsampling=int(subsampling),
    )

    info = read_jpeg_info(out_path)
    layer = pillow_layer_factors(out_path)
    return {
        "path": str(out_path),
        "bytes": out_path.stat().st_size,
        "quality_requested": int(quality),
        "subsampling_requested": int(subsampling),
        "subsampling_label_requested": SUBSAMPLING_REQUEST[subsampling],
        "sof": info.as_dict(),
        "sampling_label_from_file": info.sampling_label(),
        "factor_map_from_file": {k: list(v) for k, v in info.factor_map().items()},
        "pillow_layer": layer,
        "size_from_sof": [info.width, info.height],
    }


def decode_rgb(path: str | Path) -> np.ndarray:
    """解码 JPEG/PNG 为 uint8 HxWx3 RGB(尺寸以文件帧为准, 不含填充)。"""
    with Image.open(path) as im:
        return np.asarray(im.convert("RGB"), dtype=np.uint8)


def load_rgb_png(path: str | Path) -> tuple[np.ndarray, dict[str, Any]]:
    """加载定稿原图。

    任务前提是不透明 RGB PNG; 这里对常见模式做稳健处理:
    带透明通道的图统一合成到白底并给出警告, 其它模式转 RGB。
    返回 (rgb uint8, 元信息)。
    """
    path = Path(path)
    with Image.open(path) as im:
        meta: dict[str, Any] = {
            "format": im.format,
            "mode": im.mode,
            "width": im.width,
            "height": im.height,
        }
        if im.mode == "RGBA":
            alpha = np.asarray(im.getchannel("A"))
            meta["alpha_min"] = int(alpha.min())
            if int(alpha.min()) < 255:
                rgba = np.asarray(im)
                rgb = rgba[..., :3].astype(np.float32)
                a = rgba[..., 3:4].astype(np.float32) / 255.0
                composited = rgb * a + 255.0 * (1.0 - a)
                arr = np.clip(np.rint(composited), 0, 255).astype(np.uint8)
                meta["warning"] = "输入含透明像素, 已合成到白底; 本工具目标输入为不透明 RGB PNG"
            else:
                arr = np.asarray(im.convert("RGB"), dtype=np.uint8)
        else:
            arr = np.asarray(im.convert("RGB"), dtype=np.uint8)
    meta["rgb_shape"] = list(arr.shape)
    return arr, meta
