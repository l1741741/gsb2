"""套用校正参数与结果输出。

输出物（均落在输出目录，文件名保留原图 stem）
----------------------------------------------
- <stem>.corrected.png  校正图：原尺寸、原位深、原 RGB/RGBA 模式，
  alpha 通道原样保留；越界像素按 0/1 截断后写回。
- <stem>.gamut.png      越界图：与原图同尺寸，越界像素标红、其余中灰，
  透明区域保持透明；越界指校正结果落在 sRGB 可表示范围 [0,1] 之外。
- <stem>.residuals.json 每块残差（RMSE、最大通道误差、是否参与拟合）。
- <stem>.compare.png    校正前后对比样片（左右拼接，仅当显式要求时生成）。

注意：对比样片会改变尺寸（拼接），它是独立的“样片”文件，
不替代保持原尺寸的 corrected.png。
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .calibrate import CalibrationResult
from .imageio_ex import LoadedImage, load_png, save_png
from .models import CalibrationModel


@dataclass
class GamutStats:
    n_total: int                 # 参与校正的像素数（不含全透明像素的统计口径见下）
    n_out_of_gamut: int
    fraction: float
    n_above: int                 # 任一通道 > 1
    n_below: int                 # 任一通道 < 0
    max_excess: float            # 最大越界幅度


def correct_image(img: LoadedImage, model: CalibrationModel) -> tuple[np.ndarray, np.ndarray]:
    """返回 (校正后的 RGB 0..1 可能越界, 越界布尔掩码 HxW)。"""
    corrected = model.apply(img.rgb)
    out_mask = np.any((corrected < 0.0) | (corrected > 1.0), axis=2)
    return corrected, out_mask


def gamut_statistics(corrected: np.ndarray,
                     alpha: np.ndarray | None) -> GamutStats:
    """统计越界情况。全透明像素不纳入口径（其 RGB 无意义）。"""
    valid = np.ones(corrected.shape[:2], dtype=bool) \
        if alpha is None else alpha > 0.0
    above = np.any(corrected > 1.0, axis=2) & valid
    below = np.any(corrected < 0.0, axis=2) & valid
    out = above | below
    n_valid = int(valid.sum())
    excess = np.maximum.reduce([
        np.zeros(corrected.shape[:2]),
        (corrected - 1.0).max(axis=2),
        (-corrected).max(axis=2),
    ])
    return GamutStats(
        n_total=n_valid,
        n_out_of_gamut=int(out.sum()),
        fraction=float(out.sum()) / n_valid if n_valid else 0.0,
        n_above=int(above.sum()),
        n_below=int(below.sum()),
        max_excess=float(excess[valid].max()) if n_valid else 0.0,
    )


def write_corrected(path: Path, img: LoadedImage,
                    corrected: np.ndarray) -> None:
    """写回校正 PNG：截断到 0..1，尺寸/位深/模式/alpha 不变。"""
    save_png(path, corrected, img.alpha, bits=img.bits,
             mode_original=img.mode_original)


def write_gamut_map(path: Path, out_mask: np.ndarray,
                    alpha: np.ndarray | None, *,
                    corrected: np.ndarray | None = None) -> None:
    """越界可视化图：红=高光截断(>1)，蓝=暗部截断(<0)，中灰=正常，透明区域保持透明。

    左上角画 3 像素高的图例条（红/灰/蓝），交付时无需额外说明即可读图。
    """
    h, w = out_mask.shape
    canvas = np.full((h, w, 3), 0.5, dtype=np.float64)
    canvas[out_mask] = (1.0, 0.0, 0.0)
    if corrected is not None:
        # 越界方向区分：偏蓝表示暗部截断(<0)，红表示高光截断(>1)
        below = np.any(corrected < 0.0, axis=2)
        canvas[below & out_mask] = (0.2, 0.2, 1.0)

    # 图例条：宽度随图尺寸缩放，至少 9 像素，红=越上界、灰=正常、蓝=越下界
    legend_w = max(9, min(w // 3, 90))
    third = legend_w // 3
    bar_h = max(3, h // 100)
    canvas[0:bar_h, 0:third] = (1.0, 0.0, 0.0)
    canvas[0:bar_h, third:2 * third] = (0.5, 0.5, 0.5)
    canvas[0:bar_h, 2 * third:3 * third] = (0.2, 0.2, 1.0)

    save_png(path, canvas, alpha, bits=8,
             mode_original="RGBA" if alpha is not None else "RGB")


def write_comparison(path: Path, img: LoadedImage,
                     corrected_clipped: np.ndarray) -> None:
    """左右拼接校正前后样片（独立样片文件，不改变 corrected.png 尺寸）。"""
    h, w = img.rgb.shape[:2]
    gap = max(2, w // 200)
    width = w * 2 + gap
    canvas = np.full((h, width, 3), 0.0, dtype=np.float64)
    canvas[:, :w] = np.clip(img.rgb, 0.0, 1.0)
    canvas[:, w + gap:] = np.clip(corrected_clipped, 0.0, 1.0)
    alpha = None
    mode = "RGB"
    if img.alpha is not None:
        a = np.zeros((h, width), dtype=np.float64)
        a[:, :w] = img.alpha
        a[:, w + gap:] = img.alpha
        alpha = a
        mode = "RGBA"
    save_png(path, canvas, alpha, bits=img.bits, mode_original=mode)


def write_residual_report(path: Path, result: CalibrationResult,
                          refs: dict[str, np.ndarray],
                          gamut: GamutStats) -> None:
    """逐块残差 JSON：RMSE、逐通道误差、最大单通道误差、拟合参与情况。"""
    by_id = {s.id: s for s in result.samples}
    qc_by_id = {q.id: q for q in result.qc}
    fitted = set(result.model.patch_ids)
    rows = []
    for pid, rmse in sorted(result.per_patch_rmse.items()):
        s = by_id[pid]
        pred = result.model.apply(s.median_rgb)
        per_ch = (pred - refs[pid]).tolist()
        q = qc_by_id.get(pid)
        rows.append({
            "id": pid,
            "name": s.name,
            "measured_median": np.round(s.median_rgb, 5).tolist(),
            "reference": np.round(refs[pid], 5).tolist(),
            "predicted": np.round(pred, 5).tolist(),
            "rmse": round(rmse, 5),
            "channel_error": [round(v, 5) for v in per_ch],
            "max_abs_channel_error": round(float(np.max(np.abs(per_ch))), 5),
            "used_in_fit": pid in fitted,
            "held_out": pid not in fitted and q is not None and q.usable,
        })

    excluded = [
        {"id": q.id, "name": q.name, "reasons": q.reasons, "detail": q.detail}
        for q in result.qc if not q.usable
    ]
    payload = {
        "model": result.model.model,
        "train_rms": result.model.train_rms,
        "condition_number": result.model.condition_number,
        "patches": rows,
        "excluded_patches": excluded,
        "gamut": {
            "n_valid_pixels": gamut.n_total,
            "n_out_of_gamut": gamut.n_out_of_gamut,
            "fraction": round(gamut.fraction, 6),
            "n_above_one": gamut.n_above,
            "n_below_zero": gamut.n_below,
            "max_excess": round(gamut.max_excess, 5),
        },
        "summary": _summary(rows),
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)


def _summary(rows: list[dict]) -> dict:
    if not rows:
        return {}
    rmses = np.array([r["rmse"] for r in rows])
    held = [r["rmse"] for r in rows if r["held_out"]]
    fitted = [r["rmse"] for r in rows if r["used_in_fit"]]
    return {
        "n_patches_scored": len(rows),
        "mean_rmse": round(float(rmses.mean()), 5),
        "median_rmse": round(float(np.median(rmses)), 5),
        "max_rmse": round(float(rmses.max()), 5),
        "mean_rmse_fitted": round(float(np.mean(fitted)), 5) if fitted else None,
        "mean_rmse_held_out": round(float(np.mean(held)), 5) if held else None,
    }


def process_image(image_path: str | Path, out_dir: str | Path,
                  model: CalibrationModel, result: CalibrationResult,
                  refs: dict[str, np.ndarray], *,
                  make_comparison: bool = True) -> dict:
    """单张照片的完整套用+输出，返回各输出路径与统计（供 CLI 汇总）。"""
    img = load_png(image_path)
    corrected, out_mask = correct_image(img, model)
    gamut = gamut_statistics(corrected, img.alpha)

    out_dir = Path(out_dir)
    stem = Path(image_path).stem
    corrected_path = out_dir / f"{stem}.corrected.png"
    gamut_path = out_dir / f"{stem}.gamut.png"
    residual_path = out_dir / f"{stem}.residuals.json"

    write_corrected(corrected_path, img, corrected)
    write_gamut_map(gamut_path, out_mask, img.alpha, corrected=corrected)
    write_residual_report(residual_path, result, refs, gamut)

    outputs = {
        "corrected": str(corrected_path),
        "gamut_map": str(gamut_path),
        "residuals": str(residual_path),
    }
    if make_comparison:
        compare_path = out_dir / f"{stem}.compare.png"
        write_comparison(compare_path, img, corrected)
        outputs["comparison"] = str(compare_path)
    outputs["gamut_stats"] = gamut.__dict__
    return outputs
