"""配置文件加载与校验。

配置为 JSON(避免额外依赖 PyYAML)。所有相对路径都相对于配置文件所在目录解析。
"""
from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from typing import Any


class ConfigError(Exception):
    """配置或输入数据不合法; errors 收集所有可一次报告的问题。"""

    def __init__(self, errors: str | list[str]):
        self.errors = [errors] if isinstance(errors, str) else list(errors)
        super().__init__("配置校验失败:\n  - " + "\n  - ".join(self.errors))


BOUNDARY_MODES = ("mirror", "edge", "zero", "wrap")
PSF_NORM_MODES = ("sum", "l2")


@dataclass
class Config:
    raw: dict[str, Any]
    base_dir: str
    name: str
    image_path: str
    psf_path: str
    origin: tuple[int, int]
    strengths: list[float]
    labels: list[str]
    boundary: str = "mirror"
    pad: int | None = None
    psf_normalization: str = "sum"
    truth_path: str | None = None
    display_range: tuple[float, float] | None = None
    residual_scale: float | None = None
    amplification_scale: float | None = None
    roi: tuple[int, int, int, int] | None = None  # [y0, x0, y1, x1) 半开
    roi_halo: int = 48
    noise_regions: list[dict[str, Any]] = field(default_factory=list)
    position_checks: list[dict[str, Any]] = field(default_factory=list)
    crops: list[dict[str, Any]] = field(default_factory=list)
    output_dir: str | None = None

    @property
    def n_strengths(self) -> int:
        return len(self.strengths)


def _resolve(base_dir: str, p: str) -> str:
    if p is None:
        return None
    return p if os.path.isabs(p) else os.path.normpath(os.path.join(base_dir, p))


def _as_int_pair(v: Any, what: str, errors: list[str]) -> tuple[int, int] | None:
    if not isinstance(v, list) or len(v) != 2 or not all(
        isinstance(x, int) and not isinstance(x, bool) for x in v
    ):
        errors.append(f"{what} 必须是两个整数 [行, 列], 得到: {v!r}")
        return None
    return int(v[0]), int(v[1])


def _as_roi(v: Any, errors: list[str]) -> tuple[int, int, int, int] | None:
    if v is None:
        return None
    if not isinstance(v, list) or len(v) != 4 or not all(
        isinstance(x, int) and not isinstance(x, bool) for x in v
    ):
        errors.append(f"roi 必须是四个整数 [y0, x0, y1, x1](半开区间), 得到: {v!r}")
        return None
    y0, x0, y1, x1 = v
    if not (0 <= y0 < y1 and 0 <= x0 < x1):
        errors.append(f"roi 区间非法, 需满足 0<=y0<y1 且 0<=x0<x1, 得到: {v!r}")
        return None
    return y0, x0, y1, x1


def resolve_config(cfg: dict[str, Any], base_dir: str) -> Config:
    """把原始 dict 解析成 Config, 同时做不依赖图像尺寸的校验。"""
    errors: list[str] = []

    if not isinstance(cfg, dict):
        raise ConfigError("配置顶层必须是 JSON 对象")

    name = str(cfg.get("name", "run"))
    image_rel = cfg.get("image")
    psf_rel = cfg.get("psf")
    if not image_rel or not isinstance(image_rel, str):
        errors.append("缺少 image: 待复原灰度 PNG 路径(8 位或 16 位)")
    if not psf_rel or not isinstance(psf_rel, str):
        errors.append("缺少 psf: 点扩散核(点光源参考)文件路径")

    origin = _as_int_pair(cfg.get("origin"), "origin(核原点 [oy, ox])", errors)

    strengths = cfg.get("strengths")
    if not isinstance(strengths, list) or len(strengths) == 0:
        errors.append("strengths 必须是非空数值数组(建议至少 3 档正则强度)")
        strengths = []
    else:
        clean = []
        for i, s in enumerate(strengths):
            if isinstance(s, bool) or not isinstance(s, (int, float)) or not (
                np_finite(s) and s > 0
            ):
                errors.append(f"strengths[{i}]={s!r} 不是正有限数(正则参数 lambda)")
            else:
                clean.append(float(s))
        strengths = clean

    labels = cfg.get("labels")
    if labels is None:
        labels = [f"强度{i+1}" for i in range(len(strengths))]
    elif not isinstance(labels, list) or len(labels) != len(strengths) or not all(
        isinstance(x, str) for x in labels
    ):
        errors.append("labels 若提供必须是与 strengths 等长的字符串数组")
        labels = [f"强度{i+1}" for i in range(len(strengths))]

    boundary = str(cfg.get("boundary", "mirror"))
    if boundary not in BOUNDARY_MODES:
        errors.append(
            f"boundary={boundary!r} 不支持, 可选: {', '.join(BOUNDARY_MODES)}"
        )

    psf_norm = str(cfg.get("psf_normalization", "sum"))
    if psf_norm not in PSF_NORM_MODES:
        errors.append(f"psf_normalization={psf_norm!r} 不支持, 可选: {PSF_NORM_MODES}")

    pad = cfg.get("pad")
    if pad is not None and (not isinstance(pad, int) or isinstance(pad, bool) or pad < 0):
        errors.append(f"pad 必须是非负整数或 null(自动), 得到: {pad!r}")
        pad = None

    dr = cfg.get("display_range")
    display_range = None
    if dr is not None:
        if (
            not isinstance(dr, list)
            or len(dr) != 2
            or not all(isinstance(x, (int, float)) and np_finite(x) for x in dr)
            or dr[0] >= dr[1]
        ):
            errors.append(f"display_range 必须是 [lo, hi] 且 lo<hi(归一化亮度), 得到: {dr!r}")
        else:
            display_range = (float(dr[0]), float(dr[1]))

    for key in ("residual_scale", "amplification_scale"):
        v = cfg.get(key)
        if v is not None and (not isinstance(v, (int, float)) or not np_finite(v) or v <= 0):
            errors.append(f"{key} 必须是正数或 null, 得到: {v!r}")

    roi = _as_roi(cfg.get("roi"), errors)

    halo = cfg.get("roi_halo", 48)
    if not isinstance(halo, int) or isinstance(halo, bool) or halo < 0:
        errors.append(f"roi_halo 必须是非负整数, 得到: {halo!r}")
        halo = 48

    for key in ("noise_regions", "position_checks", "crops"):
        v = cfg.get(key, [])
        if not isinstance(v, list):
            errors.append(f"{key} 必须是数组")
            cfg[key] = []

    crops = []
    for i, cr in enumerate(cfg.get("crops", [])):
        if not isinstance(cr, dict) or not isinstance(cr.get("name"), str):
            errors.append(f"crops[{i}] 必须是带 name 的对象")
            continue
        box = cr.get("box")
        if (not isinstance(box, list) or len(box) != 4
                or not all(isinstance(v, int) and not isinstance(v, bool) for v in box)
                or not (box[0] < box[2] and box[1] < box[3])):
            errors.append(f"crops[{i}]={cr.get('name')} 的 box 必须是 [y0,x0,y1,x1] 且区间非空")
            continue
        zoom = cr.get("zoom", 2)
        if not isinstance(zoom, int) or isinstance(zoom, bool) or zoom < 1 or zoom > 6:
            errors.append(f"crops[{i}] zoom 必须是 1..6 的整数")
            zoom = 2
        cols = cr.get("cols")
        if cols is not None and (not isinstance(cols, int) or isinstance(cols, bool) or not (1 <= cols <= 8)):
            errors.append(f"crops[{i}] cols 必须是 1..8 的整数或 null")
            cols = None
        crops.append({"name": cr["name"], "box": [int(v) for v in box],
                      "zoom": zoom, "cols": cols})

    output_dir = cfg.get("output_dir")
    if output_dir is not None and not isinstance(output_dir, str):
        errors.append("output_dir 必须是字符串路径")
        output_dir = None

    # 路径存在性的提前提示(文件本体校验在 pipeline 中做更完整)
    image_path = _resolve(base_dir, image_rel) if isinstance(image_rel, str) else ""
    psf_path = _resolve(base_dir, psf_rel) if isinstance(psf_rel, str) else ""
    truth_path = _resolve(base_dir, cfg["truth"]) if cfg.get("truth") else None
    if image_path and not os.path.isfile(image_path):
        errors.append(f"图像文件不存在: {image_path}")
    if psf_path and not os.path.isfile(psf_path):
        errors.append(f"核文件不存在: {psf_path}")
    if truth_path and not os.path.isfile(truth_path):
        errors.append(f"真值文件不存在(可选): {truth_path}")
        truth_path = None

    if errors:
        raise ConfigError(errors)

    if output_dir is None:
        output_dir = os.path.join(base_dir, "output", name)
    else:
        output_dir = _resolve(base_dir, output_dir)

    return Config(
        raw=cfg,
        base_dir=base_dir,
        name=name,
        image_path=image_path,
        psf_path=psf_path,
        origin=origin,  # type: ignore[arg-type]
        strengths=strengths,
        labels=labels,
        boundary=boundary,
        pad=pad,
        psf_normalization=psf_norm,
        truth_path=truth_path,
        display_range=display_range,
        residual_scale=cfg.get("residual_scale"),
        amplification_scale=cfg.get("amplification_scale"),
        roi=roi,
        roi_halo=halo,
        noise_regions=cfg.get("noise_regions", []),
        position_checks=cfg.get("position_checks", []),
        crops=crops,
        output_dir=output_dir,
    )


def np_finite(x: float) -> bool:
    import math

    return math.isfinite(float(x))


def load_config_file(path: str) -> Config:
    path = os.path.abspath(path)
    with open(path, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    return resolve_config(cfg, os.path.dirname(path))
