"""生成"不对称方向性拖影"复原样例(需求 5)。

场景(归一化亮度):
  - 左边界一条全高亮边(模拟图左边的亮物/样件边缘), 用于边界环绕检查;
  - 靠左一条竖向亮刻线(x≈10.5), 靠近左边界, 用于核原点偏移的位置检查;
  - 中部一条低噪长刻线(水平暗槽 + 亮边 + 若干刻度), 位于干净低噪区;
  - 右上一块平坦高噪底矩形, 用于比较不同正则强度下的噪声放大。

退化:
  - 不对称 PSF: 垂直方向小抖动(σ≈1.7px), 水平方向单向长拖尾(向右 τ≈7.5px),
    核原点位于数组偏左 [oy=4, ox=10](非中心), 核左侧保留一小段反向抖动能量;
  - 先卷积再叠加传感器噪声(全局低噪 + 高噪块), 量化为 8/16 位 PNG。

用法:
  python -m psf_deblur.samplegen --out samples/asymmetric --seed 42
"""
from __future__ import annotations

import argparse
import json
import os

import numpy as np
from PIL import Image

from .conv import blur_image
from .imgio import write_gray_png

H, W = 480, 640
PH, PW = 9, 35
ORIGIN = (4, 10)  # [oy, ox]: 点光源锚点在核数组中的位置(非中心)

# 关键元素坐标(半开区间 / 中心)
LEFT_EDGE_BOX = [0, 0, H, 2]          # 左边界高亮条 [y0,x0,y1,x1)
NEAR_TICK = {"x0": 10, "x1": 12, "y0": 150, "y1": 330, "value": 0.95,
             "expected_center_x": 10.5}
LONG_BAR = {"y_dark": [300, 302], "x0": 70, "x1": 560, "dark_value": 0.16,
            "rim_y": 298, "rim_value": 0.88, "expected_center_y": 301.0}
NOISE_PATCH = [40, 330, 170, 600]     # 高噪平坦底 [y0,x0,y1,x1)
NOISE_SIGMA_GLOBAL = 0.004
NOISE_SIGMA_PATCH = 0.035


def build_psf() -> np.ndarray:
    """构造不对称单向拖影核(未归一)。"""
    oy, ox = ORIGIN
    yy = np.arange(PH) - oy
    # 垂直方向: 小幅抖动(近高斯)
    jy = np.exp(-(yy ** 2) / (2 * 1.7 ** 2))
    xx = np.arange(PW) - ox
    tx = np.zeros(PW, dtype=np.float64)
    for j, d in enumerate(xx):
        if d < 0:
            # 锚点左侧: 一小段较短的反向抖动能量(使循环边界对照可见)
            tx[j] = 0.55 * np.exp(d / 2.6)
        else:
            # 锚点右侧: 同方向长拖尾, 指数衰减 + 轻微不均匀
            tx[j] = np.exp(-d / 7.5) * (1.0 + 0.10 * np.sin(d * 1.7))
    p = np.outer(jy, tx)
    p = np.maximum(p, 0.0)
    return p


def build_truth(rng: np.random.Generator) -> np.ndarray:
    """构造干净真值场景。"""
    y = np.arange(H)[:, None]
    x = np.arange(W)[None, :]
    base = (
        0.55
        + 0.018 * (y / H - 0.5)
        + 0.010 * np.sin(x / 90.0) * np.cos(y / 70.0)
    )
    scene = np.broadcast_to(base, (H, W)).copy()

    # 左边界高亮物(样件左边/亮边)
    y0, x0, y1, x1 = LEFT_EDGE_BOX
    scene[y0:y1, x0:x1] = 0.97

    # 靠边竖向亮刻线
    scene[NEAR_TICK["y0"]:NEAR_TICK["y1"], NEAR_TICK["x0"]:NEAR_TICK["x1"]] = NEAR_TICK["value"]

    # 低噪长刻线: 亮边(受光棱) + 暗槽
    bar_x0, bar_x1 = LONG_BAR["x0"], LONG_BAR["x1"]
    scene[LONG_BAR["rim_y"], bar_x0:bar_x1] = LONG_BAR["rim_value"]
    scene[LONG_BAR["y_dark"][0]:LONG_BAR["y_dark"][1], bar_x0:bar_x1] = LONG_BAR["dark_value"]
    # 长线上的若干刻度(细节)
    for tx0 in (150, 250, 350, 450):
        scene[294:307, tx0] = 0.12

    # 高噪平坦底本身保持平坦(噪声在观测阶段加入)
    return np.clip(scene, 0.0, 1.0)


def add_sensor_noise(blurred: np.ndarray, rng: np.random.Generator) -> tuple[np.ndarray, dict]:
    """全局低噪 + 高噪矩形块; 返回裁剪到 [0,1] 的观测与噪声统计。"""
    noise = rng.standard_normal((H, W)) * NOISE_SIGMA_GLOBAL
    y0, x0, y1, x1 = NOISE_PATCH
    noise[y0:y1, x0:x1] += rng.standard_normal((y1 - y0, x1 - x0)) * NOISE_SIGMA_PATCH
    obs = blurred + noise
    n_clip = int(np.sum((obs < 0) | (obs > 1)))
    obs = np.clip(obs, 0.0, 1.0)
    return obs, {"noise_clipped_pixels": n_clip,
                 "sigma_global_norm": NOISE_SIGMA_GLOBAL,
                 "sigma_patch_norm": NOISE_SIGMA_PATCH}


def quantize_png(arr01: np.ndarray, bitdepth: int, path: str) -> None:
    write_gray_png(path, arr01, bitdepth, clip=True)


def generate(out_dir: str, seed: int = 42) -> dict:
    os.makedirs(out_dir, exist_ok=True)
    rng = np.random.default_rng(seed)

    psf_raw = build_psf()
    psf_unit = psf_raw / psf_raw.sum()  # 样例参考核本身也归一到单位能量

    truth = build_truth(rng)
    # 用与工具相同的约定生成退化: 零延拓线性卷积(裁剪到同尺寸)
    blurred = blur_image(truth, psf_unit, ORIGIN, boundary="zero", pad=48)
    observed, noise_info = add_sensor_noise(blurred, rng)

    files = {}
    for bit, tag in ((16, "16"), (8, "8")):
        quantize_png(truth, bit, os.path.join(out_dir, f"truth_{tag}.png"))
        quantize_png(observed, bit, os.path.join(out_dir, f"observed_{tag}.png"))
        quantize_png(psf_unit, bit, os.path.join(out_dir, f"psf_{tag}.png"))
        files[f"truth_{tag}"] = f"truth_{tag}.png"
        files[f"observed_{tag}"] = f"observed_{tag}.png"
        files[f"psf_{tag}"] = f"psf_{tag}.png"

    manifest = {
        "description": "不对称方向性拖影合成样例: 靠边亮刻线 + 左边界亮物 + 低噪长条 + 高噪平坦底",
        "seed": seed,
        "size_hw": [H, W],
        "bit_depths": [8, 16],
        "files": files,
        "psf": {
            "shape_hw": [PH, PW],
            "origin_oy_ox": list(ORIGIN),
            "construction": "垂直小抖动高斯(sigma=1.7); 水平锚点左侧短反向尾(0.55*exp(d/2.6)), "
                            "右侧单向长拖尾(exp(-d/7.5) 带轻微调制); 已 sum 归一",
            "reach": {"top": PH - 1 - ORIGIN[0], "bottom": ORIGIN[0],
                      "left": PW - 1 - ORIGIN[1], "right": ORIGIN[1]},
        },
        "elements": {
            "left_bright_edge": {"box_yx": LEFT_EDGE_BOX, "value": 0.97,
                                 "note": "左边界全高亮物; wrap 循环边界下其左侧负偏移能量会卷绕到右缘"},
            "near_edge_tick": {**NEAR_TICK,
                               "note": "靠边竖向亮刻线; 用正确原点复原后质心应≈11.0"},
            "long_bar": {**LONG_BAR, "tick_x": [150, 250, 350, 450],
                         "note": "低噪区水平长刻线(暗槽 y=300-301, 亮棱 y=298)"},
            "high_noise_flat_patch": {"box_yx": NOISE_PATCH,
                                      "sigma_added": NOISE_SIGMA_PATCH},
        },
        "noise": noise_info,
        "expected_position_checks": [
            {"name": "靠边亮刻线(正确原点)", "axis": "x",
             "band": [NEAR_TICK["y0"], NEAR_TICK["y1"]], "search": [0, 40],
             "expected_center": NEAR_TICK["expected_center_x"]},
            {"name": "低噪长刻线", "axis": "y", "band": [LONG_BAR["x0"], LONG_BAR["x1"]],
             "search": [288, 314], "polarity": "dark",
             "expected_center": LONG_BAR["expected_center_y"]},
        ],
    }
    with open(os.path.join(out_dir, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)

    # 控制台/日志用的核预览(带原点标记)
    from .sheets import psf_preview
    psf_preview(psf_unit, ORIGIN, os.path.join(out_dir, "psf_preview.png"))
    return manifest


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="生成不对称拖影复原样例")
    ap.add_argument("--out", default="samples/asymmetric", help="输出目录")
    ap.add_argument("--seed", type=int, default=42)
    args = ap.parse_args(argv)
    m = generate(args.out, args.seed)
    print(f"样例已生成到 {os.path.abspath(args.out)}")
    print(f"  图像尺寸 {m['size_hw']}, 位深 {m['bit_depths']}, PSF {m['psf']['shape_hw']} "
          f"原点 {m['psf']['origin_oy_ox']}")
    print(f"  关键位置: 靠边刻线 x≈{m['elements']['near_edge_tick']['expected_center_x']}, "
          f"长刻线 y≈{m['elements']['long_bar']['expected_center_y']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
