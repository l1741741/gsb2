"""校样产物的图像/图表渲染。

所有放大图都用 NEAREST 上采样, 保证“图中每个小方块对应解码后的
一个像素”; 网格线只画在像素块边界上。差异图的 Y/Cb/Cr 以及全部
链共用同一个对称量程 R(由 runner 取作业内全局最大误差)。
"""

from __future__ import annotations

import csv
import html
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Sequence

import numpy as np
from PIL import Image, ImageDraw, ImageFont

from .color import diverging_map

_FONT_CANDIDATES = [
    "/System/Library/Fonts/Menlo.ttc",
    "/System/Library/Fonts/SFNSMono.ttf",
    "/System/Library/Fonts/Helvetica.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
]
_font_cache: dict[int, ImageFont.FreeTypeFont | ImageFont.ImageFont] = {}


def label_font(size: int = 13):
    if size in _font_cache:
        return _font_cache[size]
    for p in _FONT_CANDIDATES:
        if Path(p).exists():
            try:
                f = ImageFont.truetype(p, size)
                _font_cache[size] = f
                return f
            except Exception:
                continue
    f = ImageFont.load_default()
    _font_cache[size] = f
    return f


def _text_size(draw: ImageDraw.ImageDraw, text: str, font) -> tuple[int, int]:
    box = draw.textbbox((0, 0), text, font=font)
    return box[2] - box[0], box[3] - box[1]


_MEASURE_DRAW = ImageDraw.Draw(Image.new("RGB", (8, 8)))


def wrap_text(text: str, font, max_width: int) -> list[str]:
    """按像素宽度对英文/ASCII 文本做换行(超长单词按字符硬拆)。"""
    lines: list[str] = []
    cur = ""

    def fits(s: str) -> bool:
        return _MEASURE_DRAW.textlength(s, font=font) <= max_width

    for word in str(text).split(" "):
        if not word:
            continue
        trial = word if not cur else cur + " " + word
        if fits(trial):
            cur = trial
            continue
        if cur:
            lines.append(cur)
            cur = ""
        while len(word) > 1 and not fits(word):
            cut = 1
            while cut < len(word) and fits(word[: cut + 1]):
                cut += 1
            lines.append(word[:cut])
            word = word[cut:]
        cur = word
    if cur:
        lines.append(cur)
    return lines or [""]


def _nearest(rgb: np.ndarray, scale: int) -> Image.Image:
    return Image.fromarray(np.ascontiguousarray(rgb), mode="RGB").resize(
        (rgb.shape[1] * scale, rgb.shape[0] * scale), Image.NEAREST
    )


def _grid_overlay(size_wh: tuple[int, int], scale: int, w: int, h: int, alpha: int = 80) -> Image.Image:
    """在最近邻放大图上叠像素边界网格; 网格线落在块边界, 不改变像素内容。"""
    pw, ph = size_wh
    overlay = Image.new("RGBA", (pw, ph), (0, 0, 0, 0))
    d = ImageDraw.Draw(overlay)
    for k in range(1, w):
        x = k * scale
        d.line([(x, 0), (x, ph - 1)], fill=(0, 0, 0, alpha), width=1)
    for k in range(1, h):
        y = k * scale
        d.line([(0, y), (pw - 1, y)], fill=(0, 0, 0, alpha), width=1)
    d.rectangle([0, 0, pw - 1, ph - 1], outline=(0, 0, 0, 210), width=2)
    return overlay


@dataclass
class ZoomCell:
    label: str
    detail: str
    rgb: np.ndarray


def render_zoom_sheet(
    out_path: str | Path,
    *,
    title: str,
    subtitle: str,
    rows: Sequence[Sequence[ZoomCell]],
) -> Path:
    """2(交付方式) x 4(原图 + 三种采样) 像素级放大对照图。"""
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    first = rows[0][0].rgb
    h, w = first.shape[:2]
    scale = max(6, min(22, 430 // max(w, h)))
    cw, ch = w * scale, h * scale

    f_title = label_font(20)
    f_sub = label_font(13)
    f_lab = label_font(14)
    f_det = label_font(12)

    P = 26
    LAB_H = 34
    GX = 24
    GY = 40
    ncols = len(rows[0])
    nrows = len(rows)

    width = P * 2 + ncols * cw + (ncols - 1) * GX
    sub_lines = wrap_text(subtitle, f_sub, width - 2 * P)
    title_lines = wrap_text(title, f_title, width - 2 * P)
    TITLE_H = 12 + len(title_lines) * 25 + 6 + len(sub_lines) * 18 + 10
    height = TITLE_H + nrows * (LAB_H + ch) + (nrows - 1) * GY + P + 10

    sheet = Image.new("RGB", (width, height), (255, 255, 255))
    d = ImageDraw.Draw(sheet)
    ty = 10
    for line in title_lines:
        d.text((P, ty), line, fill=(20, 20, 20), font=f_title)
        ty += 25
    ty += 4
    for line in sub_lines:
        d.text((P, ty), line, fill=(90, 90, 90), font=f_sub)
        ty += 18

    for r, row in enumerate(rows):
        y0 = TITLE_H + r * (LAB_H + ch + GY)
        for c, cell in enumerate(row):
            x0 = P + c * (cw + GX)
            d.text((x0, y0), cell.label, fill=(10, 10, 10), font=f_lab)
            d.text((x0, y0 + 17), cell.detail, fill=(120, 60, 60) if c > 0 else (60, 90, 140), font=f_det)

            base = _nearest(cell.rgb, scale).convert("RGBA")
            base.alpha_composite(_grid_overlay((cw, ch), scale, w, h, alpha=70 if c > 0 else 110))
            sheet.paste(base.convert("RGB"), (x0, y0 + LAB_H))

    sheet.save(out_path, format="PNG")
    return out_path


@dataclass
class DiffRow:
    label: str
    detail: str
    deltas: Sequence[np.ndarray]  # 3 个 HxW, 顺序 Y/Cb/Cr


def render_diff_overview(
    out_path: str | Path,
    *,
    title: str,
    rows: Sequence[DiffRow],
    rng: float,
    channel_names: Sequence[str] = ("dY", "dCb", "dCr"),
) -> Path:
    """6 链 x 3 分量的差异总览; 全部面板使用同一个对称量程 rng。"""
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    h, w = rows[0].deltas[0].shape[:2]
    ds = max(4, min(16, 320 // max(w, h)))
    pw, ph = w * ds, h * ds

    f_title = label_font(19)
    f_head = label_font(15)
    f_lab = label_font(14)
    f_det = label_font(12)
    f_tick = label_font(12)

    P = 26
    LW = 236
    GAP = 12
    HEAD_H = 28
    ROW_GAP = 12
    CB_H = 26
    nch = 3
    grid_w = nch * pw + (nch - 1) * GAP

    width = P * 2 + LW + grid_w
    height = P + 44 + HEAD_H + len(rows) * (ph + ROW_GAP) + CB_H + 58

    img = Image.new("RGB", (width, height), (255, 255, 255))
    d = ImageDraw.Draw(img)
    d.text((P, 10), title, fill=(20, 20, 20), font=f_title)
    d.text(
        (P, 34),
        f"shared signed range +/- {rng:g} for every panel (blue=negative, red=positive; white=0)",
        fill=(90, 90, 90),
        font=f_tick,
    )

    top = P + 48
    # 列头
    for ci, name in enumerate(channel_names):
        cx = P + LW + ci * (pw + GAP)
        d.text((cx + 2, top), name, fill=(10, 10, 10), font=f_head)

    for ri, row in enumerate(rows):
        ry = top + HEAD_H + ri * (ph + ROW_GAP)
        d.text((P, ry + 2), row.label, fill=(10, 10, 10), font=f_lab)
        # 指标明细在左侧标签栏内自动换行, 不侵入面板
        det_lines = wrap_text(row.detail, f_det, LW - 10)[:2]
        for j, dl in enumerate(det_lines):
            d.text((P, ry + 25 + j * 15), dl, fill=(110, 70, 70), font=f_det)

        for ci, delta in enumerate(row.deltas):
            cx = P + LW + ci * (pw + GAP)
            color = diverging_map(np.asarray(delta, dtype=np.float64), rng)
            panel = _nearest(color, ds)
            if ds >= 8:
                panel = panel.convert("RGBA")
                panel.alpha_composite(_grid_overlay((pw, ph), ds, w, h, alpha=36))
                panel = panel.convert("RGB")
            else:
                dd = ImageDraw.Draw(panel)
                dd.rectangle([0, 0, pw - 1, ph - 1], outline=(0, 0, 0, 140), width=1)
            img.paste(panel, (cx, ry))

    # 共享色标
    cb_y = top + HEAD_H + len(rows) * (ph + ROW_GAP) + 6
    bar_x = P + LW
    bar_w = grid_w
    grad = diverging_map(np.linspace(-rng, rng, 256).reshape(1, -1), rng)[0]
    bar = Image.fromarray(grad.reshape(1, 256, 3).repeat(CB_H, axis=0), "RGB").resize((bar_w, CB_H))
    img.paste(bar, (bar_x, cb_y))
    d.rectangle([bar_x, cb_y, bar_x + bar_w - 1, cb_y + CB_H - 1], outline=(0, 0, 0), width=1)
    for val, frac, anchor in [(-rng, 0.0, "la"), (0.0, 0.5, "ma"), (rng, 1.0, "ra")]:
        tx = bar_x + int(frac * (bar_w - 1))
        label = f"{val:g}"
        tw, _ = _text_size(d, label, f_tick)
        if anchor == "la":
            tx = bar_x + 1
        elif anchor == "ra":
            tx = bar_x + bar_w - 1 - tw
        else:
            tx = bar_x + bar_w // 2 - tw // 2
        d.text((tx, cb_y + CB_H + 4), label, fill=(30, 30, 30), font=f_tick)
    d.text(
        (bar_x, cb_y + CB_H + 22),
        "Color scale in Y/Cb/Cr units; all 6 chains x 3 channels share this range",
        fill=(90, 90, 90),
        font=f_tick,
    )

    img.save(out_path, format="PNG")
    return out_path


# ---- 像素线探测 -------------------------------------------------------

CHAIN_COLORS: dict[str, str] = {
    "whole_444": "#1f77b4",
    "whole_422": "#2ca02c",
    "whole_420": "#d62728",
    "crop_444": "#9467bd",
    "crop_422": "#ff7f0e",
    "crop_420": "#8c564b",
}
CHAIN_ORDER = ["whole_444", "whole_422", "whole_420", "crop_444", "crop_422", "crop_420"]


def write_line_csv(
    out_path: str | Path,
    *,
    line_id: str,
    orient: str,
    coords: Sequence[tuple[int, int]],
    ref_rgb: np.ndarray,
    ref_ycbcr: np.ndarray,
    series: Sequence[tuple[str, np.ndarray, np.ndarray]],
) -> Path:
    """写像素线原值/回读值/误差宽表 CSV。

    series 每项: (chain_id, dec_rgb Nx3, dec_ycbcr Nx3)。
    """
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    chain_ids = [cid for cid, _, _ in series]
    header = [
        "probe", "orient", "along_index", "orig_x", "orig_y",
        "orig_R", "orig_G", "orig_B", "orig_Y", "orig_Cb", "orig_Cr",
    ]
    for cid in chain_ids:
        header += [f"{cid}_Y", f"{cid}_Cb", f"{cid}_Cr", f"{cid}_dY", f"{cid}_dCb", f"{cid}_dCr"]

    with out_path.open("w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(header)
        for i, (x, y) in enumerate(coords):
            row: list[Any] = [
                line_id, orient, i, x, y,
                int(ref_rgb[i, 0]), int(ref_rgb[i, 1]), int(ref_rgb[i, 2]),
                round(float(ref_ycbcr[i, 0]), 3),
                round(float(ref_ycbcr[i, 1]), 3),
                round(float(ref_ycbcr[i, 2]), 3),
            ]
            for cid, _rgb, ycc in series:
                d = ycc[i] - ref_ycbcr[i]
                row += [
                    round(float(ycc[i, 0]), 3), round(float(ycc[i, 1]), 3), round(float(ycc[i, 2]), 3),
                    round(float(d[0]), 3), round(float(d[1]), 3), round(float(d[2]), 3),
                ]
            w.writerow(row)
    return out_path


def _svg_polyline(xs: Sequence[float], ys: Sequence[float], color: str, width: float, dash: str | None = None) -> str:
    pts = " ".join(f"{x:.1f},{y:.1f}" for x, y in zip(xs, ys))
    dash_attr = f' stroke-dasharray="{dash}"' if dash else ""
    return (
        f'<polyline points="{pts}" fill="none" stroke="{color}" '
        f'stroke-width="{width}" stroke-linejoin="round" stroke-linecap="round"{dash_attr}/>'
    )


def render_line_svg(
    out_path: str | Path,
    *,
    title: str,
    orient: str,
    coords: Sequence[tuple[int, int]],
    ref_ycbcr: np.ndarray,
    series: Sequence[tuple[str, np.ndarray]],
) -> Path:
    """生成三条分量曲线 SVG: 黑色=原图, 彩色=各链回读。"""
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    n = len(coords)
    W = 980
    ML, MR, MT, MB = 64, 150, 96, 26
    PW = W - ML - MR
    PH = 150
    GAP = 40
    H = MT + 3 * PH + 2 * GAP + MB + 10

    channels = [("Y (luma)", 0), ("Cb", 1), ("Cr", 2)]
    parts: list[str] = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" '
        f'font-family=" -apple-system, Segoe UI, Helvetica, Arial, sans-serif">',
        '<rect width="100%" height="100%" fill="white"/>',
        f'<text x="16" y="26" font-size="18" font-weight="600" fill="#111">{html.escape(title)}</text>',
        f'<text x="16" y="46" font-size="12" fill="#666">orient={orient} · {n} pixels · '
        f'coordinates are source PNG (x,y); black=original, colors=decoded readback</text>',
    ]

    # 图例
    lx = W - MR + 10
    ly = 20
    parts.append(f'<text x="{lx}" y="{ly-4}" font-size="12" font-weight="600" fill="#111">legend</text>')
    legend_items = [("original", "#000000", 2.2)] + [(cid, CHAIN_COLORS.get(cid, "#333"), 1.6) for cid, _ in series]
    for i, (name, color, sw) in enumerate(legend_items):
        yy = ly + 12 + i * 15
        parts.append(f'<line x1="{lx}" y1="{yy-4}" x2="{lx+22}" y2="{yy-4}" stroke="{color}" stroke-width="{sw}"/>')
        parts.append(f'<text x="{lx+28}" y="{yy}" font-size="11" fill="#222">{html.escape(name)}</text>')

    def xmap(i: int) -> float:
        return ML + (0.0 if n == 1 else i * PW / (n - 1))

    for ci, (cname, ch_idx) in enumerate(channels):
        top = MT + ci * (PH + GAP)
        bottom = top + PH
        allvals = [ref_ycbcr[:, ch_idx]] + [ycc[:, ch_idx] for _, ycc in series]
        vmin = float(np.min(np.concatenate(allvals)))
        vmax = float(np.max(np.concatenate(allvals)))
        pad = max(3.0, (vmax - vmin) * 0.15)
        lo = max(0.0, vmin - pad)
        hi = min(255.0, vmax + pad)
        if hi - lo < 1e-6:
            lo, hi = lo - 1, hi + 1

        def ymap(v: float) -> float:
            return bottom - (float(v) - lo) / (hi - lo) * PH

        # 面板与网格
        parts.append(f'<rect x="{ML}" y="{top}" width="{PW}" height="{PH}" fill="#fafafa" stroke="#ccc"/>')
        for g in range(4):
            gv = lo + (hi - lo) * g / 3
            gy = ymap(gv)
            parts.append(f'<line x1="{ML}" y1="{gy:.1f}" x2="{ML+PW}" y2="{gy:.1f}" stroke="#e3e3e3" stroke-width="1"/>')
            parts.append(f'<text x="{ML-8}" y="{gy+4:.1f}" font-size="10" text-anchor="end" fill="#777">{gv:.0f}</text>')
        if ch_idx in (1, 2) and lo < 128 < hi:
            y128 = ymap(128)
            parts.append(f'<line x1="{ML}" y1="{y128:.1f}" x2="{ML+PW}" y2="{y128:.1f}" stroke="#bbb" stroke-width="1" stroke-dasharray="4 3"/>')
            parts.append(f'<text x="{ML+6}" y="{y128-3:.1f}" font-size="10" fill="#999">128 neutral</text>')
        parts.append(f'<text x="{ML}" y="{top-8}" font-size="13" font-weight="600" fill="#111">{cname}</text>')

        # x 坐标刻度(首/中/尾)
        tick_idx = sorted({0, n - 1, n // 2})
        for ti in tick_idx:
            tx = xmap(ti)
            x, y = coords[ti]
            parts.append(f'<line x1="{tx:.1f}" y1="{bottom}" x2="{tx:.1f}" y2="{bottom+4}" stroke="#999"/>')
            parts.append(
                f'<text x="{tx:.1f}" y="{bottom+16}" font-size="10" text-anchor="middle" fill="#777">({x},{y})</text>'
            )

        # 原图
        xs = [xmap(i) for i in range(n)]
        ys = [ymap(v) for v in ref_ycbcr[:, ch_idx]]
        parts.append(_svg_polyline(xs, ys, "#000000", 2.2))
        # 各链回读
        for cid, ycc in series:
            ys = [ymap(v) for v in ycc[:, ch_idx]]
            parts.append(_svg_polyline(xs, ys, CHAIN_COLORS.get(cid, "#333333"), 1.5))

    parts.append("</svg>")
    out_path.write_text("\n".join(parts), encoding="utf-8")
    return out_path
