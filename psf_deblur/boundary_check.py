"""边界模式对照检查(需求 3)。

在同一张样例上分别用 mirror / edge / zero / wrap 跑同一档复原, 并:
  1. 对真值做同核正向模糊, 量化右缘条带能量 —— 直接验证"图左边的亮物不会跑到右边";
  2. 输出左缘(亮物+靠边刻线)与右缘裁剪放大对照图;
  3. 写 boundary_check.json。
wrap(循环)作为反例: 左缘全高亮条的负偏移能量会卷绕到右缘。
"""
from __future__ import annotations

import json
import os

import numpy as np

from . import sheets
from .conv import blur_image
from .deconv import deconvolve_multi
from .imgio import read_gray, to_float01
from .psf import load_kernel_array, validate_and_normalize_psf

MODES = ["mirror", "edge", "zero", "wrap"]
LEFT_CROP = [120, 0, 380, 80]      # y0,x0,y1,x1: 左缘亮条 + 靠边刻线
RIGHT_CROP = [120, 600, 380, 640]  # 右缘: 循环卷绕可能出现亮物鬼影的位置
RIGHT_BAND_X = slice(628, 640)


def _band_energy(a: np.ndarray) -> dict:
    band = a[:, RIGHT_BAND_X]
    return {"right_band_max_norm": float(band.max()),
            "right_band_mean_norm": float(band.mean()),
            "right_band_rms_norm": float(np.sqrt((band ** 2).mean()))}


def _right_leak_excess(a: np.ndarray, y0: int = 120, y1: int = 380) -> float:
    """右缘条带相对其左侧干净背景(列 600..627 中位数)的最大抬升。

    用于量化 wrap 循环边界把左缘亮物卷绕到右缘的鬼影强度(归一亮度)。
    """
    prof = a[y0:y1, :].mean(axis=0)
    base = float(np.median(prof[600:628]))
    return float(np.max(prof[628:640] - base))


def run_boundary_check(sample_dir: str, out_dir: str, lam: float = 1e-2) -> dict:
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(sample_dir, "manifest.json"), encoding="utf-8") as f:
        man = json.load(f)
    oy, ox = man["psf"]["origin_oy_ox"]
    bit = 16 if os.path.isfile(os.path.join(sample_dir, "observed_16.png")) else 8
    obs_u, bit_read, _ = read_gray(os.path.join(sample_dir, f"observed_{bit}.png"))
    bit = bit_read
    obs01 = to_float01(obs_u, bit)
    truth01 = None
    tp = os.path.join(sample_dir, f"truth_{bit}.png")
    if os.path.isfile(tp):
        truth01 = to_float01(read_gray(tp)[0], bit)
    psf_raw = load_kernel_array(os.path.join(sample_dir, f"psf_{bit}.png"))
    psf, _ = validate_and_normalize_psf(psf_raw, (oy, ox), "sum")

    records = []
    left_panels, right_panels = [], []
    cy0, cx0, cy1, cx1 = LEFT_CROP
    ry0, rx0, ry1, rx1 = RIGHT_CROP

    for mode in MODES:
        rec = {"mode": mode}
        # 正向模糊(真值)的右缘泄漏
        if truth01 is not None:
            blurred = blur_image(truth01, psf, (oy, ox), boundary=mode)
            rec["forward_truth"] = _band_energy(blurred)
            rec["forward_truth"]["right_leak_excess_norm"] = _right_leak_excess(blurred)
        # 复原
        x = deconvolve_multi(obs01, psf, (oy, ox), [lam], [mode], boundary=mode)[0].x
        rec["restored"] = _band_energy(x)
        rec["restored"]["right_leak_excess_norm"] = _right_leak_excess(x)
        records.append(rec)

        color_note = {"mirror": "默认推荐", "edge": "边缘延拓",
                      "zero": "零填充", "wrap": "循环(反例)"}[mode]
        left_panels.append({
            "rgb": sheets.gray_to_rgb(x[cy0:cy1, cx0:cx1], 0.10, 0.85),
            "title": f"左缘裁剪 · {mode}", "subtitle": color_note,
        })
        right_panels.append({
            "rgb": sheets.gray_to_rgb(x[ry0:ry1, rx0:rx1], 0.10, 0.85),
            "title": f"右缘裁剪 · {mode}", "subtitle": color_note,
        })

    sheets.crop_compare_sheet(left_panels, os.path.join(out_dir, "boundary_left.png"),
                              zoom=2, cols=4)
    sheets.crop_compare_sheet(right_panels, os.path.join(out_dir, "boundary_right.png"),
                              zoom=3, cols=4)

    payload = {"sample_dir": os.path.abspath(sample_dir), "lam": lam,
               "left_crop": LEFT_CROP, "right_crop": RIGHT_CROP, "records": records}
    with open(os.path.join(out_dir, "boundary_check.json"), "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)

    print("边界模式对照(右缘 628..640 列相对背景抬升 leak, 归一亮度):")
    for r in records:
        ft = r.get("forward_truth", {})
        rs = r["restored"]
        print(f"  {r['mode']:<7s} 正向 leak={ft.get('right_leak_excess_norm', float('nan')):+.4f} "
              f"右带max={ft.get('right_band_max_norm', float('nan')):.4f} | "
              f"复原 leak={rs['right_leak_excess_norm']:+.4f} 右带max={rs['right_band_max_norm']:.4f}")
    return payload
