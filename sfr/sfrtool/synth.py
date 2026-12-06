"""合成斜边图像, 用于自测与演示。

图像模型: 理想阶跃边经高斯 PSF 模糊, 再按像素面积平均采样
(用 erfc 精确积分, 与真实相机的像素孔径一致), 叠加高斯噪声,
可选削顶来模拟饱和、可选第二条边来触发双条边检查。

理论参考: 高斯 PSF (标准差 sigma) 的 MTF 为 exp(-2 pi^2 sigma^2 f^2),
MTF50 = sqrt(ln 2 / 2) / (pi sigma) ≈ 0.1874 / sigma,
可用来核对整条测量管线的系统偏差。
"""

from __future__ import annotations

import math
from pathlib import Path

import numpy as np

from .io import ROI, save_gray_png, save_rois_json


def gaussian_edge_plane(height: int, width: int,
                        angle_deg: float,
                        sigma_px: float,
                        dark: float = 0.05,
                        light: float = 0.95,
                        subpixel_shift_x: float = 0.0,
                        subpixel_shift_y: float = 0.0,
                        polarity: str = "dark_to_light",
                        noise_sigma: float = 0.005,
                        clip: bool = False,
                        second_edge: dict | None = None,
                        seed: int = 48584,
                        rng: np.random.Generator | None = None) -> np.ndarray:
    """生成 0..1 线性灰度的斜边图。

    angle_deg              边与最近坐标轴的夹角 (近垂直边即与 y 轴夹角)
    sigma_px               高斯模糊标准差 (像素)
    subpixel_shift_x/y     边位置的亚像素平移
    polarity               dark_to_light / light_to_dark
    clip                   True 时削到 [0,1], 模拟饱和
    second_edge            {"offset_px": d, "amplitude": a}: 距离主边 d px 处
                           再叠一条强度为 a 的同向边
    rng                    可注入的随机数发生器; 传入同一种子/实例可让
                           反极性等对照图共享完全相同的噪声实现
    """
    if rng is None:
        rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:height, 0:width].astype(np.float64)
    xx += subpixel_shift_x
    yy += subpixel_shift_y
    theta = math.radians(angle_deg)

    # 近垂直边: 法向主要沿 x, d 为像素中心到边的有符号距离。
    d = xx * math.cos(theta) + yy * math.sin(theta) - width / 2.0
    # 像素面积平均后的高斯边 = 0.5*erfc(-d / (sqrt2 sigma))。
    edge = 0.5 * np.array([math.erfc(-z / (sigma_px * math.sqrt(2.0)))
                           for z in d.ravel()]).reshape(d.shape)
    if second_edge is not None:
        d2 = d - float(second_edge["offset_px"])
        edge2 = 0.5 * np.array([math.erfc(-z / (sigma_px * math.sqrt(2.0)))
                                for z in d2.ravel()]).reshape(d2.shape)
        edge = edge + float(second_edge["amplitude"]) * edge2
        edge = edge / (1.0 + float(second_edge["amplitude"]))

    plane = dark + (light - dark) * edge
    if polarity == "light_to_dark":
        plane = (dark + light) - plane
    plane += rng.normal(0.0, noise_sigma, size=plane.shape)
    if clip:
        plane = np.clip(plane, 0.0, 1.0)
    else:
        plane = np.clip(plane, 0.0, 1.0)
    return plane


def theoretical_mtf50(sigma_px: float) -> float:
    return math.sqrt(math.log(2.0) / 2.0) / (math.pi * sigma_px)


def write_demo_set(out_dir: str | Path,
                   size: int = 256,
                   angle_deg: float = 5.0) -> dict[str, Path]:
    """生成自测/演示用的一整套图像与标注, 返回文件路径字典。

    包含:
      edge_sharp_8/16.png     轻模糊边 (sigma=1.0)
      edge_blur_8/16.png      重模糊边 (sigma=2.0)
      edge_inverted_8.png     轻模糊边反极性
      edge_shifted_8.png      轻模糊边亚像素平移 0.6 px
      edge_saturated_8.png    削顶饱和边 (应判不可测)
      edge_double_8.png       双条边 (应判不可测)
      rois.json               同一编号、同一坐标的选框
    """
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    margin = 24
    rois = [ROI(id="E1", x=margin, y=margin,
                width=size - 2 * margin, height=size - 2 * margin,
                note="居中斜边主选区")]
    paths: dict[str, Path] = {}

    def emit(name: str, plane: np.ndarray, depth: int) -> Path:
        p = save_gray_png(out / f"{name}_{depth}bit.png", plane, bit_depth=depth)
        paths[f"{name}_{depth}"] = p
        return p

    sharp = gaussian_edge_plane(size, size, angle_deg, sigma_px=1.0)
    blur = gaussian_edge_plane(size, size, angle_deg, sigma_px=2.0)
    # 反极性对照: 同一边形、同一份噪声实现 (同 seed), 只翻转极性,
    # 隔离算法本身的极性偏差。
    inverted = gaussian_edge_plane(size, size, angle_deg, sigma_px=1.0,
                                   polarity="light_to_dark", seed=48584)
    shifted = gaussian_edge_plane(size, size, angle_deg, sigma_px=1.0,
                                  subpixel_shift_x=0.6)
    saturated = gaussian_edge_plane(size, size, angle_deg, sigma_px=1.0,
                                    dark=-0.02, light=1.02, clip=True)
    double = gaussian_edge_plane(
        size, size, angle_deg, sigma_px=1.0,
        second_edge={"offset_px": 6.0, "amplitude": 0.8})

    for depth in (8, 16):
        emit("edge_sharp", sharp, depth)
        emit("edge_blur", blur, depth)
    emit("edge_inverted", inverted, 8)
    emit("edge_shifted", shifted, 8)
    emit("edge_saturated", saturated, 8)
    emit("edge_double", double, 8)
    paths["rois"] = save_rois_json(out / "rois.json", rois)
    return paths
