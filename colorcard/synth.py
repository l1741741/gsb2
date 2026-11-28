"""合成测试照片与配套数据。

用途
----
不依赖任何外部素材即可端到端验证：
1. 曝光变化（整体增益 + 偏色 + 轻微通道混合，模拟白平衡/曝光偏差）；
2. 局部高光（在指定色块上叠加高斯光斑，产生反光，部分光斑强到过曝截断）；
3. 校正后未参与拟合的色块（held-out）残差是否仍然收敛；
4. 透明通道是否原样保留；
5. 16 bit PNG、RGBA PNG 的读写往返。

合成管线
--------
参考色（sRGB 0..1） -> 已知“相机”仿射变换（含曝光增益、偏色、噪声）
-> 按色块表栅格化成图 -> 叠加高光斑与截断 -> 可选 alpha 区域 -> 存 PNG。
参考色表与色块表同时由本模块写出，保证 id 严格对齐。
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np

from .imageio_ex import save_png

# 24 色卡经典近似参考值（sRGB 编码 0..1），与 X-Rite 公布的常用值一致
COLORCHECKER_24 = [
    ("01", "Dark Skin",   (0.431, 0.302, 0.247)),
    ("02", "Light Skin",  (0.749, 0.584, 0.494)),
    ("03", "Blue Sky",    (0.349, 0.447, 0.635)),
    ("04", "Foliage",     (0.376, 0.490, 0.290)),
    ("05", "Blue Flower", (0.443, 0.361, 0.567)),
    ("06", "Bluish Green",(0.510, 0.631, 0.592)),
    ("07", "Orange",      (0.780, 0.502, 0.310)),
    ("08", "Purplish Blue",(0.294, 0.290, 0.490)),
    ("09", "Moderate Red",(0.675, 0.341, 0.282)),
    ("10", "Purple",      (0.459, 0.325, 0.431)),
    ("11", "Yellow Green",(0.655, 0.690, 0.290)),
    ("12", "Orange Yellow",(0.820, 0.616, 0.231)),
    ("13", "Blue",        (0.192, 0.239, 0.510)),
    ("14", "Green",       (0.306, 0.447, 0.263)),
    ("15", "Red",         (0.608, 0.251, 0.231)),
    ("16", "Yellow",      (0.890, 0.808, 0.267)),
    ("17", "Magenta",     (0.588, 0.365, 0.553)),
    ("18", "Cyan",        (0.282, 0.561, 0.667)),
    ("19", "White",       (0.945, 0.949, 0.941)),
    ("20", "Neutral 8",   (0.784, 0.788, 0.780)),
    ("21", "Neutral 6.5", (0.631, 0.635, 0.627)),
    ("22", "Neutral 5",   (0.475, 0.478, 0.471)),
    ("23", "Neutral 3.5", (0.322, 0.325, 0.318)),
    ("24", "Black",       (0.157, 0.161, 0.153)),
]

# 默认在合成图里制造问题的色块
DEFAULT_OVEREXPOSED = ("19",)    # 白块整体过曝
DEFAULT_HIGHLIGHTS = ("08", "13")  # 深蓝块上的镜面高光


def camera_transform(rgb: np.ndarray, *, exposure: float = 1.25,
                     tint: tuple[float, float, float] = (1.04, 1.0, 0.94),
                     noise_sigma: float = 0.004,
                     rng: np.random.Generator | None = None) -> np.ndarray:
    """已知的“相机”变换：曝光增益 + 白平衡偏色 + 通道串扰 + 加性噪声。"""
    rng = rng or np.random.default_rng(42)
    # 轻微非对角串扰，体现纯对角校正不够、需要 3x3/仿射的场景
    cross = np.array([
        [0.94, 0.04, 0.02],
        [0.03, 0.95, 0.02],
        [0.02, 0.03, 0.95],
    ])
    out = rgb * exposure * np.asarray(tint)
    out = out @ cross.T
    if noise_sigma:
        out = out + rng.normal(0.0, noise_sigma, size=out.shape)
    return out


def _gaussian_spot(shape: tuple[int, int], center: tuple[float, float],
                   sigma: float, amplitude: float) -> np.ndarray:
    h, w = shape
    yy, xx = np.mgrid[0:h, 0:w]
    return amplitude * np.exp(-((xx - center[0]) ** 2 +
                                (yy - center[1]) ** 2) / (2 * sigma ** 2))


def build_synthetic_dataset(out_dir: str | Path, *,
                            cols: int = 6, rows: int = 4,
                            cell: int = 64, border: int = 24,
                            exposure: float = 1.25,
                            overexposed: tuple[str, ...] = DEFAULT_OVEREXPOSED,
                            highlights: tuple[str, ...] = DEFAULT_HIGHLIGHTS,
                            highlight_strength: float = 0.55,
                            transparent_corner: bool = True,
                            seed: int = 42,
                            bits: int = 8) -> dict:
    """生成一整套合成数据，返回各文件路径与设计参数。

    生成文件
    --------
    references.json            参考颜色表
    chart.json                 色块几何表（与图像像素对齐）
    reference_shot.png         无曝光偏差的基准照（理想直出）
    reference_shot_rgba.png    带透明角的同内容 RGBA 版本
    exposure_shot.png          曝光/偏色后的“待校正参考照”
    second_batch.png           换一批：不同曝光，用于检查误差变化
    """
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(seed)

    w = cols * cell + 2 * border
    h = rows * cell + 2 * border
    chart_patches = []
    base_img = np.zeros((h, w, 3), dtype=np.float64)
    ref_records = []

    for idx, (pid, name, rgb) in enumerate(COLORCHECKER_24):
        r, c = divmod(idx, cols)
        x0, y0 = border + c * cell, border + r * cell
        x1, y1 = x0 + cell, y0 + cell
        chart_patches.append({
            "id": pid, "name": name,
            "rect": [x0, y0, x1, y1],
        })
        ref_records.append({"id": pid, "name": name,
                            "rgb": [float(v) for v in rgb]})
        base_img[y0:y1, x0:x1, :] = rgb

    chart = {
        "name": "Synthetic ColorChecker 24",
        "unit": "pixel",
        "coordinate_origin": "top-left",
        "patch_size": cell,
        "patches": chart_patches,
    }
    references = {
        "color_space": "sRGB",
        "encoding": "gamma-encoded",
        "value_range": [0.0, 1.0],
        "patches": ref_records,
    }
    with open(out_dir / "chart.json", "w", encoding="utf-8") as fh:
        json.dump(chart, fh, ensure_ascii=False, indent=2)
    with open(out_dir / "references.json", "w", encoding="utf-8") as fh:
        json.dump(references, fh, ensure_ascii=False, indent=2)

    # 基准照：只加极轻噪声，不加曝光偏差
    ref_shot = np.clip(camera_transform(base_img, exposure=1.0,
                                        tint=(1, 1, 1), noise_sigma=0.002,
                                        rng=rng), 0, 1)
    save_png(out_dir / "reference_shot.png", ref_shot, None, bits=bits)

    # RGBA 版本：右下角放一块半透明/全透明区域
    alpha = np.ones((h, w), dtype=np.float64)
    if transparent_corner:
        alpha[h - border:, w - border:] = 0.0
        # 半透明过渡带
        alpha[h - border - 8:h - border, w - border - 8:w - border] = \
            np.linspace(0.2, 0.8, 8)[:, None]
    save_png(out_dir / "reference_shot_rgba.png", ref_shot, alpha,
             bits=bits, mode_original="RGBA")

    rect_by_id = {p["id"]: p["rect"] for p in chart_patches}

    def make_shot(path: Path, exp: float, rng_: np.random.Generator,
                  with_defects: bool) -> None:
        img = camera_transform(base_img, exposure=exp, rng=rng_)
        if with_defects:
            # 整块过曝：再叠一层增益并截断
            for pid in overexposed:
                x0, y0, x1, y1 = rect_by_id[pid]
                img[y0:y1, x0:x1, :] = np.clip(
                    img[y0:y1, x0:x1, :] * 1.45, 0.0, 1.0)
            # 局部高光斑：高斯亮斑，强到自然产生截断
            for pid in highlights:
                x0, y0, x1, y1 = rect_by_id[pid]
                cx, cy = (x0 + x1) / 2 - cell * 0.12, \
                         (y0 + y1) / 2 - cell * 0.12
                spot = _gaussian_spot((h, w), (cx, cy),
                                      sigma=cell * 0.16,
                                      amplitude=highlight_strength)
                img = img + spot[:, :, None]
        img = np.clip(img, 0.0, 1.0)
        save_png(path, img, None, bits=bits)

    make_shot(out_dir / "exposure_shot.png", exposure,
              np.random.default_rng(seed + 1), True)
    make_shot(out_dir / "second_batch.png", exposure * 0.88,
              np.random.default_rng(seed + 2), True)

    design = {
        "exposure": exposure,
        "overexposed_patches": list(overexposed),
        "highlight_patches": list(highlights),
        "size": [w, h],
        "bits": bits,
        "held_out_suggestion": ["06", "12", "18", "22"],
    }
    with open(out_dir / "synth_design.json", "w", encoding="utf-8") as fh:
        json.dump(design, fh, ensure_ascii=False, indent=2)
    return {
        "dir": str(out_dir),
        "chart": str(out_dir / "chart.json"),
        "references": str(out_dir / "references.json"),
        "reference_shot": str(out_dir / "reference_shot.png"),
        "reference_shot_rgba": str(out_dir / "reference_shot_rgba.png"),
        "exposure_shot": str(out_dir / "exposure_shot.png"),
        "second_batch": str(out_dir / "second_batch.png"),
        "design": design,
    }
