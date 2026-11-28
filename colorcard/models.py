"""校正模型与最小二乘拟合。

参考颜色表 JSON 约定
--------------------
{
  "color_space": "sRGB",
  "encoding": "gamma-encoded",          // 数值为 sRGB 编码值，不做线性化
  "value_range": [0.0, 1.0],            // 也接受 0..255 的整数表，读入时自动归一
  "patches": [
    {"id": "01", "name": "Dark Skin", "rgb": [0.431, 0.302, 0.247]},
    ...
  ]
}

模型（均直接作用于 sRGB 编码值 0..1）
-------------------------------------
- linear:     ref = M @ measured                 ，9 个自由度，最少 3 块，推荐 6+
- affine:     ref = M @ measured + t             ，12 个自由度，最少 4 块，推荐 8+（默认）
- polynomial: ref = M @ [r,g,b,rg,rb,gb,r²,g²,b²,1]，31 个自由度，最少 11 块，推荐 18+

样本数不足或设计矩阵病态（条件数过大）时抛出 InsufficientSamplesError，
由上层决定停止，绝不凭空补色。
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np

MODEL_SPECS = {
    "linear":     {"min_patches": 3,  "recommended": 6,  "n_features": 3},
    "affine":     {"min_patches": 4,  "recommended": 8,  "n_features": 4},
    "polynomial": {"min_patches": 11, "recommended": 18, "n_features": 10},
}


class InsufficientSamplesError(RuntimeError):
    """可用色块不足以支撑所选模型的拟合。"""


def load_references(path: str | Path) -> dict[str, np.ndarray]:
    """读取参考颜色表，返回 {id: rgb(3,)}，数值归一到 0..1。"""
    with open(path, "r", encoding="utf-8") as fh:
        data = json.load(fh)

    if data.get("color_space", "sRGB") != "sRGB":
        raise ValueError(f"仅支持 sRGB 参考色，收到 {data.get('color_space')!r}")

    refs: dict[str, np.ndarray] = {}
    scale = 1.0
    vr = data.get("value_range", [0.0, 1.0])
    if max(vr) > 1.5:
        scale = 255.0

    for item in data["patches"]:
        pid = str(item["id"])
        rgb = np.asarray(item["rgb"], dtype=np.float64) / scale
        if rgb.shape != (3,):
            raise ValueError(f"参考色 {pid} 必须是长度 3 的 RGB")
        if np.any(rgb < 0.0) or np.any(rgb > 1.0):
            raise ValueError(f"参考色 {pid} 超出 0..1 范围")
        refs[pid] = rgb
    if not refs:
        raise ValueError("参考颜色表为空")
    return refs


def design_matrix(measured: np.ndarray, model: str) -> np.ndarray:
    """measured: Nx3，返回 NxK 设计矩阵。"""
    if model not in MODEL_SPECS:
        raise ValueError(f"未知模型 {model!r}，可选: {sorted(MODEL_SPECS)}")
    r, g, b = measured[:, 0], measured[:, 1], measured[:, 2]

    if model == "linear":
        return measured.copy()
    if model == "affine":
        ones = np.ones((measured.shape[0], 1), dtype=np.float64)
        return np.concatenate([measured, ones], axis=1)
    # polynomial
    return np.column_stack([
        r, g, b, r * g, r * b, g * b, r * r, g * g, b * b,
        np.ones_like(r),
    ])


@dataclass
class CalibrationModel:
    """拟合结果：coef 为 Kx3 矩阵，prediction = design(x) @ coef。"""

    model: str
    coef: np.ndarray
    patch_ids: list[str]
    condition_number: float
    train_rms: float

    def apply(self, rgb: np.ndarray) -> np.ndarray:
        """对任意 Nx3 或 HxWx3 的 sRGB 数组应用校正。"""
        original_shape = rgb.shape
        flat = rgb.reshape(-1, 3)
        out = design_matrix(flat, self.model) @ self.coef
        return out.reshape(original_shape)

    def to_dict(self) -> dict:
        return {
            "model": self.model,
            "coef": self.coef.tolist(),
            "patch_ids": self.patch_ids,
            "condition_number": self.condition_number,
            "train_rms": self.train_rms,
        }

    @classmethod
    def from_dict(cls, data: dict) -> "CalibrationModel":
        return cls(
            model=data["model"],
            coef=np.asarray(data["coef"], dtype=np.float64),
            patch_ids=list(data["patch_ids"]),
            condition_number=float(data.get("condition_number", np.nan)),
            train_rms=float(data.get("train_rms", np.nan)),
        )


def fit_model(measured: np.ndarray, reference: np.ndarray,
              patch_ids: list[str], model: str = "affine",
              *, condition_limit: float = 1e8) -> CalibrationModel:
    """加权最小二乘拟合 measured -> reference。

    设计矩阵按列做尺度归一化以改善条件数，系数再换算回原尺度，
    对外呈现的 coef 始终对应未归一化的 design_matrix。
    """
    spec = MODEL_SPECS[model]
    n = measured.shape[0]
    if n < spec["min_patches"]:
        raise InsufficientSamplesError(
            f"{model} 模型至少需要 {spec['min_patches']} 个可用色块，"
            f"当前仅 {n} 个（推荐 {spec['recommended']} 个以上）"
        )

    X = design_matrix(measured, model)
    scales = np.abs(X).max(axis=0)
    scales[scales == 0.0] = 1.0
    Xs = X / scales

    # 条件数（缩放过的矩阵，反映真实可解性）
    singular = np.linalg.svd(Xs, compute_uv=False)
    cond = float(singular[0] / singular[-1]) if singular[-1] > 0 else np.inf
    if not np.isfinite(cond) or cond > condition_limit:
        raise InsufficientSamplesError(
            f"设计矩阵病态，条件数 {cond:.3g} 超过上限 {condition_limit:g}；"
            "可用色块在颜色空间中分布过于集中，无法稳定拟合"
        )

    coef_scaled, *_ = np.linalg.lstsq(Xs, reference, rcond=None)
    coef = coef_scaled / scales[:, None]

    pred = X @ coef
    rms = float(np.sqrt(np.mean((pred - reference) ** 2)))
    return CalibrationModel(model=model, coef=coef, patch_ids=list(patch_ids),
                            condition_number=cond, train_rms=rms)
