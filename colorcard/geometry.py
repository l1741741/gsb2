"""色块表（几何布局）与矩形采样。

色块表 JSON 约定
----------------
{
  "name": "色卡名称",
  "unit": "pixel",
  "coordinate_origin": "top-left",   // 图像左上角，x 向右、y 向下
  "patches": [
    {"id": "01", "name": "Dark Skin", "rect": [x0, y0, x1, y1]},
    ...
  ]
}

rect 为闭开区间 [x0, x1) x [y0, y1)，单位像素，允许超出图像边界
（采样时自动裁切）。id 必须与参考颜色表中的 id 一一对应。
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np


@dataclass(frozen=True)
class Patch:
    """单个色块的几何定义。"""

    id: str
    name: str
    rect: tuple[int, int, int, int]  # x0, y0, x1, y1


def load_chart(path: str | Path) -> list[Patch]:
    """读取色块表，返回 Patch 列表。"""
    with open(path, "r", encoding="utf-8") as fh:
        data = json.load(fh)

    if data.get("unit", "pixel") != "pixel":
        raise ValueError(f"仅支持像素坐标，色块表 unit={data.get('unit')!r}")
    if data.get("coordinate_origin", "top-left") != "top-left":
        raise ValueError("仅支持左上角原点 (top-left) 的坐标约定")

    patches: list[Patch] = []
    seen: set[str] = set()
    for item in data["patches"]:
        pid = str(item["id"])
        if pid in seen:
            raise ValueError(f"色块 id 重复: {pid}")
        seen.add(pid)
        x0, y0, x1, y1 = (int(round(v)) for v in item["rect"])
        if x1 <= x0 or y1 <= y0:
            raise ValueError(f"色块 {pid} 的 rect 宽高必须为正: {item['rect']}")
        patches.append(Patch(id=pid, name=str(item.get("name", pid)),
                             rect=(x0, y0, x1, y1)))
    if not patches:
        raise ValueError("色块表为空")
    return patches


@dataclass
class PatchSample:
    """一个色块在某张图上的采样结果（颜色均为 float, 0..1, sRGB 编码值）。"""

    id: str
    name: str
    n_pixels: int
    median_rgb: np.ndarray   # shape (3,)，对灰尘/划痕更稳健的代表色
    mean_rgb: np.ndarray     # shape (3,)
    std_rgb: np.ndarray      # shape (3,)，通道内标准差
    min_rgb: np.ndarray
    max_rgb: np.ndarray
    mean_alpha: float
    opaque_fraction: float   # alpha >= 阈值的像素占比
    clipped_high_fraction: float  # 任一通道达到 1.0 的像素占比
    clipped_low_fraction: float   # 任一通道达到 0.0 的像素占比
    highlight_fraction: float     # 局部高光像素占比（见 sample_patches）


def sample_patches(rgb: np.ndarray, alpha: np.ndarray | None,
                   patches: list[Patch], *, margin: float = 0.25,
                   alpha_cutoff: float = 0.95,
                   highlight_brighten: float = 0.15,
                   highlight_near_white: float = 0.80) -> list[PatchSample]:
    """在 RGBA/RGB 图像上对每个色块矩形采样。

    参数
    ----
    rgb:   HxWx3 float 数组，sRGB 编码值，范围 0..1
    alpha: HxW  float 数组，0..1；无透明通道时传 None（按完全不透明处理）
    margin: 矩形四周向内收缩的比例，避开色块边缘描边与相邻色块渗色
    alpha_cutoff: 判定“不透明像素”的 alpha 阈值
    highlight_brighten / highlight_near_white:
        像素最大通道比该块中位数高出 highlight_brighten 以上、
        且本身高于 highlight_near_white，记为局部高光像素（镜面反光）

    采样只统计不透明像素；若矩形与图像无交集或没有不透明像素，
    n_pixels 记为 0，由质检环节判定不可用。
    """
    h, w = rgb.shape[:2]
    if alpha is None:
        alpha = np.ones((h, w), dtype=np.float64)

    results: list[PatchSample] = []
    for patch in patches:
        x0, y0, x1, y1 = patch.rect
        dx = int(round((x1 - x0) * margin))
        dy = int(round((y1 - y0) * margin))
        # 收缩后至少保留 1 个像素
        xa0, xa1 = min(x0 + dx, x1 - 1), max(x1 - dx, x0 + 1)
        ya0, ya1 = min(y0 + dy, y1 - 1), max(y1 - dy, y0 + 1)
        # 裁到图像范围内
        xi0, xi1 = max(xa0, 0), min(xa1, w)
        yi0, yi1 = max(ya0, 0), min(ya1, h)

        if xi1 <= xi0 or yi1 <= yi0:
            results.append(_empty_sample(patch))
            continue

        block_rgb = rgb[yi0:yi1, xi0:xi1, :].reshape(-1, 3)
        block_a = alpha[yi0:yi1, xi0:xi1].reshape(-1)
        opaque = block_a >= alpha_cutoff
        frac_opaque = float(opaque.mean())
        if not opaque.any():
            results.append(_empty_sample(patch, mean_alpha=float(block_a.mean()),
                                         opaque_fraction=frac_opaque))
            continue

        px = block_rgb[opaque]
        med = np.median(px, axis=0)
        px_max = px.max(axis=1)
        med_max = float(med.max())
        highlight = (px_max > med_max + highlight_brighten) & \
                    (px_max > highlight_near_white)
        results.append(PatchSample(
            id=patch.id,
            name=patch.name,
            n_pixels=int(px.shape[0]),
            median_rgb=med,
            mean_rgb=px.mean(axis=0),
            std_rgb=px.std(axis=0),
            min_rgb=px.min(axis=0),
            max_rgb=px.max(axis=0),
            mean_alpha=float(block_a.mean()),
            opaque_fraction=frac_opaque,
            clipped_high_fraction=float(np.any(px >= 1.0, axis=1).mean()),
            clipped_low_fraction=float(np.any(px <= 0.0, axis=1).mean()),
            highlight_fraction=float(highlight.mean()),
        ))
    return results


def _empty_sample(patch: Patch, *, mean_alpha: float = 0.0,
                  opaque_fraction: float = 0.0) -> PatchSample:
    z = np.zeros(3, dtype=np.float64)
    return PatchSample(
        id=patch.id, name=patch.name, n_pixels=0,
        median_rgb=z.copy(), mean_rgb=z.copy(), std_rgb=z.copy(),
        min_rgb=z.copy(), max_rgb=z.copy(),
        mean_alpha=mean_alpha, opaque_fraction=opaque_fraction,
        clipped_high_fraction=0.0, clipped_low_fraction=0.0,
        highlight_fraction=0.0,
    )
