"""核原点偏移的复原位置检查(需求 5 末条)。

同一张观测、同一个核数组, 只改变配置原点:
  - correct : manifest 记录的真实原点 [oy, ox](样例生成时使用);
  - shift   : 沿拖影方向偏移若干像素的错误原点;
  - center  : 想当然的核中心原点(非中心核常见误用)。
比较靠边竖向刻线的加权质心与 FWHM: 正确原点应把位置恢复到真值附近且线更窄;
错误原点会带来质心偏移/重影/展宽。输出 JSON 与带标记的对照图。
"""
from __future__ import annotations

import json
import os

import numpy as np

from . import sheets
from .deconv import deconvolve_multi
from .imgio import read_gray, to_float01
from .metrics import line_position
from .psf import load_kernel_array, validate_and_normalize_psf


def _load_sample(sample_dir: str):
    with open(os.path.join(sample_dir, "manifest.json"), "r", encoding="utf-8") as f:
        man = json.load(f)
    bit = 16 if os.path.isfile(os.path.join(sample_dir, "observed_16.png")) else 8
    obs_u, b, _ = read_gray(os.path.join(sample_dir, f"observed_{bit}.png"))
    obs01 = to_float01(obs_u, b)
    psf_raw = load_kernel_array(os.path.join(sample_dir, f"psf_{bit}.png"))
    truth01 = None
    tp = os.path.join(sample_dir, f"truth_{bit}.png")
    if os.path.isfile(tp):
        t_u, tb, _ = read_gray(tp)
        truth01 = to_float01(t_u, tb)
    return man, obs01, psf_raw, truth01, b


def run_position_check(sample_dir: str, out_dir: str, lam: float = 1e-2,
                        boundary: str = "mirror") -> dict:
    os.makedirs(out_dir, exist_ok=True)
    man, obs01, psf_raw, truth01, bit = _load_sample(sample_dir)
    oy, ox = man["psf"]["origin_oy_ox"]
    ph, pw = man["psf"]["shape_hw"]
    tick = man["elements"]["near_edge_tick"]
    band = (tick["y0"], tick["y1"])
    search = (4, 24)
    expected = float(tick["expected_center_x"])

    variants = [
        {"key": "correct", "label": f"正确原点 [{oy},{ox}]", "origin": (oy, ox)},
        {"key": "shift", "label": f"原点右偏 +8 [{oy},{ox + 8}]", "origin": (oy, ox + 8)},
        {"key": "center", "label": f"误用核中心 [{ph // 2},{pw // 2}]",
         "origin": (ph // 2, pw // 2)},
    ]

    rows = []
    panels = []
    # 观测面板
    obs_pos = line_position(obs01, "x", band, search, "bright")
    panels.append({
        "rgb": sheets.draw_markers(
            sheets.gray_to_rgb(obs01, 0.0, 1.0),
            [{"x": obs_pos["center"], "color": (255, 80, 80), "label": "obs centroid",
              "value": f"{obs_pos['center']:.1f}"}]),
        "title": "模糊观测(靠边刻线)", "subtitle": f"质心 {obs_pos['center']:.2f}px",
    })
    if truth01 is not None:
        tr_pos = line_position(truth01, "x", band, search, "bright")
        panels.append({
            "rgb": sheets.draw_markers(
                sheets.gray_to_rgb(truth01, 0.0, 1.0),
                [{"x": tr_pos["center"], "color": (80, 255, 120), "label": "truth",
                  "value": f"{tr_pos['center']:.1f}"}]),
            "title": "真值", "subtitle": f"质心 {tr_pos['center']:.2f}px",
        })

    for v in variants:
        try:
            psf, diag = validate_and_normalize_psf(psf_raw, v["origin"], "sum")
        except Exception as e:  # noqa: BLE001
            rows.append({"variant": v["key"], "label": v["label"], "origin": list(v["origin"]),
                         "error": str(e)})
            continue
        res = deconvolve_multi(obs01, psf, v["origin"], [lam], [v["key"]],
                               boundary=boundary)[0]
        pos = line_position(res.x, "x", band, search, "bright")
        err = abs(pos["center"] - expected)
        rows.append({
            "variant": v["key"], "label": v["label"], "origin": list(v["origin"]),
            "centroid_x": pos["center"], "expected_x": expected,
            "position_error_px": err, "fwhm_px": pos["fwhm_px"],
            "contrast": pos["profile_contrast"],
            "lambda": lam, "boundary": boundary,
        })
        marker_color = (80, 255, 120) if v["key"] == "correct" else (255, 170, 0)
        rgb = sheets.draw_markers(
            sheets.gray_to_rgb(res.x, 0.0, 1.0),
            [{"x": pos["center"], "color": marker_color, "label": v["key"],
              "value": f"{pos['center']:.1f}"}],
        )
        panels.append({
            "rgb": rgb,
            "title": f"复原 {v['label']}",
            "subtitle": f"质心 {pos['center']:.2f} / 期望 {expected:.1f} / 偏差 {err:.2f}px / FWHM {pos['fwhm_px']:.1f}",
        })

    sheets.contact_sheet(panels, os.path.join(out_dir, "position_check.png"),
                         cols=min(3, len(panels)), cell_width=520)
    payload = {"sample_dir": os.path.abspath(sample_dir), "lam": lam,
               "expected_near_tick_x": expected, "rows": rows,
               "summary": {r["variant"]: {k: r.get(k) for k in
                                          ("origin", "centroid_x", "position_error_px", "fwhm_px")}
                           for r in rows if "centroid_x" in r}}
    with open(os.path.join(out_dir, "position_check.json"), "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)

    # 控制台简表
    print(f"原点位置检查(靠边刻线期望 x={expected}):")
    for r in rows:
        if "centroid_x" in r:
            print(f"  {r['label']:<28s} 质心={r['centroid_x']:6.2f}  偏差={r['position_error_px']:5.2f}px"
                  f"  FWHM={r['fwhm_px']:4.1f}")
        else:
            print(f"  {r['label']}: 失败 {r['error']}")
    return payload
