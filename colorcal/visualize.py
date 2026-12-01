"""用 Pillow 生成交付可视化（不依赖 matplotlib）。

所有"成品图"保持输入原尺寸；接触表/条形图是汇总图，尺寸按内容排布。
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFont

from .chart import Chart, Patch
from .quality import QualityVerdict

# 状态配色（RGB）
COLOR_FIT = (34, 170, 90)       # 绿：参与拟合
COLOR_HOLDOUT = (40, 120, 220)  # 蓝：保留块
COLOR_EXCLUDED = (220, 64, 64)  # 红：不可用
COLOR_TEXT = (28, 28, 28)
COLOR_BG = (250, 248, 244)


def load_font(size: int = 16) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
        "/System/Library/Fonts/Supplemental/Arial.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "C:/Windows/Fonts/msyh.ttc",
        "C:/Windows/Fonts/arial.ttf",
    ]
    for path in candidates:
        try:
            return ImageFont.truetype(path, size)
        except (OSError, IOError):
            continue
    return ImageFont.load_default()


def status_color(patch: Patch, verdict: QualityVerdict | None) -> tuple[int, int, int]:
    if verdict is not None and not verdict.usable:
        return COLOR_EXCLUDED
    if patch.role == "holdout":
        return COLOR_HOLDOUT
    return COLOR_FIT


def _as_image(rgb: np.ndarray) -> Image.Image:
    return Image.fromarray(np.asarray(rgb, dtype=np.uint8), mode="RGB")


def draw_chart_overlay(rgb: np.ndarray, chart: Chart,
                       verdicts: dict[str, QualityVerdict],
                       title: str | None = None) -> Image.Image:
    """在原图上画出每个色块的矩形框与编号，颜色表示状态。"""
    img = _as_image(rgb).convert("RGB")
    draw = ImageDraw.Draw(img)
    font = load_font(18)
    font_small = load_font(14)
    for patch in chart.patches:
        v = verdicts.get(patch.id)
        color = status_color(patch, v)
        x, y, w, h = patch.rect
        draw.rectangle([x, y, x + w - 1, y + h - 1], outline=color, width=4)
        label = patch.id
        if v is not None and not v.usable:
            label += " ✕"
        bbox = draw.textbbox((0, 0), label, font=font)
        tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
        chip_h = th + 8
        if h >= chip_h + 6:
            # 标签放在色块内部左上角，避免压到相邻行
            lx, ly = x + 3, y + 3
        else:
            # 色块太小：放在矩形上方（贴图像顶时放下方）
            lx = x
            ly = y - chip_h - 2 if y - chip_h - 2 >= 0 else y + 2
        draw.rectangle([lx, ly, lx + tw + 10, ly + chip_h], fill=color)
        draw.text((lx + 5, ly + 3), label, fill=(255, 255, 255), font=font)
        # 角色小标
        role_tag = "保留" if patch.role == "holdout" else "拟合"
        if v is not None and not v.usable:
            role_tag = "不可用"
        rb = draw.textbbox((0, 0), role_tag, font=font_small)
        rw, rh = rb[2] - rb[0], rb[3] - rb[1]
        ry = y + h - rh - 6 if y + h - rh - 6 >= 0 else y + h + 2
        draw.rectangle([x, ry, x + rw + 8, ry + rh + 4], fill=(0, 0, 0, 180))
        draw.text((x + 4, ry + 1), role_tag, fill=(255, 255, 255), font=font_small)

    if title:
        tf = load_font(22)
        tb = draw.textbbox((0, 0), title, font=tf)
        tw = tb[2] - tb[0]
        draw.rectangle([0, 0, tw + 24, 40], fill=(0, 0, 0))
        draw.text((12, 7), title, fill=(255, 255, 255), font=tf)
    return img


def make_compare_sheet(before: np.ndarray, after: np.ndarray,
                       left_label: str = "校正前（原始 PNG）",
                       right_label: str = "校正后（仿射模型，已截断到 0-255）",
                       ) -> Image.Image:
    """左右并排对比片（保持单图原高；宽度为两张图之和）。"""
    h, w = before.shape[:2]
    bar = 44
    canvas = Image.new("RGB", (w * 2 + 12, h + bar), COLOR_BG)
    canvas.paste(_as_image(before), (0, bar))
    canvas.paste(_as_image(after), (w + 12, bar))
    draw = ImageDraw.Draw(canvas)
    font = load_font(20)
    draw.rectangle([0, 0, w + 12, bar], fill=(38, 42, 52))
    draw.rectangle([w + 12, 0, w * 2 + 12, bar], fill=(30, 96, 64))
    draw.text((16, 10), left_label, fill=(255, 255, 255), font=font)
    draw.text((w + 28, 10), right_label, fill=(255, 255, 255), font=font)
    return canvas


def gamut_overlay(corrected_clipped: np.ndarray, oor_mask: np.ndarray) -> Image.Image:
    """超范围高亮图：超 0..255 的像素以红色半透明覆盖。"""
    vis = np.asarray(corrected_clipped, dtype=np.uint8).copy()
    if oor_mask.any():
        red = np.array([255, 32, 32], dtype=np.uint8)
        blended = (vis.astype(np.float32) * 0.25 + red.astype(np.float32) * 0.75)
        vis[oor_mask] = blended[oor_mask].astype(np.uint8)
    img = _as_image(vis)
    draw = ImageDraw.Draw(img)
    font = load_font(20)
    n = int(oor_mask.sum())
    text = f"超出可表示范围(校正值<0 或 >255)：{n:,} px 已标红"
    tb = draw.textbbox((0, 0), text, font=font)
    tw, th = tb[2] - tb[0], tb[3] - tb[1]
    draw.rectangle([8, 8, tw + 24, th + 20], fill=(0, 0, 0))
    draw.text((16, 12), text, fill=(255, 90, 90), font=font)
    return img


def make_patch_contact_sheet(chart: Chart,
                             original_rgb: np.ndarray,
                             corrected_rgb: np.ndarray,
                             row_data: dict[str, dict[str, Any]],
                             thumb: int = 96) -> Image.Image:
    """每块一行：原图裁剪 | 校正后裁剪 | 参考色板 | 残差文字。"""
    font = load_font(15)
    font_bold = load_font(17)
    label_w = 250
    metric_w = 430
    row_h = thumb + 22
    width = label_w + thumb * 3 + 40 + metric_w
    height = 56 + len(chart.patches) * row_h + 20
    sheet = Image.new("RGB", (width, height), COLOR_BG)
    draw = ImageDraw.Draw(sheet)

    header_y = 10
    draw.text((16, header_y), "色块校正前后对照（左：原图 ROI 裁剪；中：校正后；右：参考色）",
              fill=COLOR_TEXT, font=load_font(20))
    cols_x = [label_w + 8, label_w + thumb + 18, label_w + thumb * 2 + 28]
    for x, t in zip(cols_x, ["原始采样", "校正结果", "参考颜色"]):
        draw.text((x, 34), t, fill=(90, 90, 90), font=font)

    y0 = 56
    for i, patch in enumerate(chart.patches):
        y = y0 + i * row_h
        data = row_data.get(patch.id, {})
        verdict = data.get("verdict")
        color = status_color(patch, verdict)
        draw.rectangle([8, y + 2, label_w - 8, y + row_h - 10],
                       outline=color, width=3)
        tag = "保留块" if patch.role == "holdout" else "拟合块"
        if verdict is not None and not verdict.usable:
            tag = "不可用"
        draw.text((16, y + 6), f"{patch.id} {patch.name}",
                  fill=COLOR_TEXT, font=font_bold)
        draw.text((16, y + 30), tag, fill=color, font=font)
        if verdict is not None and not verdict.usable:
            reason = verdict.reasons[0] if verdict.reasons else ""
            draw.text((16, y + 52), reason, fill=COLOR_EXCLUDED, font=load_font(13))

        # 原始裁剪 / 校正后裁剪 / 参考色板（按 patch.rect 取图，贴到本行布局 y）
        crop0 = _crop_resized(original_rgb, patch.rect, thumb)
        sheet.paste(crop0, (cols_x[0], y + 6))
        # 校正后裁剪（用全图校正结果按同一矩形）
        crop1 = _crop_resized(corrected_rgb, patch.rect, thumb)
        sheet.paste(crop1, (cols_x[1], y + 6))
        # 参考色板
        ref_img = Image.new("RGB", (thumb, thumb), patch.reference)
        dref = ImageDraw.Draw(ref_img)
        dref.rectangle([0, 0, thumb - 1, thumb - 1], outline=(0, 0, 0), width=1)
        sheet.paste(ref_img, (cols_x[2], y + 6))
        # 残差文字
        mx = label_w + thumb * 3 + 40
        de00 = data.get("de2000")
        de76 = data.get("de76")
        corr = data.get("corr_rgb")
        ref = patch.reference
        lines = [
            f"参考 RGB {ref}",
            f"校正 RGB {tuple(round(v) for v in corr)}" if corr is not None else "校正 RGB -",
            f"ΔE76={de76:.2f}  ΔE2000={de00:.2f}" if de00 is not None else "",
        ]
        if verdict is not None and verdict.warnings:
            lines.append("警告: " + "；".join(verdict.warnings[:1]))
        for j, line in enumerate(lines):
            if line:
                fill = COLOR_TEXT
                if j == 2 and de00 is not None:
                    fill = (180, 60, 60) if de00 > 3.0 else (30, 120, 60)
                draw.text((mx, y + 8 + j * 24), line, fill=fill, font=font)
    return sheet


def _crop_resized(rgb: np.ndarray, rect: tuple[int, int, int, int],
                  thumb: int) -> Image.Image:
    h_img, w_img = rgb.shape[:2]
    x, y, w, h = rect
    x0, y0 = max(0, x), max(0, y)
    x1, y1 = min(w_img, x + w), min(h_img, y + h)
    crop = rgb[y0:y1, x0:x1]
    img = _as_image(crop)
    img = img.resize((thumb, thumb), Image.Resampling.BILINEAR)
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, thumb - 1, thumb - 1], outline=(0, 0, 0), width=1)
    return img


def make_residual_bars(rows: list[dict[str, Any]], out_path: str | Path,
                       warn_de: float = 3.0) -> Path:
    """横向 ΔE2000 条形图：按色块列出校正残差，颜色区分状态/角色。"""
    font = load_font(15)
    font_bold = load_font(16)
    n = len(rows)
    row_h = 30
    left, right, top, bottom = 250, 150, 70, 30
    plot_w = 760
    width = left + plot_w + right
    height = top + n * row_h + bottom
    img = Image.new("RGB", (width, height), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    draw.text((20, 16), "每块校正残差（CIEDE2000，越小越好；红线=3.0 目视可辨阈值）",
              fill=COLOR_TEXT, font=load_font(20))
    # 阈值线按最大量程
    max_de = max([float(r.get("de2000") or 0) for r in rows] + [warn_de * 1.6, 1.0])
    scale = plot_w / max_de
    ty = top - 10
    draw.line([(left + warn_de * scale, ty),
               (left + warn_de * scale, top + n * row_h - 6)],
              fill=(220, 60, 60), width=2)
    draw.text((left + warn_de * scale + 4, ty - 22), f"ΔE2000={warn_de:g}",
              fill=(220, 60, 60), font=font)

    for i, r in enumerate(rows):
        y = top + i * row_h
        pid = r.get("patch_id", "?")
        name = r.get("name", "")
        role = r.get("role", "fit")
        usable = r.get("usable", True)
        de = float(r.get("de2000") or 0.0)
        if not usable:
            color = COLOR_EXCLUDED
        elif role == "holdout":
            color = COLOR_HOLDOUT
        else:
            color = COLOR_FIT
        label = f"{pid} {name}"[:22]
        draw.text((20, y + 5), label, fill=COLOR_TEXT, font=font_bold)
        draw.rectangle([left, y + 6, left + plot_w, y + 22],
                        fill=(238, 238, 238))
        bar_w = max(2, int(de * scale))
        draw.rectangle([left, y + 6, left + bar_w, y + 22], fill=color)
        tag = "保留" if role == "holdout" else ("不可用" if not usable else "拟合")
        draw.text((left + bar_w + 8, y + 5), f"{de:5.2f} {tag}",
                  fill=COLOR_TEXT, font=font)
    Path(out_path).parent.mkdir(parents=True, exist_ok=True)
    img.save(out_path, format="PNG")
    return Path(out_path)
