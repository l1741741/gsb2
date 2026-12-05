"""把 PNG 解码、LUT 串接、精度保留、末端量化与探针核对串成一条流水线。"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from . import DEFAULT_OOR_MODE, __version__
from .colorconv import code_to_norm, norm_to_code
from .interp import SampleTrace, chain_apply, sample_pixel
from .lut import LUT3D, load_lut
from .pngcodec import (
    COLOR_TYPE_RGBA,
    PNGImage,
    alpha_normalized,
    image_to_normalized_rgb,
    read_png,
    write_png,
)


@dataclass
class PointProbe:
    x: int
    y: int
    input_codes: Tuple[int, ...]          # 输入 PNG 原始码值（含 alpha）
    input_depth: int
    traces: List[Dict[str, Any]] = field(default_factory=list)  # 每一张表的轨迹
    final_rgb_codes: Tuple[int, int, int] = (0, 0, 0)
    final_alpha_code: Optional[int] = None
    out_depth: int = 16

    def to_dict(self) -> Dict[str, Any]:
        return {
            "x": self.x,
            "y": self.y,
            "input_depth": self.input_depth,
            "input_codes": list(self.input_codes),
            "stages": self.traces,
            "output_depth": self.out_depth,
            "output_rgb_codes": list(self.final_rgb_codes),
            "output_alpha_code": self.final_alpha_code,
        }


@dataclass
class ProofResult:
    src: PNGImage
    luts: List[LUT3D]
    mode: str
    out_depth: int
    out_color_type: int
    out_pixels: List[int]
    final_rgb_float: List[float]
    stage_stats: List[Dict[str, Any]]
    probes: List[PointProbe]
    output_path: Optional[Path] = None

    def report(self) -> Dict[str, Any]:
        return {
            "tool": "lutproof",
            "version": __version__,
            "color_space_convention": (
                "PNG 通道按 sRGB 编码码值归一化（8bit /255，16bit /65535）；"
                "LUT 格坐标与输出处于同一归一化编码域（DOMAIN 默认 0..1）；"
                "插值与串接全程 float64，仅在输出 PNG 时按 output_depth 四舍五入量化；"
                "alpha 直通（同深度原样保留），不做 gamma/线性转换。"
            ),
            "input": {
                "path": self.src.source,
                "width": self.src.width,
                "height": self.src.height,
                "bit_depth": self.src.bit_depth,
                "color_type": self.src.color_type,
                "channels": self.src.channels,
                "profile": _jsonable(self.src.profile),
            },
            "chain_order": [
                {
                    "path": lut.source,
                    "title": lut.title,
                    "size": lut.size,
                    "domain_min": list(lut.domain_min),
                    "domain_max": list(lut.domain_max),
                }
                for lut in self.luts
            ],
            "oor_mode": self.mode,
            "output": {
                "path": str(self.output_path) if self.output_path else None,
                "bit_depth": self.out_depth,
                "color_type": self.out_color_type,
                "channels": 4 if self.out_color_type == COLOR_TYPE_RGBA else 3,
            },
            "stage_stats": self.stage_stats,
            "probes": [p.to_dict() for p in self.probes],
        }

    def write_report(self, path: str | Path) -> Path:
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            json.dumps(self.report(), ensure_ascii=False, indent=2), encoding="utf-8"
        )
        return path


def _jsonable(obj: Any) -> Any:
    if isinstance(obj, dict):
        return {str(k): _jsonable(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_jsonable(v) for v in obj]
    if isinstance(obj, (str, int, float, bool)) or obj is None:
        return obj
    return str(obj)


def load_chain(lut_paths: Sequence[str | Path]) -> List[LUT3D]:
    if not lut_paths:
        raise ValueError("至少需要一张 LUT（可用内置 identity.cube）")
    return [load_lut(p) for p in lut_paths]


def default_out_depth(src: PNGImage, out_depth: Optional[int]) -> int:
    return out_depth if out_depth is not None else src.bit_depth


def build_output_pixels(
    src: PNGImage,
    final_rgb_float: Sequence[float],
    out_depth: int,
) -> Tuple[int, List[int]]:
    """把末端 float RGB 量化并与 alpha 组装成输出 PNG 的交织码值。

    返回 (color_type, pixels)。alpha 在同深度时原样复制输入码值，保证
    “保留原有透明度”是逐码值的；跨深度时按归一化 alpha 重新量化。
    """
    if out_depth not in (8, 16):
        raise ValueError(f"输出位深只能是 8 或 16，收到 {out_depth}")
    color_type = src.color_type
    n = src.width * src.height
    pixels: List[int] = []
    if color_type == 2:  # RGB
        for i in range(n):
            pixels.append(norm_to_code(final_rgb_float[3 * i], out_depth))
            pixels.append(norm_to_code(final_rgb_float[3 * i + 1], out_depth))
            pixels.append(norm_to_code(final_rgb_float[3 * i + 2], out_depth))
    else:  # RGBA
        alpha_norm = alpha_normalized(src) or [1.0] * n
        for i in range(n):
            pixels.append(norm_to_code(final_rgb_float[3 * i], out_depth))
            pixels.append(norm_to_code(final_rgb_float[3 * i + 1], out_depth))
            pixels.append(norm_to_code(final_rgb_float[3 * i + 2], out_depth))
            a_code = src.pixels[(i) * 4 + 3]
            if out_depth == src.bit_depth:
                pixels.append(a_code)  # 逐码值保留
            else:
                pixels.append(norm_to_code(alpha_norm[i], out_depth))
    return color_type, pixels


def probe_image_point(
    img: PNGImage,
    luts: Sequence[LUT3D],
    x: int,
    y: int,
    mode: str = DEFAULT_OOR_MODE,
    out_depth: Optional[int] = None,
) -> PointProbe:
    """核对单个像素：原值 -> 每表格位置/插值 -> 输出值。"""
    if not (0 <= x < img.width and 0 <= y < img.height):
        raise IndexError(f"像素坐标 ({x},{y}) 越界（图像 {img.width}x{img.height}）")
    out_depth = default_out_depth(img, out_depth)
    codes = img.pixel(x, y)
    c = img.channels
    r0 = code_to_norm(codes[0], img.bit_depth)
    g0 = code_to_norm(codes[1], img.bit_depth)
    b0 = code_to_norm(codes[2], img.bit_depth)

    traces: List[Dict[str, Any]] = []
    cur = (r0, g0, b0)
    for lut in luts:
        tr: SampleTrace = sample_pixel(cur[0], cur[1], cur[2], lut, mode=mode)
        traces.append(_trace_dict(lut, tr))
        cur = tr.value_out

    final_rgb = (
        norm_to_code(cur[0], out_depth),
        norm_to_code(cur[1], out_depth),
        norm_to_code(cur[2], out_depth),
    )
    alpha_code = None
    if c == 4:
        a_in = codes[3]
        if out_depth == img.bit_depth:
            alpha_code = a_in
        else:
            alpha_code = norm_to_code(code_to_norm(a_in, img.bit_depth), out_depth)

    return PointProbe(
        x=x,
        y=y,
        input_codes=codes,
        input_depth=img.bit_depth,
        traces=traces,
        final_rgb_codes=final_rgb,
        final_alpha_code=alpha_code,
        out_depth=out_depth,
    )


def _trace_dict(lut: LUT3D, tr: SampleTrace) -> Dict[str, Any]:
    def coord(c) -> Dict[str, Any]:
        return {
            "channel": c.channel,
            "value_in": c.value_in,
            "lattice_u_raw": c.u_raw,
            "oor_side": c.oor_side,
            "lattice_u_used": c.u_used,
            "lower_index": c.lower,
            "frac_to_upper": c.frac,
        }

    return {
        "lut": {"title": lut.title, "source": lut.source, "size": lut.size},
        "mode": tr.mode,
        "value_in": list(tr.value_in),
        "value_out_float": list(tr.value_out),
        "oor_pixel": tr.oor_pixel,
        "grid_lower_indices": list(tr.cell[0]),
        "interp_weights": list(tr.cell[1]),
        "coordinates": [coord(c) for c in tr.coords],
        "corner_node_outputs": [list(v) for v in tr.corners],
    }


def process_image(
    img: PNGImage,
    luts: Sequence[LUT3D],
    mode: str = DEFAULT_OOR_MODE,
    out_depth: Optional[int] = None,
    probe_coords: Optional[Sequence[Tuple[int, int]]] = None,
) -> ProofResult:
    """完整流水线（不落盘）。"""
    if not luts:
        raise ValueError("至少需要一张 LUT")
    out_depth = default_out_depth(img, out_depth)
    rgb_in = image_to_normalized_rgb(img)
    rgb_out, stage_stats = chain_apply(rgb_in, luts, mode=mode)
    color_type, out_pixels = build_output_pixels(img, rgb_out, out_depth)

    probes: List[PointProbe] = []
    for xy in probe_coords or []:
        probes.append(probe_image_point(img, luts, xy[0], xy[1], mode, out_depth))

    return ProofResult(
        src=img,
        luts=list(luts),
        mode=mode,
        out_depth=out_depth,
        out_color_type=color_type,
        out_pixels=out_pixels,
        final_rgb_float=rgb_out,
        stage_stats=stage_stats,
        probes=probes,
    )


def run_apply(
    input_path: str | Path,
    lut_paths: Sequence[str | Path],
    output_path: str | Path,
    *,
    mode: str = DEFAULT_OOR_MODE,
    out_depth: Optional[int] = None,
    probe_coords: Optional[Sequence[Tuple[int, int]]] = None,
    report_path: Optional[str | Path] = None,
) -> ProofResult:
    img = read_png(input_path)
    luts = load_chain(lut_paths)
    result = process_image(img, luts, mode=mode, out_depth=out_depth,
                            probe_coords=probe_coords)
    output_path = Path(output_path)
    write_png(
        output_path,
        img.width,
        img.height,
        result.out_depth,
        result.out_color_type,
        result.out_pixels,
    )
    result.output_path = output_path
    if report_path is not None:
        result.write_report(report_path)
    return result
