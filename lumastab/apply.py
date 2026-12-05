"""第二遍流水线：逐帧施加修正、统计亮部裁切、生成蒙版与同帧对比片。

- 修正只做按比例的 RGB 同尺度缩放（乘法 LUT），不做通道差异化处理，
  因此普通区域的色相不随修正周期摆动。
- 编码统一 yuv444p（不做色度下采样），最大限度保住色相。
"""

from __future__ import annotations

from fractions import Fraction
from pathlib import Path

from . import font5x7
from .analyze import Analysis, FrameResult
from .config import Box
from .ffutil import RawReader, RawWriter

_CLIP_MARK = bytes(255 if i == 255 else 0 for i in range(256))


def _lut(scale: float) -> bytes:
    """256 项乘法查找表，8 位四舍五入并夹取。"""
    return bytes(min(255, int(i * scale + 0.5)) for i in range(256))


def _sat_plane(plane: bytes) -> int:
    """通道平面转大整数：像素==255 的字节位为 0xFF（小端，第 k 像素落在
    整数第 k 字节，可直接做按字节位运算）。"""
    return int.from_bytes(plane.translate(_CLIP_MARK), "little")


def apply_correction(
    input_path: str | Path,
    output_path: str | Path,
    mask_path: str | Path,
    compare_path: str | Path,
    width: int,
    height: int,
    fps: Fraction,
    boxes: list[Box],
    analysis: Analysis,
    crf: int = 10,
) -> list[int]:
    """返回逐帧“新增裁切像素数”（修正前未饱和、修正后任一通道被压到 255）。"""
    clip_counts: list[int] = []
    n_pix = width * height
    frame_size = n_pix * 3

    with RawReader(input_path, width, height) as reader, \
         RawWriter(output_path, width, height, fps, pix_fmt="yuv444p", crf=crf) as out, \
         RawWriter(mask_path, width, height, fps, input_pix_fmt="gray",
                   codec="ffv1") as mask_w, \
         RawWriter(compare_path, width * 2, height + 28, fps,
                   pix_fmt="yuv444p", crf=crf) as cmp_w:
        f = 0
        while True:
            buf = reader.read_frame()
            if buf is None:
                break
            if f >= len(analysis.results):
                raise RuntimeError("输入帧数多于分析结果，素材可能被改动")
            r: FrameResult = analysis.results[f]
            scale = 1.0 / r.factor if not r.kept and r.factor > 0 else 1.0
            lut = _lut(scale)

            corrected = bytearray(frame_size)
            for ch in range(3):
                corrected[ch::3] = buf[ch::3].translate(lut)

            # 新增裁切蒙版：修正前不饱和、修正后任一通道达到 255。
            # 全程用字节 LUT + 大整数位运算（C 层），无逐像素 Python 循环。
            sat_before = (
                _sat_plane(buf[0::3]) | _sat_plane(buf[1::3])
                | _sat_plane(buf[2::3])
            )
            sat_after = (
                _sat_plane(corrected[0::3]) | _sat_plane(corrected[1::3])
                | _sat_plane(corrected[2::3])
            )
            # 小端字节序下第 k 个像素落在整数第 k 个字节，位与/取反按字节对齐
            full = (1 << (8 * n_pix)) - 1
            new_clip = sat_after & (full ^ sat_before)
            mask = new_clip.to_bytes(n_pix, "little")
            clip_counts.append(mask.count(255))

            mask_w.write_frame(mask)
            out.write_frame(corrected)
            cmp_w.write_frame(
                _build_compare(buf, corrected, width, height, f, r, boxes,
                               mask.count(255) > 0)
            )
            f += 1

    if f != len(analysis.results):
        raise RuntimeError(
            f"帧数不一致：分析 {len(analysis.results)} 帧，实际处理 {f} 帧"
        )
    return clip_counts


def _build_compare(
    original: bytes,
    corrected: bytes,
    width: int,
    height: int,
    frame_no: int,
    r: FrameResult,
    boxes: list[Box],
    has_clip: bool,
) -> bytearray:
    cmp_w, cmp_h = width * 2, height + 28
    frame = bytearray(cmp_w * cmp_h * 3)
    # 左右拼接原片/修正片
    frame[0:width * height * 3] = original
    frame[width * height * 3:2 * width * height * 3] = corrected
    # 标题条
    frame[height * width * 2 * 3:] = bytes([24] * (cmp_w * 28 * 3))

    left = f"ORIG  FRAME {frame_no}"
    right = (
        f"CORRECTED  X{r.factor:.3f}"
        if not r.kept else "CORRECTED  KEPT"
    )
    font5x7.draw_text(frame, cmp_w, cmp_h, left, 8, height + 10,
                      (235, 235, 235), scale=2)
    font5x7.draw_text(frame, cmp_w, cmp_h, right, width + 8, height + 10,
                      (120, 220, 120) if not r.kept else (230, 200, 90), scale=2)

    # 取样框：左片黄框、右片青框
    for box in boxes:
        font5x7.draw_rect(frame, cmp_w, cmp_h,
                          box.x, box.y, box.x + box.w - 1, box.y + box.h - 1,
                          (230, 210, 60))
        font5x7.draw_rect(frame, cmp_w, cmp_h,
                          width + box.x, box.y,
                          width + box.x + box.w - 1, box.y + box.h - 1,
                          (70, 210, 230))
    if has_clip:
        font5x7.draw_text(frame, cmp_w, cmp_h, "CLIP",
                          cmp_w - 70, height + 10, (255, 90, 90), scale=2)
    return frame
