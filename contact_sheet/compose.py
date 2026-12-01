"""把映射结果合成为接触表 PNG (纯 Python 绘制)。

设计要点:
- 每个格子 = 源帧画面 (默认按源原生宽度, 尽量保文字可读) + 下方标注带;
  标注带不压在画面上, 避免遮挡片中文字;
- 标注逐格写明全局序号、输出时刻、曲线请求源时间、命中帧号与真实边界;
- 同一源帧重复出现时, 格子用琥珀色边框并写明同帧的其它格子位置;
  另有 ``duplicates_sheet.png`` 把每个重复帧的全部出现位置列在一起;
- 查不到的时刻渲染红色 ``NO FRAME`` 占位格, 绝不放相邻帧;
- 格子过多时分页 ``contact_sheet_01.png ...`` (单页时额外写 contact_sheet.png)。
"""

from __future__ import annotations

import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from . import bitmapfont as font
from .gfx import Canvas
from .mapping import (REASON_AFTER_END, REASON_BEFORE_START, REASON_EXTRACT_FAILED,
                      REASON_NO_CURVE, REASON_NO_FRAMES, SlotMapping, duplicate_groups)
from .pngcodec import read_png

C_BG = (13, 15, 21)
C_CARD = (24, 27, 36)
C_TEXT = (232, 235, 242)
C_DIM = (158, 165, 180)
C_CYAN = (125, 211, 252)
C_AMBER = (255, 190, 74)
C_RED = (248, 113, 113)
C_GREEN = (110, 231, 160)
C_PINK = (244, 114, 182)
C_BLUE = (96, 165, 250)

REASON_TEXT = {
    REASON_NO_CURVE: "NO CURVE AT THIS OUT TIME",
    REASON_BEFORE_START: "BEFORE SOURCE START",
    REASON_AFTER_END: "AFTER SOURCE END",
    REASON_NO_FRAMES: "SOURCE HAS NO FRAMES",
    REASON_EXTRACT_FAILED: "EXTRACTION FAILED",
}


def _speed_color(speed: Optional[float]) -> Tuple[int, int, int]:
    if speed is None:
        return C_DIM
    if abs(speed) <= 1e-9:
        return C_AMBER
    return C_PINK if speed < 0 else C_GREEN


def caption_lines(sm: SlotMapping, scale: int, max_width: int) -> List[Tuple[str, Tuple[int, int, int]]]:
    """生成格子标注行 (已按像素宽度折行)。"""
    lines: List[Tuple[str, Tuple[int, int, int]]] = []

    def add(text: str, color: Tuple[int, int, int]) -> None:
        for wrapped in _wrap_ascii(text, max_width, scale):
            lines.append((wrapped, color))

    add(f"#{sm.slot:03d}  OUT {sm.out_time:8.3f}s", C_TEXT)
    if sm.status == "ok":
        add(f"SRC {sm.requested_src_time:8.3f}s  -> F{sm.frame_index:05d}", C_CYAN)
        add(f"EDGE [{sm.boundary_start:7.3f},{sm.boundary_end:7.3f})", C_DIM)
        if sm.peer_slots:
            peers = ",".join(f"#{n:03d}" for n in sm.peer_slots)
            add(f"DUP SAME F{sm.frame_index:05d} AT {peers}", C_AMBER)
        elif sm.near_boundary:
            add("AT FRAME BOUNDARY (EPS SNAP)", C_AMBER)
        elif sm.tail_zone:
            add("TAIL ZONE (LAST FRAMES)", C_AMBER)
        else:
            rate = sm.speed if sm.speed is not None else 0.0
            add(f"SEG {sm.segment_id or '-'}  RATE {rate:+.2f}", _speed_color(sm.speed))
    else:
        reason = REASON_TEXT.get(sm.missing_reason or "", sm.missing_reason or "UNRESOLVED")
        add(f"UNRESOLVED: {reason}", C_RED)
        if sm.requested_src_time is not None:
            add(f"REQUESTED SRC {sm.requested_src_time:.3f}s", C_DIM)
        else:
            add("OUTPUT TIME NOT COVERED BY ANY SEGMENT", C_DIM)
        add("NO NEIGHBOR FRAME USED", C_RED)
    return lines


def _wrap_ascii(text: str, max_width: int, scale: int) -> List[str]:
    if font.text_width(text, scale) <= max_width:
        return [text]
    words = text.split(" ")
    out: List[str] = []
    cur = ""
    for word in words:
        trial = word if not cur else cur + " " + word
        if font.text_width(trial, scale) <= max_width:
            cur = trial
        else:
            if cur:
                out.append(cur)
            # 超长单词硬切
            while font.text_width(word, scale) > max_width and len(word) > 1:
                cut = 1
                while cut < len(word) and font.text_width(word[:cut + 1], scale) <= max_width:
                    cut += 1
                out.append(word[:cut])
                word = word[cut:]
            cur = word
    if cur:
        out.append(cur)
    return out or [""]


def _status_border(sm: SlotMapping) -> Tuple[Tuple[int, int, int], int]:
    if sm.status != "ok":
        return C_RED, 3
    if sm.peer_slots:
        return C_AMBER, 3
    return C_BLUE, 2


def _make_placeholder(cw: int, ch: int, sm: SlotMapping, scale: int) -> Canvas:
    c = Canvas(cw, ch, background=(38, 22, 26))
    c.outline_rect(2, 2, cw - 4, ch - 4, C_RED, thickness=4)
    s_big = max(2, min(5, cw // 140))
    c.draw_text_centered("NO FRAME", cw // 2, ch // 2 - 10 * s_big,
                        scale=s_big, color=C_RED)
    reason = REASON_TEXT.get(sm.missing_reason or "", "UNRESOLVED")
    s2 = max(1, scale)
    for i, line in enumerate(_wrap_ascii(reason, cw - 20, s2)[:2]):
        c.draw_text_centered(line, cw // 2, ch // 2 + 10 + i * 9 * s2,
                             scale=s2, color=(255, 170, 170))
    return c


def _cell_image(sm: SlotMapping, cw: int, ch: int, out_dir: Path) -> Canvas:
    if sm.status != "ok" or sm.slot_file is None:
        return _make_placeholder(cw, ch, sm, 2)
    img_path = out_dir / sm.slot_file
    img = read_png(img_path)
    canvas = Canvas(cw, ch, background=C_CARD)
    method = "box" if cw < img.width and ch < img.height else "bilinear"
    canvas.blit_png(img, 0, 0, dst_w=cw, dst_h=ch, resample=method)
    return canvas


def _effective_cell_width(info: Any, cfg) -> Tuple[int, int]:
    src_w = int(getattr(info, "width", 0) or 0)
    src_h = int(getattr(info, "height", 0) or 0)
    if cfg.cell_width and cfg.cell_width > 0:
        cw = cfg.cell_width
    else:
        cw = src_w or 640
        if cw > cfg.max_cell_width:
            cw = cfg.max_cell_width
    if src_w and src_h:
        ch = max(1, round(src_h * cw / src_w))
    else:
        ch = round(cw * 9 / 16)
    return cw, ch


def _header_lines(plan: Any, slots: List[SlotMapping], page: int, pages: int,
                  page_slots: List[SlotMapping], source_label: str) -> List[str]:
    cfg = plan.sheet
    title = cfg.title or Path(source_label).name or "CONTACT SHEET"
    ok = sum(1 for s in slots if s.status == "ok")
    missing = len(slots) - ok
    dup_frames = len(duplicate_groups(slots))
    rng = f"#{page_slots[0].slot:03d}-#{page_slots[-1].slot:03d}" if page_slots else "-"
    return [
        f"CONTACT SHEET  {title}",
        f"SOURCE {source_label}   PAGE {page}/{pages}   CELLS {rng}   "
        f"TOTAL {len(slots)} OK {ok} MISSING {missing} DUP-FRAMES {dup_frames}",
    ]


def build_contact_sheets(plan: Any, slots: List[SlotMapping], info: Any,
                         out_dir: Path, source_label: Optional[str] = None) -> List[Path]:
    """生成分页接触表, 返回写入的 PNG 路径列表 (含 contact_sheet.png 首页别名)。"""
    cfg = plan.sheet
    out_dir.mkdir(parents=True, exist_ok=True)
    source_label = source_label or plan.source or info.path
    cw, ch = _effective_cell_width(info, cfg)
    ls = max(1, cfg.label_scale)
    line_h = 9 * ls
    cap_pad = 8

    cols = cfg.columns
    if not cols or cols <= 0:
        usable = cfg.max_sheet_width - 2 * cfg.margin + cfg.gap
        cols = max(1, usable // (cw + cfg.gap))
        cols = min(cols, max(1, cfg.cells_per_sheet))

    per_page = max(1, cfg.cells_per_sheet)
    pages = [slots[i:i + per_page] for i in range(0, len(slots), per_page)] or [[]]
    written: List[Path] = []
    generated_at = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")

    for pi, page_slots in enumerate(pages, start=1):
        # 先算每格标注行与行高
        cell_caps: List[List[Tuple[str, Tuple[int, int, int]]]] = []
        for sm in page_slots:
            cell_caps.append(caption_lines(sm, ls, cw))
        cap_heights = [len(lines) * line_h + cap_pad for lines in cell_caps]

        # 按 cols 分行, 行高取该行最大 (画面等高 + 标注)
        rows: List[List[int]] = [list(range(i, min(i + cols, len(page_slots))))
                                 for i in range(0, len(page_slots), cols)]
        row_heights: List[int] = []
        for row in rows:
            row_heights.append(max(ch + cap_heights[k] for k in row))

        sheet_w = 2 * cfg.margin + cols * cw + (cols - 1) * cfg.gap
        header_scale = 3 if sheet_w >= 1600 else 2
        header_h = 9 * header_scale + 9 * 2 + 14 + 18
        legend = ("LEGEND: BLUE BORDER = UNIQUE OK FRAME   AMBER = SAME SOURCE FRAME "
                  "AT MULTIPLE OUT TIMES   RED = UNRESOLVED MOMENT (NO NEIGHBOR FRAME)")
        legend_lines = _wrap_ascii(legend, sheet_w - 2 * cfg.margin, 2)
        footer_h = len(legend_lines) * 18 + 10

        sheet_h = (cfg.margin + header_h + cfg.gap
                   + sum(row_heights) + cfg.gap * max(0, len(rows) - 1)
                   + footer_h + cfg.margin)
        sheet = Canvas(sheet_w, sheet_h, background=C_BG)

        # 页眉
        hx, hy = cfg.margin, cfg.margin
        header_texts = _header_lines(plan, slots, pi, len(pages), page_slots, source_label)
        sheet.draw_text(header_texts[0], hx, hy, scale=header_scale, color=C_TEXT)
        sheet.draw_text(header_texts[1], hx, hy + 9 * header_scale + 6,
                        scale=2, color=C_DIM)
        sheet.draw_text(f"GENERATED {generated_at}  |  FRAME CLOCK = ffprobe PTS SECONDS",
                        hx, hy + 9 * header_scale + 26, scale=1, color=(110, 118, 136))

        # 格子
        y = cfg.margin + header_h
        for ri, row in enumerate(rows):
            x = cfg.margin
            rh = row_heights[ri]
            for k in row:
                sm = page_slots[k]
                border_color, thick = _status_border(sm)
                cell_img = _cell_image(sm, cw, ch, out_dir)
                # 卡片底
                sheet.fill_rect(x - 2, y - 2, cw + 4, ch + 4, C_CARD)
                sheet.blit_png(_canvas_to_pngimg(cell_img), x, y)
                sheet.outline_rect(x - thick // 2, y - thick // 2,
                                   cw + thick, ch + thick, border_color, thickness=thick)
                # 标注
                cy = y + ch + 8
                for text, color in cell_caps[k]:
                    sheet.draw_text(text, x, cy, scale=ls, color=color)
                    cy += line_h
                x += cw + cfg.gap
            y += rh + cfg.gap

        # 页脚图例
        fy = sheet_h - cfg.margin - footer_h
        for line in legend_lines:
            sheet.draw_text(line, cfg.margin, fy, scale=2, color=C_DIM)
            fy += 18

        page_path = out_dir / f"contact_sheet_{pi:02d}.png"
        sheet.to_png(page_path)
        written.append(page_path)

    if len(written) == 1:
        main = out_dir / "contact_sheet.png"
        shutil.copyfile(written[0], main)
        written.insert(0, main)
    return written


def _canvas_to_pngimg(c: Canvas) -> Any:
    from .pngcodec import PNGImage
    return PNGImage(c.w, c.h, 3, c.rgb_bytes())


def build_duplicates_sheet(slots: List[SlotMapping], out_dir: Path,
                           info: Any, cfg: Optional[Any] = None) -> Optional[Path]:
    groups = duplicate_groups(slots)
    if not groups:
        return None
    cfg = cfg or None
    margin, gap = 24, 20
    img_w = 560
    src_w = int(getattr(info, "width", 0) or img_w)
    src_h = int(getattr(info, "height", 0) or 360)
    img_h = round(src_h * img_w / src_w)
    text_scale = 2
    line_h = 18
    block_gap = 28

    blocks: List[Tuple[Any, List[str], int]] = []
    sheet_w = 1760
    text_x = margin + img_w + 28
    text_max_w = sheet_w - text_x - margin
    for g in groups:
        sm0 = next(s for s in slots if s.frame_index == g["frame_index"])
        img_canvas = _cell_image(sm0, img_w, img_h, out_dir)
        lines: List[str] = []
        lines.append(f"FRAME F{g['frame_index']:05d}  PTS {g['frame_pts']:.3f}s  "
                     f"APPEARS {g['count']} TIMES")
        lines.append(f"BOUNDARY [{g['boundary'][0]:.3f},{g['boundary'][1]:.3f})")
        for slot_no, out_t, seg in zip(g["slots"], g["out_times"], g["segments"]):
            lines.append(f"  -> CELL #{slot_no:03d}  OUT T={out_t:8.3f}s  SEG {seg or '-'}")
        wrapped: List[str] = []
        for ln in lines:
            wrapped.extend(_wrap_ascii(ln, text_max_w, text_scale))
        text_h = len(wrapped) * line_h
        block_h = max(img_h, text_h) + 16
        blocks.append((img_canvas, wrapped, block_h))

    header_h = 70
    sheet_h = margin + header_h + sum(b[2] + block_gap for b in blocks) + margin
    sheet = Canvas(sheet_w, sheet_h, background=C_BG)
    sheet.draw_text("DUPLICATE SOURCE FRAMES - EVERY OCCURRENCE IS LISTED",
                    margin, margin, scale=3, color=C_AMBER)
    sheet.draw_text("SAME SOURCE FRAME AT DIFFERENT OUTPUT TIMES; MAIN SHEET MARKS EACH CELL",
                    margin, margin + 30, scale=2, color=C_DIM)
    y = margin + header_h
    for img_canvas, lines, block_h in blocks:
        sheet.fill_rect(margin - 8, y - 8, sheet_w - 2 * margin + 16, block_h + 16, C_CARD)
        sheet.outline_rect(margin - 8, y - 8, sheet_w - 2 * margin + 16, block_h + 16,
                           C_AMBER, thickness=2)
        sheet.blit_png(_canvas_to_pngimg(img_canvas), margin, y)
        ty = y + 4
        for ln in lines:
            color = C_AMBER if ln.startswith("FRAME") else C_TEXT
            sheet.draw_text(ln, text_x, ty, scale=text_scale, color=color)
            ty += line_h
        y += block_h + block_gap
    path = out_dir / "duplicates_sheet.png"
    sheet.to_png(path)
    return path
