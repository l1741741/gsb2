"""生成“原图 vs 结果”同坐标比较图（8 位 RGB PNG 校样页）。

布局：顶部标题与颜色空间约定；左右两个面板共用同一套坐标尺；透明区域
按 alpha 合成到棋盘/纯色底；``--at x,y`` 指定的探针在两个面板同一坐标
打十字标记，页脚列出原值 / 格位置 / 输出值摘要（完整轨迹见终端与 JSON）。
"""
from __future__ import annotations

import math
import os
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .colorconv import MAX_CODE, code_to_norm, norm_to_code
from .draw import Canvas, composite_panel, draw_crosshair, draw_marker_tag
from .pipeline import ProofResult
from .pngcodec import COLOR_TYPE_RGBA

MARGIN = 24
HEADER_TOP = 18
TITLE_GAP = 20
SUBTITLE_GAP = 11
ROW_GAP = 16
CAPTION_H = 12
RULER_H = 20
RULER_LEFT = 34
PANEL_GAP = 64
FOOTER_GAP = 18
LINE_H = 11

CONVENTION_TEXT = (
    "COLOR SPACE: PNG CHANNELS = SRGB-ENCODED NORMALIZED CODES "
    "(8BIT /255, 16BIT /65535); LUT GRID COORDINATES USE THE SAME "
    "ENCODED DOMAIN (DOMAIN MIN/MAX, DEFAULT 0..1); CHAIN + TRILINEAR "
    "INTERPOLATION RUN IN FLOAT64; QUANTIZATION TO 8/16 BIT HAPPENS ONLY "
    "AT OUTPUT; ALPHA IS PASSED THROUGH UNCHANGED"
)


@dataclass
class PanelLayout:
    x: int          # 面板左上角（图像区域）
    y: int
    w: int
    h: int
    block_x: int    # 含左侧坐标尺的块起点


@dataclass
class SheetLayout:
    width: int
    height: int
    panels: Dict[str, PanelLayout] = field(default_factory=dict)
    markers: List[Dict[str, Any]] = field(default_factory=list)


def nice_step(length: int, target_ticks: int = 9) -> int:
    if length <= 12:
        return 1
    raw = length / target_ticks
    mag = 10 ** int(math.floor(math.log10(raw)))
    for mult in (1, 2, 5, 10):
        step = int(mult * mag)
        if step >= raw:
            return max(1, step)
    return int(10 * mag)


def _to_preview8_codes(result: ProofResult) -> Tuple[List[int], Optional[List[int]], List[int], Optional[List[int]]]:
    """把原图与结果都转成 8 位预览码值（仅用于比较图，不影响输出文件）。"""
    src = result.src
    sw, sh = src.width, src.height
    n = sw * sh
    if src.bit_depth == 8:
        src_pixels = list(src.pixels)
    else:
        src_pixels = [norm_to_code(code_to_norm(v, src.bit_depth), 8) for v in src.pixels]

    if src.color_type == COLOR_TYPE_RGBA:
        src_rgb8: List[int] = []
        src_a8: List[int] = []
        for i in range(n):
            src_rgb8.extend(src_pixels[i * 4 : i * 4 + 3])
            src_a8.append(src_pixels[i * 4 + 3])
    else:
        src_rgb8 = src_pixels
        src_a8 = None

    out_depth = result.out_depth
    out_pixels = result.out_pixels
    if out_depth == 8:
        out_codes8 = list(out_pixels)
    else:
        out_codes8 = [norm_to_code(code_to_norm(v, out_depth), 8) for v in out_pixels]
    if result.out_color_type == COLOR_TYPE_RGBA:
        out_rgb8: List[int] = []
        out_a8: List[int] = []
        for i in range(n):
            out_rgb8.extend(out_codes8[i * 4 : i * 4 + 3])
            out_a8.append(out_codes8[i * 4 + 3])
    else:
        out_rgb8 = out_codes8
        out_a8 = None
    return src_rgb8, src_a8, out_rgb8, out_a8


def _scale_canvas(src: Canvas, zoom: int) -> Canvas:
    if zoom == 1:
        return src
    dst = Canvas(src.width * zoom, src.height * zoom, background=(245, 245, 245))
    for y in range(src.height):
        for x in range(src.width):
            c = src.get_px(x, y)
            for dy in range(zoom):
                for dx in range(zoom):
                    dst.set_px(x * zoom + dx, y * zoom + dy, c)
    return dst


def _fit(text: str, max_chars: int) -> str:
    text = text.upper()
    if len(text) <= max_chars:
        return text
    if max_chars <= 3:
        return text[:max_chars]
    return text[: max_chars - 2] + ".."


def _wrap_lines(text: str, max_chars: int) -> List[str]:
    if not text:
        return [""]
    lines: List[str] = []
    cur = ""
    for token in text.split(" "):
        cand = token if not cur else cur + " " + token
        if len(cand) <= max_chars:
            cur = cand
        else:
            if cur:
                lines.append(cur)
            if len(token) <= max_chars:
                cur = token
            else:
                while len(token) > max_chars:
                    lines.append(token[:max_chars])
                    token = token[max_chars:]
                cur = token
    if cur:
        lines.append(cur)
    return lines


def _draw_rulers(canvas: Canvas, panel: PanelLayout, step: int) -> None:
    px, py, pw, ph = panel.x, panel.y, panel.w, panel.h
    dark = (90, 90, 90)
    # 顶部 X 尺
    t = 0
    while t <= pw:
        x = px + t
        canvas.vline(py - 5, py - 1, x, dark)
        label = str(t)
        tw = canvas.text_width(label, 1)
        canvas.text(x - tw // 2, py - RULER_H + 4, label, dark)
        t += step
    # 左侧 Y 尺
    t = 0
    while t <= ph:
        y = py + t
        canvas.hline(px - 5, px - 1, y, dark)
        label = str(t)
        tw = canvas.text_width(label, 1)
        canvas.text(px - 8 - tw, y - 3, label, dark)
        t += step


def _probe_footer_lines(result: ProofResult, marker_coords: Sequence[Tuple[int, int]]) -> List[str]:
    lines: List[str] = []
    chain = " > ".join(
        os.path.basename(lut.source) if lut.source else lut.title or f"LUT{i+1}"
        for i, lut in enumerate(result.luts)
    )
    lines.append(
        f"CHAIN [{chain}] MODE={result.mode.upper()} OUT={result.out_depth}BIT "
        f"PANEL=SAME-COORD X/Y ORIGIN TOP-LEFT"
    )
    for i, st in enumerate(result.stage_stats):
        oor = st["oor"]  # type: ignore[index]
        per = " ".join(
            f"{c}:L{oor[c]['low']}/H{oor[c]['high']}" for c in ("R", "G", "B")  # type: ignore[index]
        )
        lines.append(
            f"STAGE{i+1} N={st['size']} OOR_PIXELS={st['oor_pixels']} "
            f"OOR_HITS={st['oor_channel_hits']} [{per}]"
        )
    # 探针摘要：优先用 result.probes（含完整轨迹），否则只用坐标
    probe_by_xy = {(p.x, p.y): p for p in result.probes}
    for idx, xy in enumerate(marker_coords):
        p = probe_by_xy.get(xy)
        tag = f"P{idx} @({xy[0]},{xy[1]})"
        if p is None:
            lines.append(f"{tag} (NO PROBE DATA)")
            continue
        ic = p.input_codes
        in_str = f"{p.input_depth}BIT=(" + ",".join(str(v) for v in ic[:3])
        if len(ic) == 4:
            in_str += f",A={ic[3]}"
        in_str += ")"
        oc = f"{p.out_depth}BIT=({p.final_rgb_codes[0]},{p.final_rgb_codes[1]},{p.final_rgb_codes[2]}"
        if p.final_alpha_code is not None:
            oc += f",A={p.final_alpha_code}"
        oc += ")"
        lines.append(f"{tag} IN {in_str} -> OUT {oc}")
        if p.traces:
            last = p.traces[-1]
            coords = last["coordinates"]
            u = "(" + ",".join(f"{c['lattice_u_used']:.2f}" for c in coords) + ")"
            cell = last["grid_lower_indices"]
            w = last["interp_weights"]
            lines.append(
                f"      LAST-STAGE GRID U={u} LOWER={tuple(cell)} "
                f"WEIGHTS=({w[0]:.3f},{w[1]:.3f},{w[2]:.3f})  "
                f"(FULL FLOAT TRACE IN JSON/PROBE LOG)"
            )
    lines.append("MAGENTA CROSSHAIRS = PROBED PIXELS; CHECKER = TRANSPARENT BACKDROP")
    return lines


def build_comparison_sheet(
    result: ProofResult,
    *,
    bg: str = "checker",
    zoom: int = 1,
    marker_coords: Optional[Sequence[Tuple[int, int]]] = None,
    sheet_title: Optional[str] = None,
) -> Tuple[Canvas, SheetLayout]:
    """构建比较图 Canvas 与布局信息。"""
    zoom = max(1, int(zoom))
    if marker_coords is not None:
        coords = [(int(x), int(y)) for x, y in marker_coords]
    else:
        coords = [(p.x, p.y) for p in result.probes]
    src = result.src
    sw, sh = src.width, src.height

    src_rgb8, src_a8, out_rgb8, out_a8 = _to_preview8_codes(result)
    panel_orig = composite_panel(sw, sh, src_rgb8, src_a8, bg=bg)
    panel_res = composite_panel(sw, sh, out_rgb8, out_a8, bg=bg)
    if zoom != 1:
        panel_orig = _scale_canvas(panel_orig, zoom)
        panel_res = _scale_canvas(panel_res, zoom)
    pw, ph = sw * zoom, sh * zoom

    footer_lines = _probe_footer_lines(result, coords)

    # ---- 宽度：由双面板 + 坐标尺 + 间距决定，另给页脚留最小宽度 ----
    title_text = sheet_title or f"LUT PROOF - {os.path.basename(src.source or 'INPUT')}"
    panel_width_total = MARGIN * 2 + RULER_LEFT * 2 + pw * 2 + PANEL_GAP
    width = max(panel_width_total, 560)
    text_chars = max(40, (width - 2 * MARGIN) // 6)

    # 颜色空间说明按宽度自动换行（完整约定也写在 JSON 报告与 README）
    convention_lines = _wrap_lines(CONVENTION_TEXT, text_chars)
    input_line = (
        f"INPUT {src.width}x{src.height} {src.bit_depth}BIT "
        f"{'RGBA' if src.color_type == COLOR_TYPE_RGBA else 'RGB'}  "
        f"-> OUT {result.out_depth}BIT   OOR MODE={result.mode.upper()}   BG={bg.upper()}"
    )

    # 按实际宽度对页脚做最终换行，再据此计算画布高度，避免底部读数被裁剪
    footer_chars = text_chars
    footer_wrapped: List[str] = []
    for ln in footer_lines:
        footer_wrapped.extend(_wrap_lines(ln, footer_chars))

    # ---- 高度（标题 scale2 占 14px；说明每行 11px；输入行 7px）----
    conv_bottom = MARGIN + 22 + len(convention_lines) * LINE_H
    input_y = conv_bottom + 2
    header_h = (input_y + 10) - MARGIN
    row_top = MARGIN + header_h
    block_h = CAPTION_H + RULER_H + ph
    footer_h = FOOTER_GAP + len(footer_wrapped) * LINE_H + MARGIN
    height = row_top + ROW_GAP + block_h + footer_h

    canvas = Canvas(width, height, background=(247, 247, 247))

    # ---- 标题区 ----
    canvas.text(MARGIN, MARGIN, _fit(title_text, (width - 2 * MARGIN) // 12),
                (20, 20, 20), scale=2)
    for i, ln in enumerate(convention_lines):
        canvas.text(MARGIN, MARGIN + 22 + i * LINE_H, ln, (70, 70, 70), scale=1)
    canvas.text(MARGIN, input_y, input_line, (70, 70, 70), scale=1)

    # ---- 两个面板 ----
    caption_y = row_top + ROW_GAP
    panel_y = caption_y + CAPTION_H + RULER_H
    block0_x = MARGIN
    panel0 = PanelLayout(x=block0_x + RULER_LEFT, y=panel_y, w=pw, h=ph, block_x=block0_x)
    block1_x = panel0.x + pw + PANEL_GAP - RULER_LEFT
    panel1 = PanelLayout(x=block1_x + RULER_LEFT, y=panel_y, w=pw, h=ph, block_x=block1_x)

    cap0 = f"ORIGINAL: {os.path.basename(src.source or 'INPUT.PNG')}"
    chain_name = " > ".join(
        os.path.basename(lut.source) if lut.source else (lut.title or f"LUT{i+1}")
        for i, lut in enumerate(result.luts)
    )
    cap1 = f"RESULT: {chain_name}"
    cap_chars = max(12, (RULER_LEFT + pw) // 6 - 1)
    canvas.text(panel0.block_x, caption_y, _fit(cap0, cap_chars), (15, 15, 15), scale=1)
    canvas.text(panel1.block_x, caption_y, _fit(cap1, cap_chars), (15, 15, 15), scale=1)

    step = nice_step(max(sw, sh)) * zoom
    # 坐标尺按缩放后的像素步长画；标签仍显示源坐标
    _draw_rulers_scaled(canvas, panel0, sw, sh, zoom, nice_step(max(sw, sh)))
    _draw_rulers_scaled(canvas, panel1, sw, sh, zoom, nice_step(max(sw, sh)))

    # 贴面板像素（把合成好的面板 Canvas 拷贝进去）
    _blit(canvas, panel_orig, panel0.x, panel0.y)
    _blit(canvas, panel_res, panel1.x, panel1.y)
    canvas.rect_outline(panel0.x - 1, panel0.y - 1, panel0.x + pw + 1, panel0.y + ph + 1,
                        (35, 35, 35), thickness=1)
    canvas.rect_outline(panel1.x - 1, panel1.y - 1, panel1.x + pw + 1, panel1.y + ph + 1,
                        (35, 35, 35), thickness=1)

    # 中间箭头
    arrow_x = (panel0.x + pw + panel1.x) // 2
    arrow_y = panel_y + ph // 2
    canvas.text(arrow_x - canvas.text_width("->", 2) // 2, arrow_y - 7, "->",
                (50, 50, 50), scale=2)

    # ---- 探针标记（两面板同坐标）----
    marker_meta: List[Dict[str, Any]] = []
    for idx, (mx, my) in enumerate(coords):
        if not (0 <= mx < sw and 0 <= my < sh):
            continue
        tag = f"P{idx}"
        for panel in (panel0, panel1):
            dx = panel.x + mx * zoom
            dy = panel.y + my * zoom
            draw_crosshair(canvas, dx, dy)
            draw_marker_tag(canvas, dx, dy, tag)
        marker_meta.append({"index": idx, "x": mx, "y": my})

    # ---- 页脚（已按宽度换行）----
    fy = panel_y + ph + FOOTER_GAP
    y = fy
    for wrapped in footer_wrapped:
        canvas.text(MARGIN, y, wrapped, (40, 40, 40), scale=1)
        y += LINE_H

    layout = SheetLayout(width=width, height=height,
                         panels={"original": panel0, "result": panel1},
                         markers=marker_meta)
    # 画布尺寸可能因页脚换行比预估高；这里不裁剪（Canvas 已定尺寸），
    # 若内容超出会被 set_px 安全裁剪，正常参数下不会发生。
    return canvas, layout


def _draw_rulers_scaled(canvas: Canvas, panel: PanelLayout, sw: int, sh: int,
                        zoom: int, step_src: int) -> None:
    """画坐标尺；刻度位置按 zoom 缩放，标签用源像素坐标。"""
    px, py = panel.x, panel.y
    pw, ph = panel.w, panel.h
    dark = (90, 90, 90)
    t = 0
    while t <= sw:
        x = px + t * zoom
        canvas.vline(py - 5, py - 1, x, dark)
        label = str(t)
        tw = canvas.text_width(label, 1)
        canvas.text(x - tw // 2, py - RULER_H + 4, label, dark)
        t += step_src
    t = 0
    while t <= sh:
        y = py + t * zoom
        canvas.hline(px - 5, px - 1, y, dark)
        label = str(t)
        tw = canvas.text_width(label, 1)
        canvas.text(px - 8 - tw, y - 3, label, dark)
        t += step_src


def _blit(dst: Canvas, src: Canvas, x0: int, y0: int) -> None:
    for y in range(src.height):
        base_dst = ((y0 + y) * dst.width + x0) * 3
        base_src = y * src.width * 3
        for x in range(src.width * 3):
            dx = base_dst + x
            sx = base_src + x
            if 0 <= (y0 + y) < dst.height and 0 <= x0 + x // 3 < dst.width:
                dst.buf[dx] = src.buf[sx]
