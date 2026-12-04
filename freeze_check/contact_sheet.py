"""核对图：前一帧 + 段内帧 + 后一帧 的三联拼图。

缺省规则：
- 候选从文件第一帧开始 → 前一帧位置放“文件开头缺省”占位图；
- 候选静到文件最后一帧 → 后一帧位置放“文件结尾缺省”占位图；
- ffmpeg 抽帧失败 → 对应位置放“取帧失败”占位图，报告仍能看出是哪一端缺。
抽回的彩色帧会与检测阶段保存的灰度锚点做相似度校验，防止 seek 取错帧。
"""

from __future__ import annotations

import os

from .detector import Candidate, ScanResult
from .ffmpeg_wrap import extract_color_frame
from .imaging import (
    RGBImage,
    draw_rect,
    draw_text,
    new_canvas,
    paste_rgb,
    placeholder,
    rgb_to_gray,
    gray_similarity,
    write_png,
)

MARGIN = 12
GAP = 10
HEADER_H = 26
FOOTER_H = 24
VERIFY_MIN_SIMILARITY = 0.90


def _color_height(src_w: int, src_h: int, out_w: int) -> int:
    # 与 ffmpeg scale=W:-2 的“向下取整到偶数”保持一致
    h = int(src_h * out_w / src_w)
    h += h % 2
    return max(2, h)


def _fetch_panel(result: ScanResult, idx: int | None, missing_label: str,
                 out_w: int, out_h: int, expected_gray: bytes | None,
                 analysis_w: int) -> RGBImage:
    if idx is None:
        return placeholder(out_w, out_h, missing_label)
    meta = result.frames_meta[idx]
    got = extract_color_frame(result.path, idx, meta.pts, out_w)
    if got is None:
        return placeholder(out_w, out_h, "FRAME FETCH FAILED")
    rgb, _w = got
    if len(rgb) != out_w * out_h * 3:
        # 滤镜输出尺寸与推算不符时，按实际长度重算高度
        actual_h = len(rgb) // (out_w * 3)
        if actual_h <= 0:
            return placeholder(out_w, out_h, "FRAME FETCH FAILED")
        out_h = actual_h
    img = RGBImage(bytearray(rgb), out_w, out_h)
    if expected_gray is not None:
        check = rgb_to_gray(rgb, out_w, out_h, analysis_w)
        sim = gray_similarity(check, expected_gray)
        if sim < VERIFY_MIN_SIMILARITY:
            draw_text(img, 4, 4, f"SEEK MISMATCH {sim:.2f}",
                      color=(255, 0, 0), scale=2)
    return img


def _draw_roi(img: RGBImage, result: ScanResult, panel_w: int, panel_h: int) -> None:
    if result.crop is None:
        return
    cx, cy, cw, ch = result.crop
    sx = panel_w / result.width
    sy = panel_h / result.height
    draw_rect(
        img,
        int(cx * sx), int(cy * sy),
        int((cx + cw) * sx) - 1, int((cy + ch) * sy) - 1,
    )


def build_contact_sheet(result: ScanResult, cand: Candidate,
                        gray_frames: list[bytes], out_dir: str,
                        frame_width: int, analysis_w: int) -> str:
    out_w = frame_width
    out_h = _color_height(result.width, result.height, out_w)
    canvas_w = MARGIN * 2 + out_w * 3 + GAP * 2
    canvas_h = HEADER_H + out_h + FOOTER_H + MARGIN * 2
    canvas = new_canvas(canvas_w, canvas_h)

    base = os.path.basename(result.path)
    draw_text(
        canvas, MARGIN, MARGIN,
        f"{base}  #{cand.anchor_index}  {cand.start_time:.2f}S-"
        f"{cand.end_time:.2f}S  {cand.duration:.2f}S  {cand.frame_count}F",
        scale=2,
    )

    panels = [
        (
            cand.anchor_index - 1 if cand.anchor_index > 0 else None,
            "START OF FILE - NO PREV",
            None,
            "PREV",
        ),
        (
            cand.anchor_index,
            "FRAME FETCH FAILED",
            gray_frames[cand.anchor_index],
            "INSIDE",
        ),
        (
            cand.break_index,
            "END OF FILE - NO NEXT",
            None,
            "NEXT",
        ),
    ]

    y = MARGIN + HEADER_H
    for slot, (idx, missing_label, expected, tag) in enumerate(panels):
        x = MARGIN + slot * (out_w + GAP)
        panel = _fetch_panel(
            result, idx, missing_label, out_w, out_h, expected, analysis_w,
        )
        paste_rgb(canvas, bytes(panel.data), panel.w, panel.h, x, y)
        _draw_roi(canvas, result, panel.w, panel.h)
        # 面板边框
        draw_rect(canvas, x, y, x + panel.w - 1, y + panel.h - 1,
                  color=(120, 120, 120), thickness=1)
        # 底部标签：缺省端明确显示 MISSING 与原因，避免出现 F-1 这类误导帧号
        if idx is not None:
            meta = result.frames_meta[idx]
            label = f"{tag} F{idx} T={meta.pts:.2f}S"
        else:
            label = f"{tag} MISSING ({missing_label})"
        draw_text(canvas, x + 2, y + panel.h + 5, label, scale=1)

    os.makedirs(out_dir, exist_ok=True)
    name = (
        f"{os.path.splitext(base)[0]}_cand{cand.anchor_index:06d}.png"
    )
    out_path = os.path.join(out_dir, name)
    write_png(out_path, canvas)
    return out_path
