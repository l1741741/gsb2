"""生成可复现的合成 Bayer 图样，用于离线验证修补流程。

图样内容
--------
* 一条斜向高反差边（约 3 像素宽的平滑过渡，避免混叠成灰带测试失真）；
* 右上角近饱和亮区（约 62000/65535）与暗区（约 2000）；
* 按 CFA 颜色区分的固定基线 + 确定性小幅噪声，模拟增益后的 Bayer 平面；
* 人工坏点：孤立热点、孤立冷点、紧邻簇（2 连点、2x2 块）、跨裁片边缘点、
  贴边/贴角点，以及一个落在裁片之外的坐标。

同时输出两种奇偶起点的裁片（偶起点 / 奇起点），用于验证真实色位识别
不随裁掉奇行奇列而错位。
"""

from __future__ import annotations

from pathlib import Path

import numpy as np

from .bayer import PHASE_CHARS, color_at
from .io_utils import write_png16

SENSOR_H, SENSOR_W = 64, 72
DARK = 2200
BRIGHT = 62000
TRANSITION_HALF_WIDTH = 1.6

# (row, col, kind, 备注)；kind: hot / cold / dead
SEED_DEFECTS: list[tuple[int, int, str, str]] = [
    (12, 20, "hot", "isolated_hot_dark_side"),
    (18, 46, "cold", "isolated_cold_bright_side"),
    (30, 24, "hot", "cluster_pair_a"),
    (30, 26, "hot", "cluster_pair_b_same_color"),
    (40, 40, "hot", "cluster_block_2x2_a"),
    (40, 41, "hot", "cluster_block_2x2_b"),
    (41, 40, "hot", "cluster_block_2x2_c"),
    (41, 41, "hot", "cluster_block_2x2_d"),
    (8, 60, "hot", "near_saturation_zone"),
]

# 两种奇偶起点的裁片（覆盖同一批坏点，外加各自的贴角/贴边缺陷）。
# 角点颜色随起点奇偶翻转：偶起点角为 R/B（无对角同色邻居，易参考不足），
# 奇起点角为 G（带对角邻居，多走 flat_mean）。奇裁片在角上放两个相邻 R/B
# 位组成小簇，进一步压低可用参考，保证“保留原值”分支同样被覆盖。
CROPS = {
    "crop_even": {
        "origin": (4, 6),
        "size": (40, 48),
        "extra_defects": [
            (0, 0, "hot", "crop_corner_topleft_R"),
            (39, 47, "cold", "crop_corner_bottomright_B"),
        ],
    },
    "crop_odd": {
        "origin": (5, 7),
        "size": (40, 48),
        "extra_defects": [
            (0, 47, "hot", "crop_corner_topright_G"),
            (39, 0, "cold", "crop_corner_bottomleft_G"),
            (0, 0, "hot", "crop_edge_RB_cluster_a"),
            (0, 2, "hot", "crop_edge_RB_cluster_b"),
            (0, 4, "hot", "crop_edge_RB_cluster_c"),
            (0, 6, "hot", "crop_edge_RB_cluster_d"),
            (2, 0, "hot", "crop_edge_RB_lonely"),
        ],
    },
}

# 写进传感器表、但落在两个裁片之外的点，验证 out_of_crop 记录。
OUT_OF_CROP_POINTS = [(2, 2), (60, 70)]


def _smoothstep(edge0: float, edge1: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - edge0) / (edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def synthesize_sensor(pattern: str = "RGGB", seed: int = 48307) -> np.ndarray:
    """构造 16 位合成传感器原图（uint16）。"""
    rng = np.random.default_rng(seed)
    rows = np.arange(SENSOR_H).reshape(-1, 1)
    cols = np.arange(SENSOR_W).reshape(1, -1)

    # 斜边：col - 1.4*row = 30，暗区在左下、亮区在右上。
    signed_dist = (cols - 1.4 * rows - 30.0) / np.sqrt(1.0 + 1.4**2)
    blend = _smoothstep(-TRANSITION_HALF_WIDTH, TRANSITION_HALF_WIDTH, signed_dist)
    base = DARK + (BRIGHT - DARK) * blend

    # 按 CFA 颜色加固定基线与确定性噪声（同色位噪声幅度一致，不破坏平面结构）。
    color_bias = {"R": 120.0, "G": 0.0, "B": -90.0}
    noise_scale = {"R": 18.0, "G": 14.0, "B": 20.0}
    image = np.zeros((SENSOR_H, SENSOR_W), dtype=np.float64)
    for r in range(SENSOR_H):
        for c in range(SENSOR_W):
            ch = color_at(pattern, r, c)
            image[r, c] = base[r, c] + color_bias[ch]

    noise = rng.normal(0.0, 1.0, size=image.shape)
    scales = np.zeros_like(image)
    for r in range(SENSOR_H):
        for c in range(SENSOR_W):
            scales[r, c] = noise_scale[color_at(pattern, r, c)]
    image = np.clip(image + noise * scales, 0, 65535)
    sensor = np.floor(image + 0.5).astype(np.uint16)

    # 注入人工坏点（在干净图样上改值，真值可由邻域恢复）。
    for r, c, kind, _note in SEED_DEFECTS:
        sensor[r, c] = _defect_value(kind, rng)
    return sensor


def _defect_value(kind: str, rng: np.random.Generator) -> int:
    if kind == "hot":
        return int(65535 - int(rng.integers(0, 40)))
    if kind == "cold":
        return int(rng.integers(0, 30))
    if kind == "dead":
        return 0
    raise ValueError(f"未知坏点类型 {kind}")


def _write_simple_csv(
    path: Path, rows: list[tuple[int, int, str, str]], frame: str
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    prefix = "sensor" if frame == "sensor" else "crop"
    with open(path, "w", newline="", encoding="utf-8") as f:
        f.write(f"{prefix}_row,{prefix}_col,kind,note\n")
        f.writelines(f"{r},{c},{kind},{note}\n" for r, c, kind, note in rows)


def generate_sample(
    out_dir: str | Path, pattern: str = "RGGB", seed: int = 48307
) -> dict[str, Path]:
    """生成整套图样并落盘，返回 路径名 -> Path 的字典。"""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(seed + 1)

    sensor = synthesize_sensor(pattern, seed)
    paths: dict[str, Path] = {}
    paths["sensor_png"] = out / "sensor_full.png"
    write_png16(paths["sensor_png"], sensor)

    # 传感器坐标系的完整坏点表（含裁片外点）。
    sensor_rows = list(SEED_DEFECTS) + [
        (r, c, "hot", "outside_both_crops") for r, c in OUT_OF_CROP_POINTS
    ]
    paths["sensor_defects"] = out / "defects_sensor.csv"
    _write_simple_csv(paths["sensor_defects"], sensor_rows, "sensor")

    for name, spec in CROPS.items():
        orr, occ = spec["origin"]
        ch, cw = spec["size"]
        crop = sensor[orr : orr + ch, occ : occ + cw].copy()

        crop_rows: list[tuple[int, int, str, str]] = []
        for r, c, kind, note in SEED_DEFECTS:
            cr, cc = r - orr, c - occ
            if 0 <= cr < ch and 0 <= cc < cw:
                crop_rows.append((cr, cc, kind, note + "_cropframe"))
        for r, c, kind, note in spec["extra_defects"]:
            crop_rows.append((r, c, kind, note))
            crop[r, c] = _defect_value(kind, rng)

        crop_dir = out / name
        paths[f"{name}_png"] = crop_dir / "crop.png"
        paths[f"{name}_defects_crop"] = crop_dir / "defects_crop.csv"
        write_png16(paths[f"{name}_png"], crop)
        _write_simple_csv(paths[f"{name}_defects_crop"], crop_rows, "crop")

        # 同一张裁片再给一份传感器坐标系表，验证两种输入帧等价。
        sensor_frame_rows = [
            (r + orr, c + occ, kind, note) for r, c, kind, note in crop_rows
        ]
        paths[f"{name}_defects_sensor"] = crop_dir / "defects_sensor.csv"
        _write_simple_csv(paths[f"{name}_defects_sensor"], sensor_frame_rows, "sensor")

    # 机器可读的生成参数，供测试与复现核对。
    meta = out / "sample_meta.txt"
    meta.write_text(
        f"pattern={pattern}\nseed={seed}\n"
        f"sensor_size={SENSOR_H}x{SENSOR_W}\n"
        + "\n".join(
            f"{name}_origin={spec['origin'][0]},{spec['origin'][1]} "
            f"size={spec['size'][0]}x{spec['size'][1]}"
            for name, spec in CROPS.items()
        )
        + "\nphase_block="
        + "/".join("".join(row) for row in PHASE_CHARS[pattern])
        + "\n",
        encoding="utf-8",
    )
    paths["meta"] = meta
    return paths
