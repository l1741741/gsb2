"""按 Config 跑完整复原流程并写出全部产物与报告。"""
from __future__ import annotations

import json
import os
from datetime import datetime

import numpy as np

from . import sheets
from .config import Config, load_config_file, ConfigError
from .deconv import deconvolve_multi
from .imgio import read_gray, to_float01, write_gray_png, write_npy
from .metrics import (
    clip_stats,
    comparison_stats,
    high_frequency_energy_map,
    line_position,
    region_std,
    residual_stats,
)
from .psf import load_kernel_array, validate_and_normalize_psf


def _jsonable(o):
    if isinstance(o, (np.floating,)):
        return float(o)
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, np.ndarray):
        return o.tolist()
    if isinstance(o, (tuple, list)):
        return [_jsonable(x) for x in o]
    if isinstance(o, dict):
        return {str(k): _jsonable(v) for k, v in o.items()}
    return o


def _sanitize(name: str) -> str:
    return "".join(c if c.isalnum() or c in "._-" else "_" for c in str(name))[:60] or "run"


def build_boundary_regions(cfg: Config, img_shape: tuple[int, int],
                           tile_box: tuple[int, int, int, int],
                           roi_in_tile: tuple[int, int, int, int] | None,
                           psf_diag: dict) -> list[dict]:
    """生成边界影响图的标注区域(全图坐标)。"""
    H, W = img_shape
    ty0, tx0, ty1, tx1 = tile_box
    reach = psf_diag["reach"]
    regions: list[dict] = []

    if cfg.boundary == "wrap":
        # 循环边界: 四条边的核支撑带都存在对侧卷绕风险
        w = max(reach.values())
        regions += [
            {"kind": "border_band", "box": [0, 0, w, W], "color": (255, 140, 0),
             "label": f"循环边界: 顶带 {w}px(可能卷绕到对侧)", "alpha": 70},
            {"kind": "border_band", "box": [H - w, 0, H, W], "color": (255, 140, 0),
             "label": f"循环边界: 底带 {w}px", "alpha": 70},
            {"kind": "border_band", "box": [0, 0, H, w], "color": (255, 140, 0),
             "label": f"循环边界: 左带 {w}px", "alpha": 70},
            {"kind": "border_band", "box": [0, W - w, H, W], "color": (255, 140, 0),
             "label": f"循环边界: 右带 {w}px(左边亮物可能卷到这里)", "alpha": 70},
        ]
        return regions

    # 常规延拓: 按核在各方向的支撑半径标边界敏感带
    rt, rb, rl, rr = reach["top"], reach["bottom"], reach["left"], reach["right"]
    if rt > 0:
        regions.append({"kind": "border_band", "box": [0, 0, rt, W],
                        "color": (255, 90, 90), "label": f"上边界影响带 {rt}px(延拓:{cfg.boundary})", "alpha": 55})
    if rb > 0:
        regions.append({"kind": "border_band", "box": [H - rb, 0, H, W],
                        "color": (255, 90, 90), "label": f"下边界影响带 {rb}px", "alpha": 55})
    if rl > 0:
        regions.append({"kind": "border_band", "box": [0, 0, H, rl],
                        "color": (255, 90, 90), "label": f"左边界影响带 {rl}px(左侧亮物靠延拓不跨边)", "alpha": 55})
    if rr > 0:
        regions.append({"kind": "border_band", "box": [0, W - rr, H, W],
                        "color": (255, 90, 90), "label": f"右边界影响带 {rr}px", "alpha": 55})

    if cfg.roi is not None:
        y0, x0, y1, x1 = cfg.roi
        halo = cfg.roi_halo
        # 处理瓦片(含邻域)
        regions.append({"kind": "tile", "box": [ty0, tx0, ty1, tx1],
                        "color": (80, 160, 255), "label": "局部处理瓦片(含保留邻域)", "alpha": 45})
        # halo 四环
        if y0 - ty0 > 0:
            regions.append({"kind": "halo", "box": [ty0, tx0, y0, tx1], "color": (60, 220, 220),
                            "label": f"拼接邻域 halo 上 {y0 - ty0}px(参与计算不写回)", "alpha": 50})
        if ty1 - y1 > 0:
            regions.append({"kind": "halo", "box": [y1, tx0, ty1, tx1], "color": (60, 220, 220),
                            "label": f"拼接邻域 halo 下 {ty1 - y1}px", "alpha": 50})
        if x0 - tx0 > 0:
            regions.append({"kind": "halo", "box": [y0, tx0, y1, x0], "color": (60, 220, 220),
                            "label": f"拼接邻域 halo 左 {x0 - tx0}px", "alpha": 50})
        if tx1 - x1 > 0:
            regions.append({"kind": "halo", "box": [y0, x1, y1, tx1], "color": (60, 220, 220),
                            "label": f"拼接邻域 halo 右 {tx1 - x1}px", "alpha": 50})
        # 写回 ROI
        regions.append({"kind": "roi", "box": [y0, x0, y1, x1], "color": (70, 230, 120),
                        "label": "ROI 写回区(与原图拼接)", "alpha": 60})
        # 瓦片贴到图像边的位置 = 真实图像边界, 延拓在这些边生效
        if ty0 == 0:
            regions.append({"kind": "border_band", "box": [0, tx0, min(rt, H), tx1],
                            "color": (255, 90, 90), "label": "瓦片贴上边: 边界延拓生效", "alpha": 70})
        if ty1 == H:
            regions.append({"kind": "border_band", "box": [max(0, H - rb), tx0, H, tx1],
                            "color": (255, 90, 90), "label": "瓦片贴下边: 边界延拓生效", "alpha": 70})
        if tx0 == 0:
            regions.append({"kind": "border_band", "box": [ty0, 0, ty1, min(rl, W)],
                            "color": (255, 90, 90), "label": "瓦片贴左边(亮物侧): 延拓防跨边", "alpha": 70})
        if tx1 == W:
            regions.append({"kind": "border_band", "box": [ty0, max(0, W - rr), ty1, W],
                            "color": (255, 90, 90), "label": "瓦片贴右边: 边界延拓生效", "alpha": 70})
    return regions


def run_pipeline(cfg: Config, config_path: str | None = None) -> dict:
    out = cfg.output_dir
    os.makedirs(out, exist_ok=True)
    t0 = datetime.now()

    # ---------- 1. 读取观测图像 ----------
    img_u, bit, img_meta = read_gray(cfg.image_path)
    img01 = to_float01(img_u, bit)
    H, W = img01.shape

    # ---------- 2. 读取/校验/归一 PSF ----------
    psf_raw = load_kernel_array(cfg.psf_path)
    psf, psf_diag = validate_and_normalize_psf(psf_raw, cfg.origin, cfg.psf_normalization)
    sheets.psf_preview(psf, cfg.origin, os.path.join(out, "psf_preview.png"))

    # ---------- 3. 可选真值 ----------
    truth01 = None
    if cfg.truth_path:
        t_u, t_bit, t_meta = read_gray(cfg.truth_path)
        if t_u.shape != img_u.shape:
            raise ConfigError(
                f"真值尺寸 {t_u.shape} 与观测 {img_u.shape} 不一致; 要求同尺寸同位深体系。"
            )
        truth01 = to_float01(t_u, t_bit)

    # ---------- 4. ROI / 处理瓦片 ----------
    if cfg.roi is not None:
        y0, x0, y1, x1 = cfg.roi
        if not (0 <= y0 < y1 <= H and 0 <= x0 < x1 <= W):
            raise ConfigError(f"roi={cfg.roi} 超出图像范围 {H}×{W}")
        halo = cfg.roi_halo
        ty0, tx0 = max(0, y0 - halo), max(0, x0 - halo)
        ty1, tx1 = min(H, y1 + halo), min(W, x1 + halo)
        tile_box = (ty0, tx0, ty1, tx1)
        roi_in_tile = (y0 - ty0, x0 - tx0, y1 - ty0, x1 - tx0)
        tile = img01[ty0:ty1, tx0:tx1]
        eval_box_full = cfg.roi
    else:
        tile_box = (0, 0, H, W)
        roi_in_tile = (0, 0, H, W)
        tile = img01
        y0, x0, y1, x1 = 0, 0, H, W
        eval_box_full = (0, 0, H, W)

    ty0, tx0, ty1, tx1 = tile_box

    ry0, rx0, ry1, rx1 = roi_in_tile
    roi_mask = np.zeros(tile.shape, dtype=bool)
    roi_mask[ry0:ry1, rx0:rx1] = True

    regions = build_boundary_regions(cfg, (H, W), tile_box, roi_in_tile, psf_diag)
    sheets.boundary_map(img01, regions, os.path.join(out, "boundary_map.png"),
                        display_range=cfg.display_range or (0.0, 1.0))

    # ---------- 5. 多档复原 ----------
    results = deconvolve_multi(
        tile, psf, cfg.origin, cfg.strengths, cfg.labels,
        boundary=cfg.boundary, pad=cfg.pad,
    )

    dr = cfg.display_range or (0.0, 1.0)

    # 误差图/放大图的统一色标(所有档位共用, 保证可比)
    if cfg.residual_scale is not None:
        r_scale = float(cfg.residual_scale)
    else:
        qs = [float(np.percentile(np.abs(r.resid[roi_mask]), 99.0)) for r in results]
        r_scale = max(max(qs), 1e-4)
        r_scale = float(np.ceil(r_scale * 200) / 200)  # 取整到 0.005
    amp_maps = [high_frequency_energy_map(r.x) for r in results]
    if cfg.amplification_scale is not None:
        a_scale = float(cfg.amplification_scale)
    else:
        a_scale = max(float(np.percentile(a, 99.0)) for a in amp_maps)
        a_scale = max(a_scale, 1e-6)

    # ---------- 6. 逐档产物与统计 ----------
    strength_records = []
    comparison_panels = [
        {"rgb": sheets.gray_to_rgb(img01, *dr), "title": "观测(原始)",
         "subtitle": f"{W}×{H} {bit}bit"},
    ]
    if truth01 is not None:
        comparison_panels.append(
            {"rgb": sheets.gray_to_rgb(truth01, *dr), "title": "真值(合成样例)", "subtitle": "同亮度窗口"})

    diag_panels: list[dict] = []
    full_outputs: list[np.ndarray] = []

    for si, (r, amp) in enumerate(zip(results, amp_maps), start=1):
        tag = f"level{si}"
        x_roi = r.x[ry0:ry1, rx0:rx1]

        # 超范围裁剪统计(统计真正写回的区域)
        clip = clip_stats(x_roi, bit)

        # 全尺寸合成输出: ROI 模式下框外保留原始观测
        full_x = img01.copy()
        full_x[y0:y1, x0:x1] = x_roi
        full_outputs.append(full_x)

        write_gray_png(os.path.join(out, f"restored_{tag}_{bit}bit.png"), full_x, bit)
        write_npy(os.path.join(out, f"restored_{tag}.npy"), full_x)

        # 全尺寸残差图(瓦片外填 0 → 色标中点白)
        r_full = np.zeros((H, W), dtype=np.float64)
        r_full[ty0:ty1, tx0:tx1] = r.resid
        err_rgb = sheets.diverging_map(r_full, r_scale)
        write_rgb = sheets.write_rgb_png(
            os.path.join(out, f"error_{tag}.png"), err_rgb)

        # 统计: 残差(评估区域)
        st = residual_stats(tile, r.yhat, mask=roi_mask, bitdepth=bit)

        rec = {
            "label": r.label,
            "lambda": r.lam,
            "tag": tag,
            "clip": clip,
            "residual": st,
            "files": {
                "restored_png": f"restored_{tag}_{bit}bit.png",
                "restored_npy": f"restored_{tag}.npy",
                "error_map": f"error_{tag}.png",
            },
        }

        if truth01 is not None:
            truth_roi = truth01[y0:y1, x0:x1]
            rec["truth_vs_restored"] = comparison_stats(truth_roi, x_roi, bitdepth=bit)

        # 噪声区域(全图坐标; 仅统计完全落在评估/处理范围内的框)
        noise_recs = []
        for nr in cfg.noise_regions:
            box = nr.get("box") or nr.get("box_yx")
            if not box or len(box) != 4:
                continue
            ny0, nx0, ny1, nx1 = box
            inside = (ny0 >= y0 and nx0 >= x0 and ny1 <= y1 and nx1 <= x1) if cfg.roi else True
            if not inside:
                noise_recs.append({"name": nr.get("name", "region"), "box": box,
                                   "skipped": "噪声区不在 ROI 写回范围内"})
                continue
            s_obs = region_std(img01, box)
            s_x = region_std(full_x, box)
            noise_recs.append({
                "name": nr.get("name", "region"), "box": box,
                "observed_std_norm": s_obs["std_norm"],
                "restored_std_norm": s_x["std_norm"],
                "noise_amplification_ratio": (s_x["std_norm"] / s_obs["std_norm"])
                if s_obs["std_norm"] > 1e-12 else None,
            })
        rec["noise_regions"] = noise_recs

        # 刻线位置检查
        pos_recs = []
        for pc in cfg.position_checks:
            axis = pc["axis"]
            band = tuple(pc["band"])
            search = tuple(pc["search"])
            polarity = pc.get("polarity", "bright")
            hw = pc.get("centroid_halfwidth", 8)
            p_obs = line_position(img01, axis, band, search, polarity, centroid_halfwidth=hw)
            p_x = line_position(full_x, axis, band, search, polarity, centroid_halfwidth=hw)
            item = {
                "name": pc.get("name", "line"), "axis": axis,
                "observed": p_obs, "restored": p_x,
            }
            if "expected" in pc:
                exp = float(pc["expected"])
                item["expected"] = exp
                item["restored_position_error_px"] = abs(p_x["center"] - exp)
                item["observed_position_error_px"] = abs(p_obs["center"] - exp)
            if truth01 is not None:
                p_tr = line_position(truth01, axis, band, search, polarity)
                item["truth"] = p_tr
            pos_recs.append(item)
        rec["position_checks"] = pos_recs

        strength_records.append(rec)

        # 对照面板(同一亮度窗口)
        comparison_panels.append({
            "rgb": sheets.gray_to_rgb(full_x, *dr),
            "title": f"复原 · {r.label}",
            "subtitle": f"λ={r.lam:g}",
        })
        # 诊断面板: 复原 / 重模糊 / 误差 / 高频放大
        diag_panels.extend([
            {"rgb": sheets.gray_to_rgb(r.x, *dr), "title": f"[{r.label}] 复原", "subtitle": f"λ={r.lam:g}"},
            {"rgb": sheets.gray_to_rgb(r.yhat, *dr), "title": f"[{r.label}] 同核重模糊", "subtitle": "观测可解释结构"},
            {"rgb": sheets.diverging_map(r.resid, r_scale), "title": f"[{r.label}] 残差误差图", "subtitle": f"±{r_scale:g} 归一"},
            {"rgb": sheets.heat_map(amp, 0.0, a_scale), "title": f"[{r.label}] 高频/噪声放大", "subtitle": f"满幅 {a_scale:g}"},
        ])

    # ---------- 7. 拼图 ----------
    sheets.contact_sheet(
        comparison_panels, os.path.join(out, "comparison.png"),
        cols=min(3, len(comparison_panels)), cell_width=620,
    )
    sheets.contact_sheet(
        diag_panels, os.path.join(out, "diagnostics.png"),
        cols=4, cell_width=430,
    )

    # ---------- 7b. 局部裁剪放大对比(细节/噪声) ----------
    crop_files = []
    for cr in cfg.crops:
        cy0, cx0, cy1, cx1 = cr["box"]
        if not (0 <= cy0 < cy1 <= H and 0 <= cx0 < cx1 <= W):
            raise ConfigError(f"裁剪窗 {cr['name']} box={cr['box']} 超出图像 {H}×{W}")
        cpanels = [{
            "rgb": sheets.gray_to_rgb(img01[cy0:cy1, cx0:cx1], *dr),
            "title": f"{cr['name']} · 观测", "subtitle": f"{cx1-cx0}×{cy1-cy0}px",
        }]
        if truth01 is not None:
            cpanels.append({
                "rgb": sheets.gray_to_rgb(truth01[cy0:cy1, cx0:cx1], *dr),
                "title": f"{cr['name']} · 真值", "subtitle": "同亮度窗口",
            })
        for si_c, (r, fx) in enumerate(zip(results, full_outputs), start=1):
            cpanels.append({
                "rgb": sheets.gray_to_rgb(fx[cy0:cy1, cx0:cx1], *dr),
                "title": f"{cr['name']} · 档{si_c} λ={r.lam:g}",
                "subtitle": None,
            })
        cpath = os.path.join(out, f"crop_{_sanitize(cr['name'])}.png")
        sheets.crop_compare_sheet(cpanels, cpath, zoom=cr["zoom"],
                                  cols=cr.get("cols") or min(len(cpanels), 4))
        crop_files.append({"name": cr["name"], "box": cr["box"], "zoom": cr["zoom"],
                          "cols": cr.get("cols"),
                          "file": os.path.basename(cpath)})

    # ---------- 8. 汇总 JSON ----------
    summary = {
        "name": cfg.name,
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "config_path": config_path,
        "config": {
            "image": cfg.image_path, "psf": cfg.psf_path, "origin": list(cfg.origin),
            "boundary": cfg.boundary, "pad": cfg.pad,
            "psf_normalization": cfg.psf_normalization,
            "strengths": cfg.strengths, "labels": cfg.labels,
            "display_range": list(dr), "residual_scale": r_scale,
            "amplification_scale": a_scale,
            "roi": list(cfg.roi) if cfg.roi else None,
            "roi_halo": cfg.roi_halo,
            "output_dir": out,
        },
        "image": {"path": cfg.image_path, "shape_hw": [H, W], "bitdepth": bit,
                  "mode": img_meta.get("mode"), "converted": img_meta.get("converted")},
        "psf": psf_diag,
        "tile": {"box_yx": list(tile_box), "roi_in_tile": list(roi_in_tile),
                 "evaluation_region_full_yx": list(eval_box_full)},
        "boundary_regions": regions,
        "crop_sheets": crop_files,
        "strengths": strength_records,
        "artifacts": {
            "comparison": "comparison.png",
            "diagnostics": "diagnostics.png",
            "boundary_map": "boundary_map.png",
            "psf_preview": "psf_preview.png",
            "stats": "stats.json",
            "report": "report.md",
            **{f"crop_{c['name']}": c["file"] for c in crop_files},
        },
        "elapsed_seconds": (datetime.now() - t0).total_seconds(),
    }
    with open(os.path.join(out, "stats.json"), "w", encoding="utf-8") as f:
        json.dump(_jsonable(summary), f, ensure_ascii=False, indent=2)

    # ---------- 9. 报告 ----------
    report_md = render_report(summary)
    with open(os.path.join(out, "report.md"), "w", encoding="utf-8") as f:
        f.write(report_md)

    return summary


def _fmt(v, nd=4):
    if v is None:
        return "—"
    if isinstance(v, float) and (np.isinf(v) or np.isnan(v)):
        return str(v)
    return f"{v:.{nd}g}"


def render_report(s: dict) -> str:
    c = s["config"]
    img = s["image"]
    psf = s["psf"]
    lines: list[str] = []
    A = lines.append
    A(f"# 复原报告 — {s['name']}")
    A("")
    A(f"生成时间: {s['generated_at']}  |  耗时 {s['elapsed_seconds']:.1f}s")
    A("")
    A("## 1. 输入与配置")
    A("")
    A("| 项目 | 内容 |")
    A("|---|---|")
    A(f"| 观测图像 | `{c['image']}` |")
    A(f"| 尺寸 / 位深 | {img['shape_hw'][1]}×{img['shape_hw'][0]} px / {img['bitdepth']} bit"
      f"（PIL 模式 {img['mode']}" + (f"，已由 {img['converted']} 转灰度" if img.get('converted') else "") + "） |")
    A(f"| 核文件 | `{c['psf']}` |")
    A(f"| 核形状 | {psf['shape'][0]}×{psf['shape'][1]} |")
    A(f"| 核原点 origin=[oy, ox] | [{c['origin'][0]}, {c['origin'][1]}]（配置给定，"
      f"{'非中心' if c['origin'] != [psf['shape'][0] // 2, psf['shape'][1] // 2] else '中心'}） |")
    A(f"| 归一方式 | {psf['normalization']}；归一后 Σp={psf['norm_sum']:.6f}，‖p‖₂={psf['norm_l2']:.6f} |")
    A(f"| 边界模式 | `{c['boundary']}`" + (f"，显式 pad={c['pad']}" if c['pad'] is not None else "，pad 自动取核长边"))
    A(f"| 显示亮度窗口(归一) | [{c['display_range'][0]:g}, {c['display_range'][1]:g}]，所有对照面板共用 |")
    A(f"| 残差色标 | ±{c['residual_scale']:g}（所有档位共用）；高频放大色标满幅 {c['amplification_scale']:g} |")
    if c["roi"]:
        A(f"| 局部处理框 ROI | y∈[{c['roi'][0]},{c['roi'][2]})，x∈[{c['roi'][1]},{c['roi'][3]})；"
          f"保留邻域 halo={c['roi_halo']}px；处理瓦片 {s['tile']['box_yx']}（y0,x0,y1,x1） |")
    else:
        A("| 处理范围 | 整图 |")
    A("")
    A("### 核校验")
    A("")
    A(f"- 原始核: min={psf['raw_min']:.6g}, max={psf['raw_max']:.6g}, "
      f"Σp={psf['raw_sum']:.6g}, ‖p‖₂={psf['raw_l2']:.6g}；负值像素 0（读取后检查）。")
    A(f"- 各方向支撑半径(相对锚点): 上/顶带 {psf['reach']['top']} px、下 {psf['reach']['bottom']} px、"
      f"左 {psf['reach']['left']} px、右 {psf['reach']['right']} px。")
    A("- 空核、负核、零能量核、原点越界等问题会在启动时以 `ConfigError/PSFError` 明确报错并列出。")
    A("")

    A("## 2. 方法")
    A("")
    A("采用频域 **Tikhonov 正则化最小二乘**（基本带正则约束复原）：")
    A("")
    A("```")
    A("Y = H·X + N ;  X_λ = conj(H) / (|H|² + λ) · Y")
    A("```")
    A("")
    A("其中 H 由带非中心原点的 PSF 在与边界延拓一致的 FFT 网格上放置得到；"
      "λ 即配置中的 `strengths`，共 "
      + f"{len(s['strengths'])} 档（"
      + ", ".join(r["label"] for r in s["strengths"])
      + "）。"
      "每档都用**同一个核、同一条正向算子**把复原结果重新模糊得到 ŷ，残差 r=观测−ŷ 即误差图；"
      "`diagnostics.png` 中红/蓝发散图为残差，热力图为复原的高频局部能量（噪声放大指示）。")
    A("")

    A("## 3. 每档误差与裁剪统计")
    A("")
    A("### 3.1 重模糊残差（观测中能被核解释的部分之外）")
    A("")
    A("| 档位 | λ | 残差 RMS(归一) | RMS(原始灰度) | MAE(原始) | 最大绝对残差(原始) | 拟合 PSNR(dB) |")
    A("|---|---|---|---|---|---|---|")
    for r in s["strengths"]:
        st = r["residual"]
        A(f"| {r['label']} | {r['lambda']:g} | {st['rmse_norm']:.5f} | {st['rms_raw']:.2f} "
          f"| {st['mae_raw']:.2f} | {st['max_abs_raw']:.1f} | {st['psnr_db']:.2f} |")
    A("")
    A("> 残差主要应表现为噪声纹理；若出现沿拖影方向的结构化条纹，说明核形状/原点或边界假设不匹配。")
    A("")

    A("### 3.2 超范围亮度裁剪记录（输出位深 "
      f"{img['bitdepth']} bit，合法范围 0..{255 if img['bitdepth']==8 else 65535}）")
    A("")
    A("复原在浮点域完成、不做提前裁剪；写 PNG 前按位深量化裁剪。各档实际写回区域的超界情况：")
    A("")
    A("| 档位 | 浮点最小值(原始单位) | 浮点最大值(原始单位) | 低于 0 像素数 | 高于上限像素数 | 裁剪总数/占比 |")
    A("|---|---|---|---|---|---|")
    for r in s["strengths"]:
        cl = r["clip"]
        A(f"| {r['label']} | {cl['range_raw_min']:.2f} | {cl['range_raw_max']:.2f} "
          f"| {cl['clipped_below_zero_pixels']} | {cl['clipped_above_max_pixels']} "
          f"| {cl['clipped_total_pixels']}（{cl['clipped_fraction']*100:.4f}%） |")
    A("")
    A("被裁掉的超出幅度合计（原始灰度单位）："
      + "；".join(
          f"{r['label']}: 下限 {r['clip']['overflow_below_max_magnitude_raw']:.1f}、"
          f"上限 {r['clip']['overflow_above_max_magnitude_raw']:.1f}"
          for r in s["strengths"]) + "。")
    A("")

    has_truth = any("truth_vs_restored" in r for r in s["strengths"])
    if has_truth:
        A("### 3.3 对真值的复原精度（合成样例）")
        A("")
        A("| 档位 | 与真值 RMSE(归一) | MAE(原始) | PSNR(dB) |")
        A("|---|---|---|---|")
        for r in s["strengths"]:
            t = r.get("truth_vs_restored")
            if t:
                A(f"| {r['label']} | {t['rmse_norm']:.5f} | {t['mae_raw']:.2f} | {t['psnr_db']:.2f} |")
        A("")

    noise_any = [nr for r in s["strengths"] for nr in r.get("noise_regions", [])
                 if "restored_std_norm" in nr]
    if noise_any:
        A("### 3.4 平坦噪声区的噪声放大（高噪底 vs 低噪长条环境）")
        A("")
        names = sorted({nr["name"] for nr in noise_any})
        A("| 噪声区 | 观测 std(归一) | " + " | ".join(f"{r['label']} std / 放大比" for r in s["strengths"]) + " |")
        A("|---|---|" + "---|" * len(s["strengths"]))
        for name in names:
            row = [nr for r in s["strengths"] for nr in r["noise_regions"] if nr.get("name") == name]
            obs_std = row[0]["observed_std_norm"]
            cells = []
            for r in s["strengths"]:
                nr = next((x for x in r["noise_regions"] if x.get("name") == name), None)
                if nr and "restored_std_norm" in nr:
                    cells.append(f"{nr['restored_std_norm']:.4f} / ×{nr['noise_amplification_ratio']:.2f}")
                else:
                    cells.append("—")
            A(f"| {name} | {obs_std:.4f} | " + " | ".join(cells) + " |")
        A("")

    pos_any = [pc for r in s["strengths"] for pc in r.get("position_checks", [])]
    if pos_any:
        A("### 3.5 刻线位置测量（核原点/位置恢复）")
        A("")
        check_names = []
        for r in s["strengths"]:
            for pc in r.get("position_checks", []):
                if pc["name"] not in check_names:
                    check_names.append(pc["name"])
        for name in check_names:
            A(f"**{name}**")
            A("")
            A("| 数据 | 质心坐标(px) | FWHM(px) | 与期望值偏差(px) |")
            A("|---|---|---|---|")
            # 观测/真值行(取第一档里的参考)
            first = next(r for r in s["strengths"] if any(p["name"] == name for p in r.get("position_checks", [])))
            pc0 = next(p for p in first["position_checks"] if p["name"] == name)
            ob = pc0["observed"]
            ob_err = pc0.get("observed_position_error_px")
            ob_err_cell = f"{ob_err:.2f}" if isinstance(ob_err, (int, float)) else "—"
            A(f"| 观测(模糊) | {ob['center']:.2f} | {ob['fwhm_px']:.1f} | {ob_err_cell} |")
            if "truth" in pc0:
                tr = pc0["truth"]
                A(f"| 真值 | {tr['center']:.2f} | {tr['fwhm_px']:.1f} | 0 |")
            for r in s["strengths"]:
                pc = next((p for p in r["position_checks"] if p["name"] == name), None)
                if not pc:
                    continue
                rr = pc["restored"]
                err = pc.get("restored_position_error_px")
                err_cell = f"{err:.2f}" if err is not None else "—"
                A(f"| 复原·{r['label']} | {rr['center']:.2f} | {rr['fwhm_px']:.1f} | {err_cell} |")
            A("")

    A("## 4. 边界与局部处理影响说明")
    A("")
    b = c["boundary"]
    mode_desc = {
        "mirror": "镜像反射延拓（reflect 语义，边缘像素不重复）：把边界外按镜像补出核支撑所需邻域，"
                  "左边界亮物只在左侧参与卷积，不会卷绕到右缘。",
        "edge": "边缘像素延拓（clamp）：边界外一律取最边缘像素值，适合边缘附近亮度平缓的图。",
        "zero": "零填充延拓：边界外按黑场处理；若样件亮边贴边，边缘可能略偏暗。",
        "wrap": "循环边界（无延拓）：FFT 把图像当作周期重复，左缘亮物的负偏移能量会卷绕到右缘，"
                "仅作为对照/反例，不建议用于正式复原。",
    }
    A(f"- 当前模式 `{b}`：{mode_desc[b]}")
    A(f"- 每次 FFT 前在四周延拓 `p` 像素（当前 p 由核长边决定，见 stats.json 的 tile/grid 信息），"
      "复原后裁回原尺寸；输出尺寸与位深不变。")
    if c["roi"]:
        A(f"- 局部框 ROI={c['roi']}：实际从原图裁出扩大 halo={c['roi_halo']}px 的瓦片处理，"
          "halo 邻域参与复原计算但**不写回**；只有 ROI 内的复原结果拼回原图，框外保留原始观测，"
          "拼接位置即 ROI 边界。`boundary_map.png` 中绿色=写回框、青色=保留邻域、红色=图像边界影响带、蓝色=处理瓦片。")
    else:
        A("- 整图处理；`boundary_map.png` 红色带为各边核支撑半径内的边界敏感区域，"
          "其复原受所选延拓模式影响最大，读图时请结合残差图检查这些条带。")
    A("- 即便使用延拓，频域正则解在全局网格上耦合，边界条带的误差通常大于画面中心；"
      "若某条刻线正好贴边，建议改用 `roi` 把该边纳入并配合 mirror/edge，或在拍摄时保留更多边距。")
    A("")

    A("## 5. 产物清单")
    A("")
    for k, v in s["artifacts"].items():
        if str(k).startswith("crop_"):
            continue  # 裁剪图在下方单独列出说明
        A(f"- `{v}` — {k}")
    for r in s["strengths"]:
        A(f"- `{r['files']['restored_png']}` — {r['label']} 复原图（{img['bitdepth']}bit，原尺寸）")
        A(f"- `{r['files']['error_map']}` — {r['label']} 残差误差图")
    for c in s.get("crop_sheets", []):
        A(f"- `{c['file']}` — 局部放大对照「{c['name']}」（box={c['box']}，{c['zoom']}× 最近邻放大；"
          "含观测/真值/各档复原，共用亮度窗口）")
    A("")
    A("## 6. 读数建议（怎么比较三档以上强度）")
    A("")
    A("- 看 `comparison.png`：所有复原与观测/真值共用同一亮度窗口，直接比较刻线边缘是否收拢、拖尾是否消失。")
    A("- 看 `diagnostics.png` 第 3 列残差：好的档位残差应接近噪声、无方向性结构；"
      "残差里仍有刻线形状说明 λ 过大（欠复原）或核不准。")
    A("- 看第 4 列高频放大与 3.4 节放大比：λ 小（弱正则）刻线最锐，但高噪平坦底的 std 会被放大数倍并出现颗粒；"
      "λ 大（强正则）背景干净但刻线 FWHM 变宽、细节被抹平。")
    A("- 对本次样例，建议在「靠边刻线 FWHM/位置偏差」与「高噪底放大比」之间取折中档；"
      "核原点是否正确可用 `python -m psf_deblur.position_check` 量化检查。")
    A("")
    return "\n".join(lines) + "\n"


def run_config_path(config_path: str) -> dict:
    cfg = load_config_file(config_path)
    return run_pipeline(cfg, config_path=os.path.abspath(config_path))
