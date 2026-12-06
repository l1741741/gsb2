"""测量结果输出: 逐区 CSV、汇总 CSV/JSON、选框叠加图。

编号策略: 所有文件名与汇总行都以标注里的 ROI id 为准,
更换选框排列顺序后同一 id 的结果仍可直接比对;
原始选框 (x,y,width,height) 与 ESF 有效采样范围在每份输出中都保留。
"""

from __future__ import annotations

import csv
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

from .analyze import RegionResult
from .config import MeasurementConfig
from .io import GrayImage, to_display_uint8

# 汇总 CSV 的固定列顺序 (不可测区域对应列留空)。
SUMMARY_COLUMNS = [
    "id", "note", "x", "y", "width", "height",
    "measurable", "reasons", "warnings",
    "orientation", "angle_deg", "fit_slope", "fit_intercept", "fit_r2",
    "edge_length_px", "line_used_fraction",
    "polarity", "contrast",
    "dark_n", "dark_median", "dark_mean", "dark_std", "dark_saturated_fraction",
    "light_n", "light_median", "light_mean", "light_std", "light_saturated_fraction",
    "esf_valid_range_px", "esf_valid_bins",
    "usable_frequency_max_cpp", "mtf50_cpp", "mtf50_status",
    "mtf_at_nyquist", "fft_bins",
]


def write_region_csv(directory: Path, result: RegionResult,
                     keep_pixels: bool) -> Path:
    """每块选区一个 CSV: 逐点 ESF + 同表附 SFR 段 + 原始选框/有效范围抬头。"""
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / f"region_{result.roi.id}.csv"
    roi = result.roi
    with path.open("w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["# 斜边 SFR 逐点数据, 区域编号即标注 id"])
        w.writerow(["# roi", roi.id, "x", roi.x, "y", roi.y,
                    "width", roi.width, "height", roi.height, "note", roi.note])
        if result.esf is not None:
            w.writerow(["# esf_valid_range_px",
                        f"{result.esf.valid_range_px[0]:.6f}",
                        f"{result.esf.valid_range_px[1]:.6f}"])
        w.writerow(["# measurable", result.measurable,
                    "reasons", "; ".join(result.reasons)])
        w.writerow([])

        w.writerow(["section", "index", "distance_from_edge_px",
                    "intensity_norm", "bin_std", "bin_count"])
        if result.esf is not None:
            for i, (c, m, s, n) in enumerate(zip(
                    result.esf.bin_centers, result.esf.mean,
                    result.esf.std, result.esf.count)):
                w.writerow(["esf", i, f"{c:.6f}", f"{m:.8f}",
                            f"{s:.8f}", int(n)])

        if result.mtf is not None:
            w.writerow([])
            w.writerow(["section", "index", "frequency_cycles_per_pixel",
                        "mtf_corrected", "mtf_raw_fft", "usable"])
            m = result.mtf
            for i, (fq, mv, raw) in enumerate(zip(
                    m.frequency_cpp, m.mtf, m.mtf_raw)):
                w.writerow(["sfr", i, f"{fq:.8f}", f"{mv:.8f}",
                            f"{raw:.8f}",
                            int(fq <= m.usable_frequency_cpp + 1e-12)])

        if keep_pixels and result.pixel_distances is not None:
            w.writerow([])
            w.writerow(["section", "index", "distance_from_edge_px",
                        "intensity_norm", "bin_std", "bin_count"])
            d = result.pixel_distances.ravel()
            v = result.pixel_values.ravel()
            for i in range(d.size):
                w.writerow(["pixel", i, f"{d[i]:.6f}", f"{v[i]:.8f}", "", ""])
    return path


def write_summary_csv(path: Path, results: list[RegionResult]) -> Path:
    with path.open("w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=SUMMARY_COLUMNS,
                           extrasaction="ignore")
        w.writeheader()
        for r in results:
            row = r.to_summary_dict()
            w.writerow({k: row.get(k, "") for k in SUMMARY_COLUMNS})
    return path


def write_summary_json(path: Path, image: GrayImage,
                       cfg: MeasurementConfig,
                       results: list[RegionResult]) -> Path:
    payload = {
        "image": {
            "path": str(image.path),
            "bit_depth": image.bit_depth,
            "max_value": image.max_value,
            "width": image.shape[1],
            "height": image.shape[0],
        },
        "config": cfg.__dict__,
        "frequency_unit": "cycles_per_pixel",
        "reportable_frequency_range_cpp": [0.0, cfg.max_frequency_cpp],
        "regions": [r.to_summary_dict() for r in results],
    }
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2),
                    encoding="utf-8")
    return path


def write_overlay(path: Path, image: GrayImage,
                  results: list[RegionResult]) -> Path:
    """选框叠加图: 绿色=可测, 红色=不可测; 另画拟合边与区域编号。"""
    base = to_display_uint8(image.norm)
    rgb = np.repeat(base[:, :, None], 3, axis=2)
    img = Image.fromarray(rgb, mode="RGB")
    draw = ImageDraw.Draw(img)
    for r in results:
        roi = r.roi
        color = (0, 220, 0) if r.measurable else (230, 40, 40)
        draw.rectangle([roi.x, roi.y,
                        roi.x + roi.width - 1, roi.y + roi.height - 1],
                       outline=color, width=1)
        if r.fit is not None:
            _draw_fit_edge(draw, r, color)
        label = f"{roi.id}{'+' if r.measurable else 'x'}"
        draw.rectangle([roi.x, max(0, roi.y - 11),
                        roi.x + 7 * len(label), roi.y],
                       fill=(0, 0, 0))
        draw.text((roi.x + 1, max(0, roi.y - 11)), label, fill=color)
    img.save(path, format="PNG")
    return path


def _draw_fit_edge(draw: ImageDraw.ImageDraw, result: RegionResult,
                   color: tuple[int, int, int]) -> None:
    roi = result.roi
    fit = result.fit
    if fit.orientation == "vertical":
        y0, y1 = roi.y, roi.y + roi.height - 1
        x0 = roi.x + fit.intercept + fit.slope * 0
        x1 = roi.x + fit.intercept + fit.slope * (roi.height - 1)
    else:
        x0, x1 = roi.x, roi.x + roi.width - 1
        y0 = roi.y + fit.intercept + fit.slope * 0
        y1 = roi.y + fit.intercept + fit.slope * (roi.width - 1)
    draw.line([x0, y0, x1, y1], fill=(255, 235, 60), width=1)

def write_report_md(path: Path, image: GrayImage,
                    cfg: MeasurementConfig,
                    results: list[RegionResult]) -> Path:
    """一份可直接阅读的文本报告, 写明口径与每块选区结论。"""
    lines = [
        f"# 斜边清晰度报告 — {image.path.name}",
        "",
        f"- 输入: {image.path} ({image.bit_depth} 位线性灰度, "
        f"{image.shape[1]}x{image.shape[0]})",
        f"- 频率单位: 每像素周期数 (cycles/pixel), 奈奎斯特 0.5",
        f"- 报告频率范围: 0 ~ {cfg.max_frequency_cpp} cpp; "
        f"各区另给噪声门限 {cfg.mtf_noise_floor} 内的实际可用上限",
        f"- ESF 采样: {cfg.bins_per_pixel} 箱/像素, "
        f"单箱最少 {cfg.min_bin_count} 点; "
        f"对比门限 {cfg.min_contrast}, 饱和门限 {cfg.max_saturation_fraction}",
        "",
        "| 区域 | 可测 | 方向 | 夹角(°) | 有效边长(px) | 对比度 | "
        "可用频率上限(cpp) | MTF50(cpp) | 说明 |",
        "|---|---|---|---|---|---|---|---|---|",
    ]
    for r in results:
        d = r.to_summary_dict()
        mtf50 = d.get("mtf50_cpp", "") or ("未达到" if r.measurable else "")
        lines.append(
            f"| {r.roi.id} | {'是' if r.measurable else '否'} | "
            f"{d.get('orientation', '')} | {d.get('angle_deg', '')} | "
            f"{d.get('edge_length_px', '')} | {d.get('contrast', '')} | "
            f"{d.get('usable_frequency_max_cpp', '')} | {mtf50} | "
            f"{d.get('reasons', '') or d.get('warnings', '')} |")
    lines.append("")
    path.write_text("\n".join(lines), encoding="utf-8")
    return path
