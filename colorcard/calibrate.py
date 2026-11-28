"""标定与检查的完整流程。

参数文件（*.ccp.json, color-card parameters）结构
--------------------------------------------------
{
  "schema_version": 1,
  "source_image": "参考照文件名",
  "chart": 色块表路径,
  "references": 参考颜色表路径,
  "model": "affine",
  "fit": CalibrationModel.to_dict(),
  "fitted_patches": [...],          // 参与拟合的色块 id
  "excluded_patches": [{"id", "name", "reasons", "detail"}],
  "qc_config": {...},
  "image_meta": {"bits", "mode", "size"},
  "metrics": {"train_rms", "max_patch_rmse", "held_out_rms", "condition_number"}
}

同一份参数可对任意同批次照片复用；check 模式只重新采样+质检+算残差，
不重新拟合，用于观察换批照片后误差如何变化。
"""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np

from .geometry import PatchSample, load_chart, sample_patches
from .imageio_ex import LoadedImage, load_png
from .models import (
    CalibrationModel,
    InsufficientSamplesError,
    fit_model,
    load_references,
)
from .qc import QCConfig, mark_residual_outliers, photometric_qc

SCHEMA_VERSION = 1


@dataclass
class CalibrationResult:
    model: CalibrationModel | None
    qc: list                  # list[PatchQC]
    samples: list[PatchSample]
    measured: np.ndarray | None       # 参与拟合的实测色 Nx3
    reference: np.ndarray | None      # 对应参考色 Nx3
    patch_ids: list[str]
    per_patch_rmse: dict[str, float]  # 全部有参考色的可用/保留块都算
    image_meta: dict
    stopped: bool = False
    stop_reason: str | None = None


def _image_meta(img: LoadedImage) -> dict:
    return {"bits": img.bits, "mode": img.mode_original,
            "size": list(img.size)}


def run_calibration(image_path: str | Path, chart_path: str | Path,
                    reference_path: str | Path, *, model: str = "affine",
                    qc_config: QCConfig | None = None,
                    held_out_ids: list[str] | None = None) -> CalibrationResult:
    """从一张参考照标定校正参数。

    held_out_ids 中的色块即使质检通过也不参与拟合，只用于独立残差检验，
    用来验证“未参与拟合的色块”校正效果。
    """
    qc_config = qc_config or QCConfig()
    held_out = set(held_out_ids or [])

    img = load_png(image_path)
    chart = load_chart(chart_path)
    refs = load_references(reference_path)
    _check_id_alignment(chart, refs)

    samples = sample_patches(img.rgb, img.alpha, chart)
    qc = photometric_qc(samples, qc_config)

    usable = [q for q in qc if q.usable]
    fit_ids = [q.id for q in usable if q.id not in held_out]
    result = _fit_with_outlier_pass(
        samples, refs, fit_ids, model, qc_config, qc,
    )
    if result.stopped:
        result.qc = qc
        result.samples = samples
        result.image_meta = _image_meta(img)
        return result

    # 用最终模型计算所有“有参考色且质检可用”色块的残差（含保留块）
    per_patch = _per_patch_rmse(result.model, samples, refs, qc)
    result.per_patch_rmse = per_patch
    result.qc = qc
    result.samples = samples
    result.image_meta = _image_meta(img)
    return result


def run_check(image_path: str | Path, chart_path: str | Path,
              reference_path: str | Path,
              calib: CalibrationModel, *,
              qc_config: QCConfig | None = None) -> CalibrationResult:
    """复用已有参数检查一张新照片：不拟合，只采样、质检、算残差。"""
    qc_config = qc_config or QCConfig()
    img = load_png(image_path)
    chart = load_chart(chart_path)
    refs = load_references(reference_path)
    _check_id_alignment(chart, refs)

    samples = sample_patches(img.rgb, img.alpha, chart)
    qc = photometric_qc(samples, qc_config)
    per_patch = _per_patch_rmse(calib, samples, refs, qc)

    return CalibrationResult(
        model=calib, qc=qc, samples=samples,
        measured=None, reference=None, patch_ids=calib.patch_ids,
        per_patch_rmse=per_patch, image_meta=_image_meta(img),
    )


def _fit_with_outlier_pass(samples, refs, fit_ids, model, qc_config,
                           qc) -> CalibrationResult:
    """两轮拟合：首轮后剔除残差离群块（标记写回真实 QC 对象），再拟合一次。"""
    by_id = {s.id: s for s in samples}
    qc_by_id = {q.id: q for q in qc}
    empty = CalibrationResult(
        model=None, qc=qc, samples=samples, measured=None, reference=None,
        patch_ids=[], per_patch_rmse={}, image_meta={},
    )

    if not fit_ids:
        empty.stopped = True
        empty.stop_reason = "没有通过质检且可用于拟合的色块"
        return empty

    measured = np.vstack([by_id[i].median_rgb for i in fit_ids])
    reference = np.vstack([refs[i] for i in fit_ids])
    try:
        first = fit_model(measured, reference, fit_ids, model)
    except InsufficientSamplesError as exc:
        empty.stopped = True
        empty.stop_reason = str(exc)
        return empty

    # 首轮残差离群剔除，原因直接写到真实 QC 对象上
    residuals = {
        pid: float(np.sqrt(np.mean((first.apply(by_id[pid].median_rgb) - refs[pid]) ** 2)))
        for pid in fit_ids
    }
    mark_residual_outliers(qc, residuals, qc_config)
    dropped = {pid for pid in fit_ids if not qc_by_id[pid].usable}

    final_ids = [pid for pid in fit_ids if pid not in dropped]
    measured2 = np.vstack([by_id[i].median_rgb for i in final_ids])
    reference2 = np.vstack([refs[i] for i in final_ids])
    try:
        final = fit_model(measured2, reference2, final_ids, model)
    except InsufficientSamplesError as exc:
        empty.stopped = True
        empty.stop_reason = f"离群剔除后样本不足：{exc}"
        return empty

    return CalibrationResult(
        model=final, qc=qc, samples=samples,
        measured=measured2, reference=reference2,
        patch_ids=final_ids, per_patch_rmse={}, image_meta={},
    )


def _per_patch_rmse(model: CalibrationModel, samples: list[PatchSample],
                    refs: dict[str, np.ndarray], qc) -> dict[str, float]:
    qc_by_id = {q.id: q for q in qc}
    out: dict[str, float] = {}
    for s in samples:
        if s.n_pixels == 0 or s.id not in refs:
            continue
        if s.id in qc_by_id and not qc_by_id[s.id].usable:
            continue
        pred = model.apply(s.median_rgb)
        out[s.id] = float(np.sqrt(np.mean((pred - refs[s.id]) ** 2)))
    return out


def _check_id_alignment(chart, refs) -> None:
    chart_ids = {p.id for p in chart}
    ref_ids = set(refs)
    missing = chart_ids - ref_ids
    extra = ref_ids - chart_ids
    if missing or extra:
        parts = []
        if missing:
            parts.append(f"参考表缺少色块: {sorted(missing)}")
        if extra:
            parts.append(f"参考表存在多余色块: {sorted(extra)}")
        raise ValueError("色块表与参考颜色表 id 不一致——" + "；".join(parts))


# ---------------------------------------------------------------- 参数文件

def save_parameters(path: str | Path, result: CalibrationResult, *,
                    image_path: str | Path, chart_path: str | Path,
                    reference_path: str | Path,
                    qc_config: QCConfig, held_out_ids: list[str]) -> None:
    if result.model is None:
        raise RuntimeError("标定未成功，无参数可保存")
    excluded = [
        {"id": q.id, "name": q.name, "reasons": q.reasons, "detail": q.detail}
        for q in result.qc if not q.usable
    ]
    rms_values = list(result.per_patch_rmse.values())
    held_out_rms = [v for k, v in result.per_patch_rmse.items()
                    if k in set(held_out_ids)]
    payload = {
        "schema_version": SCHEMA_VERSION,
        "source_image": Path(image_path).name,
        "chart": str(chart_path),
        "references": str(reference_path),
        "model": result.model.model,
        "fit": result.model.to_dict(),
        "fitted_patches": result.patch_ids,
        "held_out_patches": list(held_out_ids),
        "excluded_patches": excluded,
        "qc_config": asdict(qc_config),
        "image_meta": result.image_meta,
        "metrics": {
            "train_rms": result.model.train_rms,
            "max_patch_rmse": max(rms_values) if rms_values else None,
            "held_out_rms": (float(np.mean(held_out_rms))
                             if held_out_rms else None),
            "condition_number": result.model.condition_number,
        },
    }
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)


def load_parameters(path: str | Path) -> tuple[CalibrationModel, dict]:
    with open(path, "r", encoding="utf-8") as fh:
        payload = json.load(fh)
    if payload.get("schema_version") != SCHEMA_VERSION:
        raise ValueError(f"参数文件版本不支持: {payload.get('schema_version')}")
    return CalibrationModel.from_dict(payload["fit"]), payload
