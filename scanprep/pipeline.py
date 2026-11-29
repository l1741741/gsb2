"""处理流水线：照明估计 → 增益校正 → 清稿 → 保护区合成 → 未确信图。

坐标约定：图像数组为 (H, W) 或 (H, W, 3)，配置矩形为 [x, y, w, h]。
所有输出图与原图同尺寸，未确信区域图/并排图可直接按像素对齐定位。
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

from .config import Config, load_config
from .imageops import fill_nan, smooth, upsample_grid
from .protect import (
    faint_mask,
    feathered_region_mask,
    keep_blend_order,
    overlap_mask,
    rect_mask,
)

# 未确信区域图配色
COLOR_DARK_NO_REF = (220, 30, 30)     # 红：过暗且缺少空白依据
COLOR_GAIN_CLAMP = (255, 160, 0)      # 橙：校正增益触及上限
COLOR_OVERLAP = (170, 40, 200)        # 紫：保护区重叠（提示核对）


@dataclass
class ProcessResult:
    outputs: dict[str, Path] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)
    report: dict = field(default_factory=dict)
    report_path: Path | None = None


def load_image(path: Path) -> tuple[np.ndarray, str]:
    """读取 PNG，返回 (float 数组 0..1, 色彩模式 'L' 或 'RGB')。"""
    img = Image.open(path)
    if img.mode in ("I", "I;16", "I;16B"):
        arr = np.asarray(img, dtype=np.float64) / 65535.0
        return arr, "L"
    if img.mode not in ("L", "RGB"):
        img = img.convert("RGB") if ("A" in img.mode or img.mode == "P") else img.convert("L")
    arr = np.asarray(img, dtype=np.float64) / 255.0
    return arr, img.mode


def to_uint8(arr: np.ndarray) -> np.ndarray:
    return (np.clip(arr, 0.0, 1.0) * 255.0).round().astype(np.uint8)


def _luminance(arr: np.ndarray) -> np.ndarray:
    if arr.ndim == 2:
        return arr
    return 0.2126 * arr[..., 0] + 0.7152 * arr[..., 1] + 0.0722 * arr[..., 2]


def background_grid(
    arr: np.ndarray, excluded: np.ndarray, tile: int, percentile: float
) -> np.ndarray:
    """每通道分块高百分位网格（ny, nx[, C]），excluded 像素不参与统计。"""
    h, w = arr.shape[:2]
    channels = [arr] if arr.ndim == 2 else [arr[..., c] for c in range(arr.shape[2])]
    ny = max(1, (h + tile - 1) // tile)
    nx = max(1, (w + tile - 1) // tile)
    grids = []
    for ch in channels:
        grid = np.full((ny, nx), np.nan)
        for iy in range(ny):
            for ix in range(nx):
                ys, xs = iy * tile, ix * tile
                block = ch[ys : ys + tile, xs : xs + tile]
                valid = ~excluded[ys : ys + tile, xs : xs + tile]
                vals = block[valid]
                if vals.size >= 8:
                    grid[iy, ix] = np.percentile(vals, percentile)
        grids.append(fill_nan(grid))
    if arr.ndim == 2:
        return grids[0]
    return np.stack(grids, axis=-1)


def estimate_background(
    arr: np.ndarray, excluded: np.ndarray, tile: int, percentile: float
) -> np.ndarray:
    """由分块网格双线性上采样 + 平滑得到照明背景面，与 arr 同形。

    曲面连续平滑，块边界不会产生色带。
    """
    h, w = arr.shape[:2]
    grid = background_grid(arr, excluded, tile, percentile)
    if arr.ndim == 2:
        surf = upsample_grid(grid, h, w, tile)
        return smooth(surf, tile / 2)
    surfaces = []
    for c in range(arr.shape[2]):
        surf = upsample_grid(grid[..., c], h, w, tile)
        surfaces.append(smooth(surf, tile / 2))
    return np.stack(surfaces, axis=-1)


def blank_reference(
    arr: np.ndarray, blanks: list, excluded: np.ndarray, percentile: float = 85
) -> tuple[np.ndarray, list[str]]:
    """由空白采样区估计参考白（每通道），统计量与背景估计一致。

    无采样区时退回全局高百分位并告警。
    """
    warnings = []
    channels = 1 if arr.ndim == 2 else arr.shape[2]
    estimates = []
    for name, rect in blanks:
        m = rect_mask(arr.shape[:2], rect) & ~excluded
        vals = arr[m]
        if vals.size == 0:
            warnings.append(f"空白采样区 {name!r} 完全被保护区覆盖，已跳过")
            continue
        estimates.append(np.percentile(vals, percentile, axis=0))
    if estimates:
        white = np.median(np.stack(estimates), axis=0)
    else:
        if blanks:
            warnings.append("所有空白采样区均不可用，退回全局估计")
        else:
            warnings.append("未配置空白采样区，参考白使用全局高百分位估计，过暗区域将全部标记为未确信")
        lum = _luminance(arr)
        white = np.full(channels, np.percentile(lum[~excluded], 95))
    return np.atleast_1d(white).astype(np.float64), warnings


def apply_gain(arr: np.ndarray, background: np.ndarray, white: np.ndarray,
               gain_min: float, gain_max: float) -> tuple[np.ndarray, np.ndarray]:
    """乘法校正：img * (参考白 / 背景)。返回 (校正图, 增益被截断的像素掩膜)。"""
    bg = np.maximum(background, 1e-3)
    gain = np.clip(white / bg, gain_min, gain_max)
    clamped = (white / bg) > gain_max
    if arr.ndim == 2:
        clamped_map = clamped
    else:
        clamped_map = clamped.any(axis=-1)
    return np.clip(arr * gain, 0.0, 1.0), clamped_map


def clean_plate(corrected: np.ndarray, threshold_map: np.ndarray) -> np.ndarray:
    """软膝点白化：高于膝点的推向白，低于的保留对比（淡线不被抹掉）。"""
    t = threshold_map
    if corrected.ndim == 3:
        t = t[..., None]
    return np.clip((corrected - t) / np.maximum(1.0 - t, 1e-6), 0.0, 1.0)


def composite_keeps(processed: np.ndarray, original: np.ndarray,
                    regions: list[Region], feather: float) -> np.ndarray:
    """按 (priority, order) 升序把 keep 区域的原图像素羽化混合回去。"""
    out = processed
    for r in keep_blend_order(regions):
        m = feathered_region_mask(processed.shape[:2], r.rect, feather)
        if processed.ndim == 3:
            m = m[..., None]
        out = out * (1 - m) + original * m
    return out


def dark_without_reference(
    grid_lum: np.ndarray, white_lum: float, blanks: list, shape,
    dark_factor: float, radius: int, tile: int,
) -> np.ndarray:
    """过暗且不在任何空白采样区参考半径内的像素掩膜。

    判定在分块网格上进行（未平滑，避免暗角被周围亮区稀释），
    命中的块整体标记到像素图。
    """
    ny, nx = grid_lum.shape
    dark = grid_lum < white_lum * dark_factor
    if not dark.any():
        return np.zeros(shape, dtype=bool)
    cy = (np.arange(ny) + 0.5) * tile
    cx = (np.arange(nx) + 0.5) * tile
    covered = np.zeros((ny, nx), dtype=bool)
    for _name, (x, y, rw, rh) in blanks:
        dx = np.maximum(np.maximum(x - cx, cx - (x + rw - 1)), 0)[None, :]
        dy = np.maximum(np.maximum(y - cy, cy - (y + rh - 1)), 0)[:, None]
        covered |= (dx * dx + dy * dy) <= radius * radius
    flagged = dark & ~covered
    out = np.zeros(shape, dtype=bool)
    for iy, ix in zip(*np.nonzero(flagged)):
        out[iy * tile : (iy + 1) * tile, ix * tile : (ix + 1) * tile] = True
    return out


def build_uncertain_map(shape, dark_no_ref, gain_clamped, overlap) -> np.ndarray:
    """未确信区域图（RGB，白底）。严重度：红 > 橙 > 紫。"""
    out = np.full((*shape, 3), 1.0)
    out[overlap] = np.array(COLOR_OVERLAP) / 255.0
    out[gain_clamped] = np.array(COLOR_GAIN_CLAMP) / 255.0
    out[dark_no_ref] = np.array(COLOR_DARK_NO_REF) / 255.0
    return out


def make_contact_sheet(panels: list[tuple[str, np.ndarray]], gap: int = 4) -> np.ndarray:
    """横向并排图，顶部标注面板名；所有面板同尺寸，逐像素对齐。"""
    imgs = []
    for title, arr in panels:
        im = Image.fromarray(to_uint8(arr))
        if im.mode != "RGB":
            im = im.convert("RGB")
        imgs.append((title, im))
    h, w = imgs[0][1].size[1], imgs[0][1].size[0]
    label_h = 22
    sheet = Image.new("RGB", (len(imgs) * w + (len(imgs) - 1) * gap, h + label_h), (200, 200, 200))
    draw = ImageDraw.Draw(sheet)
    font = ImageFont.load_default()
    for i, (title, im) in enumerate(imgs):
        x = i * (w + gap)
        sheet.paste(im, (x, label_h))
        draw.text((x + 6, 5), title, fill=(20, 20, 20), font=font)
    return np.asarray(sheet, dtype=np.float64) / 255.0


def _save(arr: np.ndarray, path: Path, input_path: Path) -> None:
    if path.resolve() == input_path.resolve():
        raise ValueError(f"输出路径 {path} 与输入文件相同，已拒绝覆盖原图")
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(to_uint8(arr)).save(path)


def process(config_path: str | Path) -> ProcessResult:
    """按配置处理一张扫描件，返回输出路径与告警。"""
    # 先读图拿尺寸，再加载配置（矩形裁剪到图内）
    probe = Image.open(_resolve_input(config_path))
    cfg = load_config(config_path, image_size=probe.size)
    probe.close()

    arr, mode = load_image(cfg.input_path)
    h, w = arr.shape[:2]
    result = ProcessResult()

    input_hash = hashlib.sha256(cfg.input_path.read_bytes()).hexdigest()

    tile = int(cfg.option("tile_size"))
    feather = float(cfg.option("feather"))

    # 1) 保护区不参与背景估计
    any_region = np.zeros((h, w), dtype=bool)
    for r in cfg.protected:
        any_region |= rect_mask((h, w), r.rect)

    # 2) 背景照明面 + 参考白（网格保留用于过暗判定）
    pct = float(cfg.option("background_percentile"))
    background = estimate_background(arr, any_region, tile, pct)
    grid = background_grid(arr, any_region, tile, pct)
    white, warn = blank_reference(arr, cfg.blank_samples, any_region, pct)
    result.warnings.extend(warn)

    # 3) 乘法增益校正（不是统一减亮度：增益随局部背景逐像素变化）
    corrected, gain_clamped = apply_gain(
        arr, background, white, float(cfg.option("gain_min")), float(cfg.option("gain_max"))
    )

    # 4) 清稿：淡线区用更温和的膝点
    fmask = faint_mask(cfg.protected, (h, w), feather)
    t_map = (
        float(cfg.option("clean_threshold")) * (1 - fmask)
        + float(cfg.option("faint_clean_threshold")) * fmask
    )
    clean = clean_plate(corrected, t_map)

    # 5) keep 区域（图章/照片）原样混合回两种输出
    corrected = composite_keeps(corrected, arr, cfg.protected, feather)
    clean = composite_keeps(clean, arr, cfg.protected, feather)

    # 6) 未确信区域
    grid_lum = _luminance(grid) if grid.ndim == 3 else grid
    white_lum = float(_luminance(white.reshape(1, 1, -1))[0, 0]) if white.size > 1 else float(white[0])
    dark_no_ref = dark_without_reference(
        grid_lum, white_lum, cfg.blank_samples, (h, w),
        float(cfg.option("dark_factor")), int(cfg.option("reference_radius")), tile,
    )
    overlap = overlap_mask(cfg.protected, (h, w))
    uncertain = build_uncertain_map((h, w), dark_no_ref, gain_clamped, overlap)

    if dark_no_ref.any():
        result.warnings.append(
            f"发现过暗且缺少空白依据的区域（{int(dark_no_ref.sum())} 像素），"
            "见未确信区域图中的红色块，请补充空白采样区或人工核对"
        )
    if gain_clamped.any():
        result.warnings.append(
            f"部分区域校正增益触及上限 gain_max={cfg.option('gain_max')}，"
            "见未确信区域图中的橙色块"
        )

    # 7) 输出（文件名固定加后缀；_save 会拒绝与输入同路径）
    stem = cfg.input_path.stem
    out = cfg.output_dir
    ext = ".png"
    outputs = {
        "corrected": out / f"{stem}_corrected{ext}",
        "clean": out / f"{stem}_clean{ext}",
        "uncertain": out / f"{stem}_uncertain{ext}",
    }
    _save(corrected, outputs["corrected"], cfg.input_path)
    _save(clean, outputs["clean"], cfg.input_path)
    _save(uncertain, outputs["uncertain"], cfg.input_path)

    if cfg.option("contact_sheet"):
        panels = [("original", arr if arr.ndim == 3 else np.stack([arr] * 3, -1))]
        for title, a in [("corrected", corrected), ("clean", clean)]:
            panels.append((title, a if a.ndim == 3 else np.stack([a] * 3, -1)))
        panels.append(("uncertain", uncertain))
        sheet = make_contact_sheet(panels)
        outputs["contact"] = out / f"{stem}_contact{ext}"
        _save(sheet, outputs["contact"], cfg.input_path)

    # 8) 报告
    report = {
        "input": str(cfg.input_path),
        "input_sha256": input_hash,
        "mode": mode,
        "size": [w, h],
        "reference_white": [round(float(v), 4) for v in np.atleast_1d(white)],
        "protected": [
            {"name": r.name, "type": r.type, "rect": list(r.rect), "priority": r.priority}
            for r in cfg.protected
        ],
        "blank_samples": [
            {"name": n, "rect": list(rect)} for n, rect in cfg.blank_samples
        ],
        "uncertain": {
            "dark_no_reference_pixels": int(dark_no_ref.sum()),
            "gain_clamped_pixels": int(gain_clamped.sum()),
            "overlap_pixels": int(overlap.sum()),
            "legend": {
                "red": "过暗且缺少空白依据",
                "orange": "校正增益触及上限",
                "purple": "保护区重叠",
            },
        },
        "warnings": result.warnings,
        "outputs": {k: str(v) for k, v in outputs.items()},
    }
    report_path = out / f"{stem}_report.json"
    if report_path.resolve() == cfg.input_path.resolve():
        raise ValueError("报告路径与输入文件相同")
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    # 原图完整性校验：处理结束后重新计算哈希
    if hashlib.sha256(cfg.input_path.read_bytes()).hexdigest() != input_hash:
        raise RuntimeError("处理过程中原图被修改，这不应发生")

    result.outputs = outputs
    result.report = report
    result.report_path = report_path
    return result


def _resolve_input(config_path) -> Path:
    data = json.loads(Path(config_path).read_text(encoding="utf-8"))
    p = Path(data["input"])
    if not p.is_absolute():
        p = Path(config_path).resolve().parent / p
    return p
