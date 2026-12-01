"""校正模型：编码 sRGB 域的仿射 RGB 映射。

模型形式（与 calibration.json 中一致）::

    out_c = b_c + sum_k A[c, k] * in_k,   c,k ∈ {R,G,B}

即 3×3 颜色混合矩阵（通道串扰/白平衡增益）+ 每通道偏移（黑位/抬升）。
每个输出通道有 4 个未知数（R,G,B,1），因此每个可用色块提供 1 个方程/通道，
**至少需要 4 个可用色块**；工具默认要求更多（``min_samples=6``）并做
设计矩阵秩检查，秩不足或样本不足时直接停止，不产出参数、不补色。

参数从参考照一次性拟合后序列化为 JSON，可复用到同光照/同设备批次的照片。
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np

from . import SCHEMA_CALIBRATION, CONVENTIONS
from .chart import Patch
from .sample import PatchSample


class InsufficientSamplesError(RuntimeError):
    """可用样本不足以拟合/支撑校正。"""


@dataclass
class CorrectionModel:
    A: np.ndarray  # shape (3,3)，行 = 输出通道 R,G,B
    b: np.ndarray  # shape (3,)
    meta: dict[str, Any] = field(default_factory=dict)

    def apply(self, rgb: np.ndarray, scale: float = 1.0) -> np.ndarray:
        """对 0..255 的 RGB 数组（...,3）应用校正，返回 float64 同形状。

        ``scale`` 是可选的输入曝光预缩放（用于批次照片的灰度曝光对齐），
        作用在原始编码值上：``x = rgb * scale`` 后再走仿射。
        """
        x = np.asarray(rgb, dtype=np.float64)
        if scale != 1.0:
            x = x * scale
        # 某些 NumPy/BLAS 构建会在批量 matmul 上抛出虚假的 FP 标志警告，
        # 结果本身有限且正确；这里显式忽略并由调用方做范围/有限性检查。
        with np.errstate(divide="ignore", over="ignore", invalid="ignore"):
            return x @ self.A.T + self.b

    def apply_patch_color(self, measured_rgb: tuple[float, float, float],
                          scale: float = 1.0) -> np.ndarray:
        return self.apply(np.asarray(measured_rgb, dtype=np.float64)[None, :],
                          scale=scale)[0]

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema": SCHEMA_CALIBRATION,
            "tool": "colorcal",
            "model_type": "affine_rgb_encoded_v1",
            "conventions": CONVENTIONS,
            "A": [[float(v) for v in row] for row in self.A],
            "b": [float(v) for v in self.b],
            "meta": self.meta,
        }

    def save(self, path: str | Path) -> Path:
        p = Path(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(self.to_dict(), ensure_ascii=False, indent=2),
                     encoding="utf-8")
        return p

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "CorrectionModel":
        if data.get("schema") != SCHEMA_CALIBRATION:
            raise ValueError(
                f"无法识别的校正参数 schema: {data.get('schema')!r}，"
                f"期望 {SCHEMA_CALIBRATION}")
        A = np.asarray(data["A"], dtype=np.float64)
        b = np.asarray(data["b"], dtype=np.float64)
        if A.shape != (3, 3) or b.shape != (3,):
            raise ValueError(f"校正矩阵形状错误: A={A.shape}, b={b.shape}")
        return cls(A=A, b=b, meta=data.get("meta", {}))

    @classmethod
    def load(cls, path: str | Path) -> "CorrectionModel":
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        return cls.from_dict(data)


def _design_rows(samples: list[PatchSample]) -> tuple[np.ndarray, np.ndarray, list[str]]:
    obs = []
    ref = []
    ids = []
    for s in samples:
        if s.stats is None:
            continue
        obs.append(s.stats.median)
        ref.append(s.patch.reference)
        ids.append(s.patch.id)
    X = np.asarray(obs, dtype=np.float64)
    Y = np.asarray(ref, dtype=np.float64)
    return X, Y, ids


def fit_correction(fit_samples: list[PatchSample],
                   min_samples: int = 6,
                   ridge: float = 0.0) -> CorrectionModel:
    """用参与拟合的可用色块最小二乘拟合 ``observed -> reference`` 仿射映射。

    ``fit_samples`` 应只包含 role=fit 且质量判定 usable 的色块。
    """
    n = len(fit_samples)
    hard_floor = 4  # 每个输出通道 4 个系数
    required = max(hard_floor, int(min_samples))
    if n < required:
        raise InsufficientSamplesError(
            f"参与拟合的可用色块只有 {n} 块，至少需要 {required} 块"
            f"（每通道 4 个仿射系数；--min-samples 可调整但不能低于 4）。"
            f"请检查过曝/反光/坐标，或补充色卡色块；工具不会凭空补色。")

    Xrgb, Y, ids = _design_rows(fit_samples)
    X = np.concatenate([Xrgb, np.ones((n, 1), dtype=np.float64)], axis=1)  # Nx4

    rank = int(np.linalg.matrix_rank(X, tol=1e-10))
    if rank < 4:
        raise InsufficientSamplesError(
            f"采样颜色的设计矩阵秩为 {rank} < 4，仿射参数不可唯一确定"
            f"（可能可用色块颜色过于接近，例如全是灰块或坐标重复）。"
            f"可用色块: {ids}")

    if ridge and ridge > 0:
        # 极小岭正则仅用于数值稳定；默认 0，即普通最小二乘
        gram = X.T @ X
        gram += ridge * np.eye(4)
        coef, *_ = np.linalg.lstsq(gram, X.T @ Y, rcond=None)
    else:
        coef, _residual, _rank, sv = np.linalg.lstsq(X, Y, rcond=None)
        sv = np.linalg.svd(X, compute_uv=False)

    # coef 形状 (4,3)：Y = X @ coef；前 3 行是 A 的转置，第 4 行是 b
    A = coef[:3, :].T.copy()   # (3,3)
    b = coef[3, :].copy()      # (3,)

    sv = np.linalg.svd(X, compute_uv=False)
    condition = float(sv[0] / max(sv[-1], 1e-12))

    meta = {
        "n_fit_patches": n,
        "fit_patch_ids": ids,
        "min_samples_required": required,
        "design_rank": rank,
        "design_condition": round(condition, 3),
        "singular_values": [round(float(v), 4) for v in sv],
        "ridge": ridge,
        "fit_domain": "sRGB encoded 0..255, per-patch median ROI color",
    }
    return CorrectionModel(A=A, b=b, meta=meta)


def neutral_patch_ids(chart_patches: list[Patch] | tuple[Patch, ...],
                      neutral_tol: int = 12) -> list[str]:
    """参考色接近灰（R≈G≈B）的色块 id，用于曝光漂移估计。"""
    out = []
    for p in chart_patches:
        r, g, b = p.reference
        if max(r, g, b) - min(r, g, b) <= neutral_tol:
            out.append(p.id)
    return out


def estimate_exposure_scale(current_samples: list[PatchSample],
                            verdict_map: dict[str, object],
                            baseline_median: dict[str, list[float]] | None,
                            neutral_ids: list[str]) -> tuple[float, dict]:
    """估计批次照片相对校准参考照的整体曝光漂移 ``g``。

    用中性色块的亮度（编码域 BT.601）比值的稳健中位数：
    ``g = median(luma_batch / luma_calibration)``。
    返回 ``(g, details)``；应用校正时对输入乘 ``1/g`` 做曝光对齐。

    若没有可用中性块或缺少基线，返回 g=1（不做对齐）。
    """
    weights = np.array([0.299, 0.587, 0.114])
    ratios: list[float] = []
    used: list[str] = []
    for s in current_samples:
        pid = s.patch.id
        if pid not in neutral_ids or s.stats is None:
            continue
        verdict = verdict_map.get(pid)
        if verdict is not None and not getattr(verdict, "usable", True):
            continue
        cur_luma = float(np.asarray(s.stats.median) @ weights)
        if baseline_median and pid in baseline_median:
            base = np.asarray(baseline_median[pid], dtype=np.float64)
            base_luma = float(base @ weights)
        else:
            ref = np.asarray(s.patch.reference, dtype=np.float64)
            base_luma = float(ref @ weights)
        if base_luma <= 1.0 or cur_luma <= 1.0:
            continue
        ratios.append(cur_luma / base_luma)
        used.append(pid)
    if len(ratios) < 2:
        return 1.0, {"drift_gain": None, "used_neutral_ids": used,
                     "note": "可用中性色块不足 2 块，跳过曝光对齐"}
    g = float(np.median(ratios))
    return g, {"drift_gain": round(g, 4), "used_neutral_ids": used,
               "ratios": [round(r, 4) for r in ratios],
               "apply_input_scale": round(1.0 / g, 4)}
