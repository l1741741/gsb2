"""像素/矩形探针、机器可读报告与 PNG 导出。

报告里的 RGB 与 PNG 像素严格同源：都来自 color.convert_yuv_to_rgb
返回的 rgb_uint8（同一取整结果），不经过任何第二套实现。
"""

from __future__ import annotations

import json
import shutil
import subprocess
from dataclasses import dataclass

import numpy as np

from .chroma import normalize_chroma_location
from .color import (
    MATRIX_BT601,
    MATRIX_BT709,
    MATRIX_LABELS,
    RANGE_FULL,
    RANGE_LABELS,
    RANGE_LIMITED,
    clipping_stats,
    convert_yuv_to_rgb,
)

# 四宫格固定显示顺序
PANEL_ORDER = [
    (MATRIX_BT709, RANGE_LIMITED),
    (MATRIX_BT709, RANGE_FULL),
    (MATRIX_BT601, RANGE_LIMITED),
    (MATRIX_BT601, RANGE_FULL),
]
PANEL_NAMES = {
    (MATRIX_BT709, RANGE_LIMITED): "709_limited",
    (MATRIX_BT709, RANGE_FULL): "709_full",
    (MATRIX_BT601, RANGE_LIMITED): "601_limited",
    (MATRIX_BT601, RANGE_FULL): "601_full",
}


class ProbeSpecError(ValueError):
    pass


@dataclass
class Probe:
    kind: str            # "pixel" | "rect"
    coords: tuple        # (x,y) 或 (x0,y0,x1,y1)，含端点


def parse_probe(text: str) -> Probe:
    parts = [p.strip() for p in text.split(",")]
    try:
        vals = [int(p) for p in parts]
    except ValueError as exc:
        raise ProbeSpecError(f"探针坐标必须是整数: {text!r}") from exc
    if len(vals) == 2:
        return Probe("pixel", (vals[0], vals[1]))
    if len(vals) == 4:
        x0, y0, x1, y1 = vals
        if x1 < x0 or y1 < y0:
            raise ProbeSpecError(f"矩形右下角必须不小于左上角: {text!r}")
        return Probe("rect", (x0, y0, x1, y1))
    raise ProbeSpecError(
        f"探针格式应为 x,y 或 x0,y0,x1,y1，收到 {text!r}"
    )


def validate_probe(probe: Probe, width: int, height: int) -> None:
    if probe.kind == "pixel":
        x, y = probe.coords
        if not (0 <= x < width and 0 <= y < height):
            raise ProbeSpecError(
                f"探针坐标 ({x},{y}) 超出画面 {width}x{height}，"
                f"合法范围 x:0..{width - 1}, y:0..{height - 1}"
            )
    else:
        x0, y0, x1, y1 = probe.coords
        if not (0 <= x0 <= x1 < width and 0 <= y0 <= y1 < height):
            raise ProbeSpecError(
                f"矩形 {probe.coords} 超出画面 {width}x{height}，"
                f"合法范围 x:0..{width - 1}, y:0..{height - 1}"
            )


def build_all_interpretations(y, cb_up, cr_up):
    """对同一份解码画面跑四套解释，返回 {(matrix, range): 结果字典}。"""
    out = {}
    for matrix, sample_range in PANEL_ORDER:
        rgb_u8, rgb_f = convert_yuv_to_rgb(
            y, cb_up, cr_up, matrix, sample_range
        )
        out[(matrix, sample_range)] = {
            "rgb_uint8": rgb_u8,
            "rgb_float": rgb_f,
            "clipping": clipping_stats(rgb_f),
        }
    return out


def _chroma_source_info(x: int, y: int, cb, cr, location: str) -> dict:
    """说明某亮度像素实际取到的色度样本，方便核对边缘对齐。"""
    ch, cw = cb.shape
    loc = normalize_chroma_location(location) or "left"
    cx, cy = x // 2, y // 2
    info = {
        "chroma_location": location,
        "chroma_sample_index": [cx, cy],
        "cb_source": int(cb[cy, cx]),
        "cr_source": int(cr[cy, cx]),
        "on_shared_chroma_edge": (x % 2 == 0) or (y % 2 == 0),
    }
    if loc == "center":
        # 记录双线性参与的邻居与权重
        nb = []
        for yy in (cy - (1 if y % 2 == 0 else 0),
                   cy + (0 if y % 2 == 0 else 1)):
            for xx in (cx - (1 if x % 2 == 0 else 0),
                       cx + (0 if x % 2 == 0 else 1)):
                if 0 <= yy < cb.shape[0] and 0 <= xx < cb.shape[1]:
                    nb.append([xx, yy])
        info["bilinear_neighbors"] = nb
    return info


def probe_readings(probe: Probe, y, cb, cr, cb_up, cr_up,
                   interpretations: dict, location: str) -> dict:
    """输出转换前 YUV 读数 + 四套解释的 RGB + 截断统计。"""
    if probe.kind == "pixel":
        x, yy0 = probe.coords
        pre = {
            "type": "pixel",
            "x": x, "y": yy0,
            "Y": int(y[yy0, x]),
            "Cb_upsampled": int(cb_up[yy0, x]),
            "Cr_upsampled": int(cr_up[yy0, x]),
            "chroma": _chroma_source_info(x, yy0, cb, cr, location),
        }
        post = {}
        for key, res in interpretations.items():
            px = res["rgb_uint8"][yy0, x]
            fl = res["rgb_float"][yy0, x]
            post[PANEL_NAMES[key]] = {
                "label": f"{MATRIX_LABELS[key[0]]} / {RANGE_LABELS[key[1]]}",
                "rgb_uint8": [int(v) for v in px],
                "rgb_float_pre_clip": [round(float(v), 3) for v in fl],
                "clipped_channels": [
                    name for name, v in zip(("R", "G", "B"), fl)
                    if v < 0 or v > 255
                ],
            }
        pre["interpretations"] = post
        return pre

    x0, y0, x1, y1 = probe.coords
    region_y = y[y0:y1 + 1, x0:x1 + 1]
    region_cb = cb_up[y0:y1 + 1, x0:x1 + 1]
    region_cr = cr_up[y0:y1 + 1, x0:x1 + 1]

    def stats_u8(a):
        return {
            "min": int(a.min()), "max": int(a.max()),
            "mean": round(float(a.mean()), 3),
        }

    pre = {
        "type": "rect",
        "rect": [x0, y0, x1, y1],
        "width": x1 - x0 + 1, "height": y1 - y0 + 1,
        "Y": stats_u8(region_y),
        "Cb_upsampled": stats_u8(region_cb),
        "Cr_upsampled": stats_u8(region_cr),
    }
    post = {}
    for key, res in interpretations.items():
        sub_u8 = res["rgb_uint8"][y0:y1 + 1, x0:x1 + 1]
        sub_f = res["rgb_float"][y0:y1 + 1, x0:x1 + 1]
        low = int(np.count_nonzero(sub_f < 0))
        high = int(np.count_nonzero(sub_f > 255))
        post[PANEL_NAMES[key]] = {
            "label": f"{MATRIX_LABELS[key[0]]} / {RANGE_LABELS[key[1]]}",
            "rgb_uint8_min": [int(v) for v in sub_u8.reshape(-1, 3).min(axis=0)],
            "rgb_uint8_max": [int(v) for v in sub_u8.reshape(-1, 3).max(axis=0)],
            "rgb_uint8_mean": [
                round(float(v), 3) for v in sub_u8.reshape(-1, 3).mean(axis=0)
            ],
            "components_clipped": low + high,
            "components_below_0": low,
            "components_above_255": high,
            "pixels_any_clipped": int(
                np.count_nonzero(((sub_f < 0) | (sub_f > 255)).any(axis=2))
            ),
        }
    pre["interpretations"] = post
    return pre


# ---------------------------------------------------------------------------
# PNG 导出（ffmpeg rawvideo -> png；四宫格在 numpy 里拼版，单格不缩放）
# ---------------------------------------------------------------------------

def _ffmpeg_available(encoder: str = "png") -> bool:
    if shutil.which("ffmpeg") is None:
        return False
    proc = subprocess.run(
        ["ffmpeg", "-hide_banner", "-encoders"],
        capture_output=True, text=True,
    )
    return f" {encoder} " in proc.stdout


def _write_png(rgb: np.ndarray, out_path: str) -> None:
    """把 (H,W,3) uint8 数组无损写成 PNG，尺寸与数组完全一致，不缩放。"""
    if not _ffmpeg_available():
        raise RuntimeError("本机找不到 ffmpeg 或其 png 编码器，无法导出 PNG")
    h, w = rgb.shape[:2]
    cmd = [
        "ffmpeg", "-v", "error", "-y",
        "-f", "rawvideo", "-pixel_format", "rgb24",
        "-video_size", f"{w}x{h}", "-framerate", "1", "-i", "-",
        "-frames:v", "1", "-compression_level", "6",
        out_path,
    ]
    proc = subprocess.run(cmd, input=rgb.tobytes(), capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(
            "PNG 编码失败: "
            + proc.stderr.decode("utf-8", "replace")[-1000:]
        )


from .font5x7 import draw_text


def _panel_caption(key: tuple, canonical: bool) -> str:
    matrix, sample_range = key
    tag = PANEL_NAMES[key]
    if canonical:
        tag += " [CANONICAL]"
    return tag


def compose_montage(panels: dict, frame_index: int, source_name: str,
                    canonical_key: tuple | None, banner_h: int = 70,
                    gap: int = 6, margin: int = 10,
                    caption_h: int = 16) -> np.ndarray:
    """2x2 拼版，文字用内嵌点阵字体绘制。返回数组交给 ffmpeg 编码。"""
    any_rgb = next(iter(panels.values()))
    h, w = any_rgb.shape[:2]
    grid_w = 2 * w + gap + 2 * margin
    grid_h = (banner_h + 2 * (h + caption_h) + gap + 2 * margin)
    canvas = np.full((grid_h, grid_w, 3), 32, dtype=np.uint8)

    draw_text(canvas, f"frame {frame_index}  src: {source_name}"[:92],
              margin, 8, color=(255, 210, 90), scale=2)
    draw_text(canvas,
              "same decoded YUV frame - 4 interpretations "
              "(device color management ignored)",
              margin, 32, color=(170, 170, 170), scale=1)
    draw_text(canvas,
              "labels: BT.601/709 x limited(16-235)/full(0-255)",
              margin, 48, color=(170, 170, 170), scale=1)

    positions = [
        (margin, margin + banner_h),
        (margin + w + gap, margin + banner_h),
        (margin, margin + banner_h + h + caption_h + gap),
        (margin + w + gap,
         margin + banner_h + h + caption_h + gap),
    ]
    for (px, py), key in zip(positions, PANEL_ORDER):
        canvas[py:py + h, px:px + w] = panels[key]
        caption = _panel_caption(
            key, canonical_key is not None and key == canonical_key
        )
        color = (90, 255, 120) if caption.endswith("[CANONICAL]") \
            else (220, 220, 220)
        draw_text(canvas, caption, px, py + h + 3, color=color, scale=2)
    return canvas


def write_outputs(interpretations: dict, out_dir: str, base: str,
                  canonical_key: tuple | None, export_singles: bool,
                  frame_index: int, source_name: str) -> dict:
    import os

    os.makedirs(out_dir, exist_ok=True)
    panels = {k: v["rgb_uint8"] for k, v in interpretations.items()}
    paths = {"singles": {}}

    montage = compose_montage(
        panels, frame_index=frame_index, source_name=source_name,
        canonical_key=canonical_key,
    )
    montage_path = os.path.join(out_dir, f"{base}_montage.png")
    _write_png(montage, montage_path)
    paths["montage"] = montage_path

    if export_singles:
        for key, rgb in panels.items():
            p = os.path.join(out_dir, f"{base}_{PANEL_NAMES[key]}.png")
            _write_png(rgb, p)
            paths["singles"][PANEL_NAMES[key]] = p
    return paths


def write_report(report: dict, out_path: str) -> None:
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(report, fh, ensure_ascii=False, indent=2, sort_keys=False)
        fh.write("\n")
