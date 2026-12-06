"""用 Pillow 生成对照图 / 误差图 / 噪声放大图 / 边界影响图。

不依赖 matplotlib。所有灰度对照面板使用同一个 [lo, hi] 亮度窗口,
保证"同一亮度范围"横向可比。
"""
from __future__ import annotations

import os
import numpy as np
from PIL import Image, ImageDraw, ImageFont

from .imgio import write_rgb_png

_FONT_CANDIDATES = [
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/Supplemental/Songti.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
    "C:/Windows/Fonts/msyh.ttc",
]
_font_cache: dict[int, ImageFont.FreeTypeFont | ImageFont.ImageFont] = {}


def load_font(size: int = 16):
    if size in _font_cache:
        return _font_cache[size]
    for path in _FONT_CANDIDATES:
        if os.path.isfile(path):
            try:
                f = ImageFont.truetype(path, size=size)
                _font_cache[size] = f
                return f
            except Exception:  # noqa: BLE001
                continue
    f = ImageFont.load_default()
    _font_cache[size] = f
    return f


def gray_to_rgb(a01: np.ndarray, lo: float, hi: float) -> np.ndarray:
    """归一化亮度数组 → 共享窗口的 uint8 RGB 灰度。"""
    a = np.asarray(a01, dtype=np.float64)
    if hi <= lo:
        hi = lo + 1e-6
    u = np.clip((a - lo) / (hi - lo), 0.0, 1.0)
    g = np.rint(u * 255).astype(np.uint8)
    return np.stack([g, g, g], axis=-1)


def _interp_lut(values: np.ndarray, anchors: list[tuple[float, tuple[int, int, int]]]) -> np.ndarray:
    """values: 任意 float 数组(已归一到 [0,1]); 返回 RGB uint8。"""
    v = np.clip(values, 0.0, 1.0)
    xs = np.array([a[0] for a in anchors], dtype=np.float64)
    cols = np.array([a[1] for a in anchors], dtype=np.float64)
    out = np.zeros(v.shape + (3,), dtype=np.uint8)
    for c in range(3):
        out[..., c] = np.rint(np.interp(v, xs, cols[:, c])).astype(np.uint8)
    return out


def diverging_map(resid: np.ndarray, scale: float) -> np.ndarray:
    """残差误差图: 负=蓝(观测比重模糊暗), 0=白, 正=红。scale 为对称满幅。"""
    r = np.asarray(resid, dtype=np.float64) / max(scale, 1e-12)
    v = (np.clip(r, -1, 1) + 1) / 2  # -1..1 -> 0..1
    return _interp_lut(
        v,
        [
            (0.0, (33, 102, 196)),    # 深蓝
            (0.25, (146, 197, 222)),
            (0.5, (245, 245, 245)),   # 白
            (0.75, (244, 165, 130)),
            (1.0, (178, 24, 43)),     # 深红
        ],
    )


def heat_map(amp: np.ndarray, lo: float = 0.0, hi: float | None = None) -> np.ndarray:
    """噪声放大/高频能量图: 黑→红→黄→白。"""
    a = np.asarray(amp, dtype=np.float64)
    if hi is None:
        hi = float(np.percentile(a, 99)) if a.size else 1.0
        hi = max(hi, 1e-6)
    v = (a - lo) / (hi - lo)
    return _interp_lut(
        v,
        [
            (0.0, (0, 0, 0)),
            (0.25, (90, 0, 0)),
            (0.5, (200, 40, 0)),
            (0.75, (255, 180, 0)),
            (1.0, (255, 255, 220)),
        ],
    )


def add_title_bar(rgb: np.ndarray, title: str, subtitle: str | None = None,
                  bar_h: int = 34, font_size: int = 16) -> Image.Image:
    """在面板上方加标题条, 返回 PIL Image(RGB)。"""
    h, w = rgb.shape[:2]
    bar = Image.new("RGB", (w, bar_h), (24, 26, 32))
    draw = ImageDraw.Draw(bar)
    font = load_font(font_size)
    draw.text((8, 4), title, fill=(235, 238, 245), font=font)
    if subtitle:
        f2 = load_font(max(11, font_size - 3))
        # 副标题右对齐
        try:
            tw = draw.textlength(subtitle, font=f2)
        except Exception:  # noqa: BLE001
            tw = len(subtitle) * 7
        draw.text((w - tw - 8, 6), subtitle, fill=(150, 190, 255), font=f2)
    img = Image.fromarray(np.asarray(rgb, dtype=np.uint8), mode="RGB")
    canvas = Image.new("RGB", (w, h + bar_h), (24, 26, 32))
    canvas.paste(bar, (0, 0))
    canvas.paste(img, (0, bar_h))
    return canvas


def contact_sheet(panels: list[dict], out_path: str, cols: int | None = None,
                  cell_width: int | None = 560, gap: int = 10,
                  bg: tuple[int, int, int] = (18, 20, 26)) -> str:
    """把多个带标题面板拼成对照图。

    panel: {"rgb": HxWx3 uint8, "title": str, "subtitle": str|None}
    所有面板会缩放到统一 cell_width(等比), 标题条随缩放前绘制。
    """
    if not panels:
        raise ValueError("contact_sheet 需要至少一个面板")
    titled = []
    for p in panels:
        im = add_title_bar(p["rgb"], p.get("title", ""), p.get("subtitle"))
        if cell_width and im.width != cell_width:
            scale = cell_width / im.width
            new_h = max(1, int(round(im.height * scale)))
            im = im.resize((cell_width, new_h), Image.LANCZOS)
        titled.append(im)
    cw = max(im.width for im in titled)
    ch = max(im.height for im in titled)
    n = len(titled)
    if cols is None:
        cols = min(n, 3)
    rows = (n + cols - 1) // cols
    sheet = Image.new("RGB", (cols * cw + (cols + 1) * gap,
                              rows * ch + (rows + 1) * gap), bg)
    for k, im in enumerate(titled):
        r, c = divmod(k, cols)
        x = gap + c * (cw + gap)
        y = gap + r * (ch + gap)
        sheet.paste(im, (x, y))
    sheet.save(out_path, format="PNG")
    return out_path


def draw_markers(rgb: np.ndarray, markers: list[dict]) -> np.ndarray:
    """在 RGB 图上画位置标记。

    marker: {"x": float|None, "y": float|None, "color": (r,g,b), "label": str}
    x/y 为像素坐标; 画贯穿线与小标签。
    """
    im = Image.fromarray(np.asarray(rgb, dtype=np.uint8), mode="RGB")
    draw = ImageDraw.Draw(im)
    font = load_font(13)
    for m in markers:
        color = m.get("color", (0, 255, 120))
        if m.get("x") is not None:
            x = int(round(m["x"]))
            draw.line([(x, 0), (x, im.height - 1)], fill=color, width=2)
        if m.get("y") is not None:
            y = int(round(m["y"]))
            draw.line([(0, y), (im.width - 1, y)], fill=color, width=2)
        label = m.get("label")
        if label:
            lx = int(m.get("x", 6)) if m.get("x") is not None else 6
            ly = int(m.get("y", 6)) if m.get("y") is not None else 6
            txt = f"{label} {m.get('value', '')}".strip()
            try:
                tw = draw.textlength(txt, font=font)
            except Exception:  # noqa: BLE001
                tw = len(txt) * 8
            draw.rectangle([lx + 2, ly + 2, lx + tw + 10, ly + 20], fill=(0, 0, 0))
            draw.text((lx + 5, ly + 4), txt, fill=color, font=font)
    return np.asarray(im, dtype=np.uint8)


def boundary_map(obs01: np.ndarray, regions: list[dict], out_path: str,
                 display_range: tuple[float, float] = (0.0, 1.0),
                 title: str = "边界 / ROI 影响图（彩色框为标注，下方为图例）") -> str:
    """绘制边界/ROI 影响图 + 图例条(避免标签在图内重叠)。

    regions 元素:
      {"kind": "border_band"|"roi"|"halo"|"tile", "box": [y0,x0,y1,x1],
       "color": rgb, "label": str, "alpha": int(0-255 填充透明度)}
    """
    base = gray_to_rgb(obs01, *display_range).copy()
    im = Image.fromarray(base, mode="RGB")
    overlay = Image.new("RGBA", im.size, (0, 0, 0, 0))
    od = ImageDraw.Draw(overlay)
    for rg in regions:
        y0, x0, y1, x1 = rg["box"]
        color = tuple(rg.get("color", (255, 80, 80)))
        alpha = int(rg.get("alpha", 60))
        od.rectangle([x0, y0, x1 - 1, y1 - 1], outline=color + (255,), width=3)
        od.rectangle([x0, y0, x1 - 1, y1 - 1], fill=color + (alpha,))
    im = Image.alpha_composite(im.convert("RGBA"), overlay).convert("RGB")

    # 图例条
    font = load_font(15)
    title_font = load_font(18)
    pad = 12
    row_h = 26
    legend_h = 44 + len(regions) * row_h + pad
    canvas = Image.new("RGB", (im.width, im.height + legend_h), (20, 22, 28))
    canvas.paste(im, (0, 0))
    d = ImageDraw.Draw(canvas)
    d.text((pad, im.height + 8), title, fill=(235, 238, 245), font=title_font)
    y = im.height + 40
    for rg in regions:
        color = tuple(rg.get("color", (255, 80, 80)))
        d.rectangle([pad, y + 4, pad + 18, y + 20], fill=color)
        d.text((pad + 28, y + 3), rg.get("label", rg.get("kind", "")),
               fill=(220, 224, 232), font=font)
        y += row_h
    canvas.save(out_path, format="PNG")
    return out_path


def crop_compare_sheet(panels: list[dict], out_path: str, zoom: int = 2,
                       cols: int | None = None, gap: int = 10,
                       min_panel_width: int = 340) -> str:
    """局部裁剪放大对照图。

    每个 panel: {"rgb": HxWx3 uint8(裁剪区), "title": str, "subtitle": str|None}。
    先按 zoom 最近邻放大裁剪(保留像素级细节), 再把窄条面板加宽到
    min_panel_width(同样最近邻), 最后在统一宽度上绘制标题条, 避免标题溢出。
    """
    prepared = []
    for p in panels:
        rgb = np.asarray(p["rgb"], dtype=np.uint8)
        h, w = rgb.shape[:2]
        im = Image.fromarray(rgb, mode="RGB")
        scale = float(zoom)
        disp_w = max(int(round(w * scale)), min_panel_width)
        scale = disp_w / w
        disp_h = max(1, int(round(h * scale)))
        im = im.resize((disp_w, disp_h), Image.NEAREST)
        titled = add_title_bar(np.asarray(im), p.get("title", ""), p.get("subtitle"),
                               bar_h=30, font_size=15)
        prepared.append(titled)
    cw = max(im.width for im in prepared)
    ch = max(im.height for im in prepared)
    n = len(prepared)
    if cols is None:
        cols = min(n, 4)
    cols = max(1, min(cols, n))
    rows = (n + cols - 1) // cols
    sheet = Image.new("RGB", (cols * cw + (cols + 1) * gap,
                              rows * ch + (rows + 1) * gap), (18, 20, 26))
    for k, im in enumerate(prepared):
        r, c = divmod(k, cols)
        sheet.paste(im, (gap + c * (cw + gap), gap + r * (ch + gap)))
    sheet.save(out_path, format="PNG")
    return out_path


def psf_preview(psf: np.ndarray, origin: tuple[int, int], out_path: str) -> str:
    """保存 PSF 预览(按自身 1%~99% 分位拉伸)并标出配置原点。"""
    lo = float(np.percentile(psf, 1))
    hi = float(np.percentile(psf, 99))
    if hi <= lo:
        lo, hi = float(psf.min()), float(psf.max())
    rgb = gray_to_rgb(psf, lo, hi)
    oy, ox = origin
    rgb = draw_markers(rgb, [
        {"x": ox, "y": oy, "color": (255, 60, 60), "label": "origin",
         "value": f"[{oy},{ox}]"},
    ])
    return write_rgb_png(out_path, rgb)
