"""Three-panel comparison preview: original / repaired / amplified difference.

The preview is an 8-bit RGB PNG for visual checking only; the 16-bit result is
written separately by ``write_png16``. Marker convention:

* green square : repaired defect
* red square   : unrepaired defect (original value retained)
* yellow square: coordinate outside the crop

Panel text is ASCII on purpose: PIL's bundled bitmap font has no CJK glyphs.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

from .bayer import PHASE_CHARS
from .repair import RepairRecord

PANEL_W = 320
GAP = 12
MARGIN = 10
LEGEND_H = 46
SWATCH = 26

COLOR_REPAIRED = (0, 220, 0)
COLOR_UNPROCESSED = (235, 40, 40)
COLOR_OUT = (240, 200, 0)
PHASE_DRAW = {
    "R": (220, 60, 60),
    "G": (60, 200, 60),
    "B": (70, 90, 230),
}


def _normalize_8bit(image: np.ndarray) -> np.ndarray:
    """Normalize by the dtype's full scale so near-saturation stays visible."""
    max_value = float(np.iinfo(image.dtype).max)
    return np.clip(image.astype(np.float64) * (255.0 / max_value), 0, 255).astype(
        np.uint8
    )


def _gray_panel(image8: np.ndarray, target_w: int) -> Image.Image:
    h, w = image8.shape
    scale = max(1, target_w // w)
    return Image.fromarray(image8, mode="L").resize(
        (w * scale, h * scale), Image.Resampling.NEAREST
    )


def _diff_panel(before: np.ndarray, after: np.ndarray, target_w: int) -> Image.Image:
    """|after-before| amplified 8x, warm-tinted where anything changed."""
    diff = np.abs(after.astype(np.int32) - before.astype(np.int32)).astype(np.uint16)
    amp = np.clip(diff.astype(np.int64) * 8, 0, 65535).astype(np.uint16)
    base = _normalize_8bit(amp)
    panel = _gray_panel(base, target_w).convert("RGB")
    nz_big = Image.fromarray((base > 0).astype(np.uint8) * 255, mode="L").resize(
        panel.size, Image.Resampling.NEAREST
    )
    arr = np.array(panel)
    mask = np.array(nz_big) > 0
    gray = arr[mask][:, 0].astype(int)
    arr[mask] = np.stack(
        [
            np.full(mask.sum(), 255, dtype=np.uint8),
            np.clip(gray // 2 + 60, 0, 255).astype(np.uint8),
            np.clip(gray // 4, 0, 255).astype(np.uint8),
        ],
        axis=1,
    )
    return Image.fromarray(arr, mode="RGB")


def build_preview(
    before: np.ndarray,
    after: np.ndarray,
    records: list[RepairRecord],
    pattern: str,
    crop_origin: tuple[int, int],
) -> Image.Image:
    """Build the three-panel comparison image."""
    h, w = before.shape
    scale = max(1, PANEL_W // w)
    p0 = _gray_panel(_normalize_8bit(before), PANEL_W).convert("RGB")
    p1 = _gray_panel(_normalize_8bit(after), PANEL_W).convert("RGB")
    p2 = _diff_panel(before, after, PANEL_W)
    panel_h = p0.height

    titles = [
        "1) input crop",
        "2) repaired (16-bit saved separately)",
        "3) |delta| x8 (warm = changed)",
    ]
    title_h = 20
    total_w = MARGIN * 2 + p0.width * 3 + GAP * 2
    total_h = MARGIN + title_h + panel_h + LEGEND_H + MARGIN
    canvas = Image.new("RGB", (total_w, total_h), (24, 24, 28))
    draw = ImageDraw.Draw(canvas)

    for i, (panel, title) in enumerate(zip((p0, p1, p2), titles)):
        x0 = MARGIN + i * (p0.width + GAP)
        draw.text((x0, MARGIN), title, fill=(220, 220, 220))
        canvas.paste(panel, (x0, MARGIN + title_h))

    # Overlay defect markers at identical positions in every panel.
    for rec in records:
        if rec.status == "out_of_crop":
            continue
        x, y = rec.crop_col * scale, rec.crop_row * scale
        color = COLOR_REPAIRED if rec.status == "repaired" else COLOR_UNPROCESSED
        for i in range(3):
            x0 = MARGIN + i * (p0.width + GAP)
            draw.rectangle(
                [
                    x0 + x,
                    MARGIN + title_h + y,
                    x0 + x + scale - 1,
                    MARGIN + title_h + y + scale - 1,
                ],
                outline=color,
            )

    # 2x2 Bayer phase swatch for the actual crop origin (parity aware).
    block = PHASE_CHARS[pattern]
    ox, oy = MARGIN, MARGIN + title_h + panel_h + 8
    draw.text(
        (ox, oy - 2),
        f"sensor origin=({crop_origin[0]},{crop_origin[1]})  "
        f"pattern={pattern}  crop size={w}x{h}",
        fill=(220, 220, 220),
    )
    bx, by = ox, oy + 14
    for rr in range(2):
        for cc in range(2):
            ch = block[(crop_origin[0] + rr) % 2][(crop_origin[1] + cc) % 2]
            x0, y0 = bx + cc * SWATCH, by + rr * SWATCH
            draw.rectangle(
                [x0, y0, x0 + SWATCH - 2, y0 + SWATCH - 2], fill=PHASE_DRAW[ch]
            )
            draw.text((x0 + 8, y0 + 6), ch, fill=(0, 0, 0))

    # Legend.
    lx = bx + 2 * SWATCH + 18
    legend = [
        (COLOR_REPAIRED, "repaired (same-color directional interpolation)"),
        (COLOR_UNPROCESSED, "retained: insufficient refs / no safe axis across edge"),
        (COLOR_OUT, "coordinate outside crop (reported as out_of_crop)"),
    ]
    for i, (color, text) in enumerate(legend):
        y0 = by + i * 14
        draw.rectangle([lx, y0, lx + 10, y0 + 10], outline=color, width=2)
        draw.text((lx + 16, y0 - 1), text, fill=(220, 220, 220))

    return canvas


def save_preview(path: str | Path, image: Image.Image) -> None:
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    image.save(path, format="PNG")
