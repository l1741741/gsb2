"""单块选区的完整测量流程。"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from .config import MeasurementConfig
from .esf import ESF, build_esf
from .geometry import EdgeFit, extract_patch, fit_edge, signed_distances
from .io import ROI, GrayImage
from .mtf import MTFResult, compute_mtf
from .quality import QualityResult, check_quality


@dataclass
class RegionResult:
    roi: ROI
    measurable: bool
    reasons: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    fit: EdgeFit | None = None
    quality: QualityResult | None = None
    esf: ESF | None = None
    mtf: MTFResult | None = None
    pixel_distances: np.ndarray | None = None   # 仅在 keep_pixels=True 时保留
    pixel_values: np.ndarray | None = None

    def to_summary_dict(self) -> dict:
        d = {
            "id": self.roi.id,
            "note": self.roi.note,
            "x": self.roi.x, "y": self.roi.y,
            "width": self.roi.width, "height": self.roi.height,
            "measurable": self.measurable,
            "reasons": "; ".join(self.reasons),
            "warnings": "; ".join(self.warnings),
        }
        if self.fit is not None:
            d.update({
                "orientation": self.fit.orientation,
                "angle_deg": round(self.fit.angle_deg, 4),
                "fit_slope": round(self.fit.slope, 6),
                "fit_intercept": round(self.fit.intercept, 4),
                "fit_r2": round(self.fit.r2, 5),
                "edge_length_px": round(self.fit.edge_length_px, 2),
                "line_used_fraction": round(self.fit.used_fraction, 3),
            })
        if self.quality is not None and self.quality.dark is not None:
            q = self.quality
            d.update({
                "polarity": (self.mtf.polarity if self.mtf else ""),
                "contrast": round(q.contrast, 5),
                "dark_n": q.dark.n_pixels,
                "dark_median": round(q.dark.median, 5),
                "dark_mean": round(q.dark.mean, 5),
                "dark_std": round(q.dark.std, 5),
                "dark_saturated_fraction": round(q.dark.saturated_fraction, 5),
                "light_n": q.light.n_pixels,
                "light_median": round(q.light.median, 5),
                "light_mean": round(q.light.mean, 5),
                "light_std": round(q.light.std, 5),
                "light_saturated_fraction": round(q.light.saturated_fraction, 5),
            })
        if self.esf is not None:
            d.update({
                "esf_valid_range_px": f"[{self.esf.valid_range_px[0]:.3f},"
                                      f" {self.esf.valid_range_px[1]:.3f}]",
                "esf_valid_bins": self.esf.n_valid_bins,
            })
        if self.mtf is not None:
            m = self.mtf
            d.update({
                "usable_frequency_max_cpp": round(m.usable_frequency_cpp, 5),
                "mtf50_cpp": ("" if m.mtf50_cpp is None
                              else round(m.mtf50_cpp, 5)),
                "mtf50_status": m.mtf50_status,
                "mtf_at_nyquist": round(m.mtf_at_nyquist, 5),
                "fft_bins": m.n_padded_bins,
            })
        return d


def analyze_region(image: GrayImage, roi: ROI, cfg: MeasurementConfig,
                   keep_pixels: bool = False) -> RegionResult:
    result = RegionResult(roi=roi, measurable=False)
    try:
        patch = extract_patch(image.norm, roi, cfg)
        fit = fit_edge(patch, cfg)
        distances = signed_distances(patch, fit)
        quality = check_quality(patch, distances, cfg)
        result.fit = fit
        result.quality = quality

        # 几何/质量类失败直接判不可测, 但仍保留已算出的信息供复查。
        if quality.reasons:
            result.reasons.extend(quality.reasons)
            return result

        esf = build_esf(patch, distances, cfg)
        mtf = compute_mtf(esf, cfg)
        result.esf = esf
        result.mtf = mtf

        if fit.used_fraction < 0.9:
            result.warnings.append(
                f"仅有 {fit.used_fraction:.0%} 的采样线参与边拟合, "
                "边可能未完全贯穿选框")
        if mtf.mtf50_status != "ok":
            result.warnings.append(
                "可用频率范围内 MTF 未降到 50%, MTF50 保留为未达到状态")
        result.measurable = True
        if keep_pixels:
            result.pixel_distances = distances
            result.pixel_values = patch
        return result
    except Exception as exc:  # 任何阶段失败都落为不可测并写明原因
        result.reasons.append(f"{type(exc).__name__}: {exc}")
        return result
