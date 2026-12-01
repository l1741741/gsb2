"""高层流程：calibrate（参考照拟合）与 apply（参数复用批次校正）。"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

import numpy as np

from . import CONVENTIONS, __version__
from .chart import Chart, load_chart
from .colorspace import color_differences
from .imaging import LoadedImage, load_png, save_gray_png, save_png
from .model import (CorrectionModel, InsufficientSamplesError,
                    estimate_exposure_scale, fit_correction, neutral_patch_ids)
from .quality import QualityThresholds, QualityVerdict, evaluate_chart
from .report import write_json, write_patch_csv, write_summary_csv
from .sample import PatchSample, sample_chart
from . import visualize as viz


@dataclass
class Analysis:
    image: LoadedImage
    chart: Chart
    samples: list[PatchSample]
    verdicts: dict[str, QualityVerdict]
    thresholds: QualityThresholds
    inset_frac: float


def analyze_image(image_path: str | Path, chart: Chart,
                  thresholds: QualityThresholds | None = None,
                  inset_frac: float = 0.18) -> Analysis:
    image = load_png(image_path)
    th = thresholds or QualityThresholds()
    samples = sample_chart(chart, image.rgb, inset_frac=inset_frac)
    verdicts = evaluate_chart(samples, th)
    return Analysis(image=image, chart=chart, samples=samples,
                    verdicts=verdicts, thresholds=th, inset_frac=inset_frac)


def _patch_results(analysis: Analysis, model: CorrectionModel | None,
                   scale: float = 1.0) -> dict[str, dict[str, Any]]:
    """对每块计算（校正后）颜色与残差。model=None 时只算原始残差。"""
    results: dict[str, dict[str, Any]] = {}
    for s in analysis.samples:
        p = s.patch
        v = analysis.verdicts[p.id]
        ref = np.asarray(p.reference, dtype=np.float64)
        if s.stats is not None:
            obs = np.asarray(s.stats.median, dtype=np.float64)
        else:
            obs = np.zeros(3, dtype=np.float64)
        if model is not None and s.stats is not None:
            corr = model.apply_patch_color(s.stats.median, scale=scale)
        else:
            corr = obs.copy()
        diff = color_differences(corr[None, :], ref[None, :])
        results[p.id] = {
            "patch": p,
            "sample": s,
            "verdict": v,
            "obs": obs,
            "corr": np.asarray(corr, dtype=np.float64),
            "ref": ref,
            "err": np.asarray(diff["err_rgb"][0], dtype=np.float64),
            "de76": float(diff["de76"][0]),
            "de2000": float(diff["de2000"][0]),
        }
    return results


def _aggregate(results: dict[str, dict[str, Any]], ids: list[str]) -> dict[str, Any]:
    ids = [i for i in ids if i in results]
    if not ids:
        return {"n": 0, "rgb_rmse": None, "mae": None,
                "de76_mean": None, "de2000_mean": None, "de2000_max": None}
    errs = np.stack([results[i]["err"] for i in ids])
    de76 = np.asarray([results[i]["de76"] for i in ids])
    de00 = np.asarray([results[i]["de2000"] for i in ids])
    return {
        "n": len(ids),
        "rgb_rmse": round(float(np.sqrt(np.mean(errs ** 2))), 4),
        "mae": round(float(np.mean(np.abs(errs))), 4),
        "de76_mean": round(float(de76.mean()), 4),
        "de2000_mean": round(float(de00.mean()), 4),
        "de2000_max": round(float(de00.max()), 4),
    }


def _gamut_stats(corrected_float: np.ndarray,
                 alpha: np.ndarray | None = None) -> tuple[np.ndarray, np.ndarray, dict]:
    """返回 (截断到 0-255 的 uint8 图, 超范围掩码, 统计)。"""
    oor = (corrected_float < 0.0) | (corrected_float > 255.0)
    mask_any = np.any(oor, axis=2)
    clipped = np.clip(corrected_float, 0.0, 255.0).astype(np.uint8)
    h, w = mask_any.shape
    total = int(mask_any.sum())
    per_channel = {}
    for c, name in enumerate(("R", "G", "B")):
        under = int(np.sum(corrected_float[:, :, c] < 0.0))
        over = int(np.sum(corrected_float[:, :, c] > 255.0))
        per_channel[name] = {"underflow": under, "overflow": over}
    stats = {
        "image_width": w, "image_height": h,
        "out_of_range_pixels": total,
        "out_of_range_fraction": round(total / float(h * w), 6),
        "per_channel": per_channel,
        "rule": "校正后任一通道 <0 或 >255 即视为超出 8-bit sRGB 可表示范围；"
                "保存的校正图按 [0,255] 截断，掩码/叠加图标出这些像素",
    }
    if alpha is not None:
        visible = alpha > 0
        vis_total = int(visible.sum())
        stats["visible_pixels_alpha_gt0"] = vis_total
        stats["out_of_range_pixels_alpha_gt0"] = int((mask_any & visible).sum())
        stats["out_of_range_fraction_alpha_gt0"] = round(
            stats["out_of_range_pixels_alpha_gt0"] / float(max(vis_total, 1)), 6)
        stats["note_alpha"] = "RGBA 图中 alpha=0 像素的 RGB 可能是任意存储值，" \
                              "主计数按全图网格给出，alpha_gt0 计数只统计可见像素"
    return clipped, mask_any, stats


def _report_rows(image_name: str, chart_id: str,
                 results: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    rows = []
    for pid, r in results.items():
        p = r["patch"]
        s = r["sample"]
        v = r["verdict"]
        st = s.stats
        row = {
            "image": image_name,
            "chart_id": chart_id,
            "patch_id": p.id,
            "name": p.name,
            "role": p.role,
            "usable": v.usable,
            "reasons": v.reasons,
            "warnings": v.warnings,
            "rect": list(p.rect),
            "used_box": list(st.used_box) if st else None,
            "n_pixels": st.n_pixels if st else 0,
            "obs_rgb": [round(float(x), 3) for x in r["obs"]],
            "mean_rgb": [round(float(x), 3) for x in st.mean] if st else None,
            "corr_rgb": [round(float(x), 3) for x in r["corr"]],
            "ref_rgb": [int(x) for x in r["ref"]],
            "err_rgb": [round(float(x), 3) for x in r["err"]],
            "de76": round(r["de76"], 4),
            "de2000": round(r["de2000"], 4),
            "hard_clip_frac": st.hard_clip_frac if st else None,
            "near_clip_frac": st.near_clip_frac if st else None,
            "bright_neutral_frac": st.bright_neutral_frac if st else None,
            "std_luma": round(st.std_luma, 3) if st else None,
            "median_luma": round(st.median_luma, 3) if st else None,
        }
        rows.append(row)
    return rows


def _json_report(analysis: Analysis, results: dict[str, dict[str, Any]],
                 extra: dict[str, Any] | None = None) -> dict[str, Any]:
    payload = {
        "tool": "colorcal",
        "tool_version": __version__,
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "image": str(analysis.image.path),
        "image_size": [analysis.image.width, analysis.image.height],
        "image_mode": analysis.image.mode,
        "has_alpha": analysis.image.has_alpha,
        "chart_id": analysis.chart.chart_id,
        "conventions": CONVENTIONS,
        "thresholds": analysis.thresholds.__dict__,
        "patches": [
            {**_row_json(r), "quality": r["verdict"].to_dict()}
            for r in results.values()
        ],
    }
    if extra:
        payload.update(extra)
    return payload


def _row_json(r: dict[str, Any]) -> dict[str, Any]:
    p = r["patch"]
    s = r["sample"]
    st = s.stats
    return {
        "patch_id": p.id,
        "name": p.name,
        "role": p.role,
        "reference_rgb": [int(x) for x in p.reference],
        "rect": list(p.rect),
        "measured_median_rgb": [round(float(x), 3) for x in r["obs"]],
        "roi_stats": st.evidence() if st else None,
        "corrected_rgb": [round(float(x), 3) for x in r["corr"]],
        "residual_rgb": [round(float(x), 3) for x in r["err"]],
        "delta_e76": round(r["de76"], 4),
        "delta_e2000": round(r["de2000"], 4),
        "usable": r["verdict"].usable,
        "reasons": r["verdict"].reasons,
        "reason_texts": r["verdict"].reason_texts,
        "warnings": r["verdict"].warnings,
    }


def _write_visuals(outdir: Path, file_prefix: str, analysis: Analysis,
                   corrected_clipped: np.ndarray, oor_mask: np.ndarray,
                   results: dict[str, dict[str, Any]]) -> dict[str, str]:
    """写出对比/叠加/接触表/残差/超范围图，返回路径字典。

    ``file_prefix`` 直接拼在文件名前：校准流程传 ``""``（得到
    ``compare.png`` 等），批量流程传 ``"<stem>."``。
    """
    paths: dict[str, str] = {}
    orig_rgb = analysis.image.rgb

    compare = viz.make_compare_sheet(orig_rgb, corrected_clipped)
    p_compare = outdir / f"{file_prefix}compare.png"
    compare.save(p_compare, format="PNG")
    paths["compare"] = str(p_compare)

    overlay = viz.draw_chart_overlay(
        orig_rgb, analysis.chart, analysis.verdicts,
        title=f"{analysis.image.path.stem} — 色块状态（绿=拟合 蓝=保留 红=不可用）")
    p_overlay = outdir / f"{file_prefix}chart_overlay.png"
    overlay.save(p_overlay, format="PNG")
    paths["chart_overlay"] = str(p_overlay)

    gamut_img = viz.gamut_overlay(corrected_clipped, oor_mask)
    p_gamut = outdir / f"{file_prefix}gamut.png"
    gamut_img.save(p_gamut, format="PNG")
    paths["gamut_map"] = str(p_gamut)

    p_mask = outdir / f"{file_prefix}gamut_mask.png"
    save_gray_png(p_mask, (oor_mask * 255).astype(np.uint8))
    paths["gamut_mask"] = str(p_mask)

    row_data = {
        pid: {"verdict": r["verdict"], "de2000": r["de2000"],
              "de76": r["de76"], "corr_rgb": r["corr"]}
        for pid, r in results.items()
    }
    contact = viz.make_patch_contact_sheet(
        analysis.chart, orig_rgb, corrected_clipped, row_data)
    p_contact = outdir / f"{file_prefix}patch_contact.png"
    contact.save(p_contact, format="PNG")
    paths["patch_contact"] = str(p_contact)

    rows_for_bars = [
        {"patch_id": r["patch"].id, "name": r["patch"].name,
         "role": r["patch"].role, "usable": r["verdict"].usable,
         "de2000": r["de2000"]}
        for r in results.values()
    ]
    p_bars = viz.make_residual_bars(rows_for_bars,
                                    outdir / f"{file_prefix}residual_bars.png")
    paths["residual_bars"] = str(p_bars)
    return paths


def calibrate(chart_path: str | Path, image_path: str | Path,
              outdir: str | Path, min_samples: int = 6,
              inset_frac: float = 0.18) -> dict[str, Any]:
    """从一张参考照拟合可复用校正参数并产出全部交付物。"""
    from colorcal import CONVENTIONS

    chart = load_chart(chart_path)
    out = Path(outdir)
    out.mkdir(parents=True, exist_ok=True)
    analysis = analyze_image(image_path, chart, inset_frac=inset_frac)
    stem = analysis.image.path.stem

    # 分区：自动质量判定 + 角色
    excluded_ids = [pid for pid, v in analysis.verdicts.items() if not v.usable]
    fit_ids = [p.id for p in chart.fit_patches
               if analysis.verdicts[p.id].usable]
    holdout_ids = [p.id for p in chart.holdout_patches
                   if analysis.verdicts[p.id].usable]
    holdout_unusable = [p.id for p in chart.holdout_patches
                       if not analysis.verdicts[p.id].usable]

    # 质量报告与原始残差表先落盘——即使样本不足停止，用户也能看到原因
    raw_results = _patch_results(analysis, model=None)
    quality_payload = {
        "tool": "colorcal",
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "image": str(analysis.image.path),
        "chart": chart.to_dict(),
        "thresholds": analysis.thresholds.__dict__,
        "summary": {
            "total_patches": len(chart.patches),
            "usable": sum(1 for v in analysis.verdicts.values() if v.usable),
            "excluded": len(excluded_ids),
            "fit_candidates": len(fit_ids),
            "holdout_active": len(holdout_ids),
            "holdout_unusable": holdout_unusable,
            "excluded_ids": excluded_ids,
        },
        "patches": [analysis.verdicts[p.id].to_dict() for p in chart.patches],
    }
    write_json(out / "quality_report.json", quality_payload)
    csv_rows = _report_rows(analysis.image.path.name, chart.chart_id, raw_results)
    write_patch_csv(out / "patch_report.csv", csv_rows)
    write_json(out / "patch_report.json",
               _json_report(analysis, raw_results,
                            extra={"stage": "raw-before-fit"}))

    # ---- 拟合（样本/秩不足则停止，不产出 calibration.json）----
    fit_samples = [s for s in analysis.samples if s.patch.id in set(fit_ids)]
    try:
        model = fit_correction(fit_samples, min_samples=min_samples)
    except InsufficientSamplesError as exc:
        failure = {
            "status": "stopped",
            "reason": str(exc),
            "generated_at": datetime.now().isoformat(timespec="seconds"),
            "chart": str(chart_path),
            "image": str(image_path),
            "counts": {"total": len(chart.patches), "excluded": excluded_ids,
                       "fit_candidates": fit_ids, "min_samples": min_samples},
        }
        write_json(out / "calibration_failed.json", failure)
        raise

    results = _patch_results(analysis, model)
    fit_metrics = _aggregate(results, fit_ids)
    holdout_metrics = _aggregate(results, holdout_ids)
    usable_ids = [pid for pid, v in analysis.verdicts.items() if v.usable]
    all_metrics = _aggregate(results, usable_ids)

    # 中性块校准基线（供批次曝光漂移估计）
    neutral_ids = neutral_patch_ids(chart.patches)
    neutral_baseline: dict[str, list[float]] = {}
    for pid in neutral_ids:
        if analysis.verdicts[pid].usable:
            med = _median_of(analysis, pid)
            if med is not None:
                neutral_baseline[pid] = [round(float(v), 3) for v in med]

    payload = model.to_dict()
    payload.update({
        "tool_version": __version__,
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "source_image": str(analysis.image.path),
        "source_image_name": analysis.image.path.name,
        "chart_id": chart.chart_id,
        "chart_source": str(chart.source) if chart.source else None,
        "image_size": [analysis.image.width, analysis.image.height],
        "image_mode": analysis.image.mode,
        "conventions": CONVENTIONS,
        "quality_thresholds": analysis.thresholds.__dict__,
        "partition": {
            "fit_ids": fit_ids,
            "holdout_ids": holdout_ids,
            "excluded_unusable_ids": excluded_ids,
            "holdout_unusable_ids": holdout_unusable,
        },
        "excluded_detail": [
            {"patch_id": pid,
             "reasons": analysis.verdicts[pid].reasons,
             "reason_texts": analysis.verdicts[pid].reason_texts}
            for pid in excluded_ids
        ],
        "baseline_metrics": {
            "fit": fit_metrics,
            "holdout": holdout_metrics,
            "all_usable": all_metrics,
        },
        "neutral_ids": neutral_ids,
        "neutral_baseline_median_rgb": neutral_baseline,
        "acceptance": {
            "holdout_de2000_warn": 3.0,
            "note": "保留块不参与拟合；ΔE2000 均值 <1 通常极好，<3 为目视可接受",
        },
    })
    cal_path = out / "calibration.json"
    write_json(cal_path, payload)

    # ---- 全图校正 + 超范围图 + 可视化 ----
    corrected_float = model.apply(analysis.image.rgb)
    corrected_clipped, oor_mask, gamut_stats = _gamut_stats(
        corrected_float, analysis.image.alpha)
    corrected_path = save_png(out / "corrected.png", corrected_clipped,
                              alpha=analysis.image.alpha,
                              info=analysis.image.info)
    paths = _write_visuals(out, "", analysis, corrected_clipped, oor_mask,
                           results)
    write_json(out / "gamut_report.json", gamut_stats)

    # 用校正后结果覆盖正式残差报告
    csv_rows = _report_rows(analysis.image.path.name, chart.chart_id, results)
    write_patch_csv(out / "patch_report.csv", csv_rows)
    write_json(out / "patch_report.json",
               _json_report(analysis, results, extra={
                   "stage": "calibrated",
                   "calibration": str(cal_path),
                   "metrics": {"fit": fit_metrics, "holdout": holdout_metrics,
                               "all_usable": all_metrics},
                   "gamut": gamut_stats}))

    summary = {
        "status": "calibrated",
        "outdir": str(out),
        "calibration": str(cal_path),
        "corrected_image": str(corrected_path),
        "artifact_paths": paths,
        "gamut": gamut_stats,
        "counts": {"total": len(chart.patches), "fit": len(fit_ids),
                   "holdout": len(holdout_ids), "excluded": len(excluded_ids)},
        "fit_metrics": fit_metrics,
        "holdout_metrics": holdout_metrics,
        "all_usable_metrics": all_metrics,
        "excluded": [
            {"patch_id": pid, "reasons": analysis.verdicts[pid].reasons,
             "reason_texts": analysis.verdicts[pid].reason_texts}
            for pid in excluded_ids],
    }
    write_json(out / "calibrate_summary.json", summary)
    return summary


def _median_of(analysis: Analysis, pid: str) -> np.ndarray | None:
    for s in analysis.samples:
        if s.patch.id == pid and s.stats is not None:
            return np.asarray(s.stats.median, dtype=np.float64)
    return None


def apply_correction(calibration_path: str | Path, chart_path: str | Path,
                     image_path: str | Path, outdir: str | Path,
                     exposure_mode: str = "off",
                     inset_frac: float = 0.18) -> dict[str, Any]:
    """把已保存的校正参数应用到一张新照片，并产出残差/超范围/对比报告。"""
    cal_data = json_load(calibration_path)
    model = CorrectionModel.from_dict(cal_data)
    chart = load_chart(chart_path)
    out = Path(outdir)
    out.mkdir(parents=True, exist_ok=True)
    analysis = analyze_image(image_path, chart, inset_frac=inset_frac)
    stem = analysis.image.path.stem

    # 可选：用中性色块估计批次曝光漂移并预缩放
    scale = 1.0
    exposure_info: dict[str, Any] = {"mode": exposure_mode}
    if exposure_mode == "gray":
        neutral_ids = cal_data.get("neutral_ids") or neutral_patch_ids(chart.patches)
        baseline = cal_data.get("neutral_baseline_median_rgb")
        g, details = estimate_exposure_scale(
            analysis.samples, analysis.verdicts, baseline, neutral_ids)
        scale = 1.0 / g if g else 1.0
        exposure_info.update(details)
        exposure_info["input_scale_applied"] = round(scale, 4)
    elif exposure_mode != "off":
        raise ValueError(f"未知 exposure_mode={exposure_mode!r}（支持 off/gray）")

    results = _patch_results(analysis, model, scale=scale)

    fit_ids = [p.id for p in chart.fit_patches if analysis.verdicts[p.id].usable]
    holdout_ids = [p.id for p in chart.holdout_patches
                   if analysis.verdicts[p.id].usable]
    excluded_ids = [pid for pid, v in analysis.verdicts.items() if not v.usable]
    fit_metrics = _aggregate(results, fit_ids)
    holdout_metrics = _aggregate(results, holdout_ids)
    usable_ids = [pid for pid, v in analysis.verdicts.items() if v.usable]
    all_metrics = _aggregate(results, usable_ids)

    corrected_float = model.apply(analysis.image.rgb, scale=scale)
    corrected_clipped, oor_mask, gamut_stats = _gamut_stats(
        corrected_float, analysis.image.alpha)
    corrected_path = save_png(out / f"{stem}.corrected.png", corrected_clipped,
                              alpha=analysis.image.alpha,
                              info=analysis.image.info)
    paths = _write_visuals(out, f"{stem}.", analysis, corrected_clipped,
                           oor_mask, results)

    write_json(out / f"{stem}.gamut_report.json", gamut_stats)
    csv_rows = _report_rows(analysis.image.path.name, chart.chart_id, results)
    write_patch_csv(out / f"{stem}.patch_report.csv", csv_rows)
    report_payload = _json_report(analysis, results, extra={
        "stage": "applied",
        "calibration": str(calibration_path),
        "exposure": exposure_info,
        "metrics": {"fit": fit_metrics, "holdout": holdout_metrics,
                    "all_usable": all_metrics},
        "gamut": gamut_stats})
    write_json(out / f"{stem}.patch_report.json", report_payload)

    base_holdout_de = (cal_data.get("baseline_metrics", {})
                      .get("holdout", {}).get("de2000_mean"))
    drift = None
    if holdout_metrics["de2000_mean"] is not None and base_holdout_de is not None:
        drift = round(holdout_metrics["de2000_mean"] - float(base_holdout_de), 4)

    if holdout_metrics["de2000_mean"] is None:
        status = "no_holdout"
    elif holdout_metrics["de2000_mean"] > 3.0 or (drift is not None and drift > 1.5):
        status = "drift_or_quality"
    else:
        status = "ok"

    row = {
        "image": analysis.image.path.name,
        "image_path": str(analysis.image.path),
        "width": analysis.image.width,
        "height": analysis.image.height,
        "mode": analysis.image.mode,
        "has_alpha": analysis.image.has_alpha,
        "alpha_preserved": analysis.image.has_alpha,  # 原样透传，见测试与校验
        "chart_id": chart.chart_id,
        "total_patches": len(chart.patches),
        "usable_patches": len(usable_ids),
        "excluded_patches": len(excluded_ids),
        "excluded_ids": ";".join(excluded_ids),
        "fit_de2000_mean": fit_metrics["de2000_mean"],
        "holdout_de2000_mean": holdout_metrics["de2000_mean"],
        "holdout_de2000_max": holdout_metrics["de2000_max"],
        "all_de2000_mean": all_metrics["de2000_mean"],
        "calib_holdout_de2000_baseline": base_holdout_de,
        "holdout_de_drift_vs_calib": drift,
        "exposure_mode": exposure_mode,
        "exposure_drift_gain": exposure_info.get("drift_gain"),
        "input_scale": exposure_info.get("input_scale_applied", 1.0),
        "gamut_pixels": gamut_stats["out_of_range_pixels"],
        "gamut_fraction": gamut_stats["out_of_range_fraction"],
        "gamut_visible_pixels": gamut_stats.get(
            "out_of_range_pixels_alpha_gt0", gamut_stats["out_of_range_pixels"]),
        "status": status,
        "corrected_image": str(corrected_path),
    }
    summary = {"row": row, "metrics": {"fit": fit_metrics,
                                       "holdout": holdout_metrics,
                                       "all_usable": all_metrics},
               "exposure": exposure_info, "gamut": gamut_stats,
               "artifact_paths": paths,
               "excluded_detail": [
                   {"patch_id": pid,
                    "reasons": analysis.verdicts[pid].reasons,
                    "reason_texts": analysis.verdicts[pid].reason_texts}
                   for pid in excluded_ids]}
    write_json(out / f"{stem}.summary.json", summary)
    return summary


def run_batch_pairs(calibration_path: str | Path,
                    pairs: list[tuple[str | Path, str | Path]],
                    outdir: str | Path,
                    exposure_mode: str = "off",
                    inset_frac: float = 0.18) -> dict[str, Any]:
    """批量应用：每张照片可以配自己坐标的色块表 ``(image, chart)``。

    所有结果汇入同一个 ``batch_summary.csv/json``，便于横向比较
    保留块误差随批次的变化。
    """
    out = Path(outdir)
    out.mkdir(parents=True, exist_ok=True)
    rows = []
    details = []
    for image_path, chart_path in pairs:
        summary = apply_correction(calibration_path, chart_path, image_path, out,
                                   exposure_mode=exposure_mode,
                                   inset_frac=inset_frac)
        rows.append(summary["row"])
        details.append(summary)
    columns = list(rows[0].keys()) if rows else []
    write_summary_csv(out / "batch_summary.csv", rows, columns=columns)
    write_json(out / "batch_summary.json", {
        "calibration": str(calibration_path),
        "exposure_mode": exposure_mode,
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "images": rows})
    return {"outdir": str(out), "rows": rows, "summaries": details}


def run_batch(calibration_path: str | Path, chart_path: str | Path,
             image_paths: list[str | Path], outdir: str | Path,
             exposure_mode: str = "off",
             inset_frac: float = 0.18) -> dict[str, Any]:
    """批量应用：所有照片共用同一张色块表（色卡位置固定的拍摄场景）。"""
    pairs = [(img, chart_path) for img in image_paths]
    return run_batch_pairs(calibration_path, pairs, outdir,
                           exposure_mode=exposure_mode, inset_frac=inset_frac)


def json_load(path: str | Path) -> dict[str, Any]:
    import json
    return json.loads(Path(path).read_text(encoding="utf-8"))
