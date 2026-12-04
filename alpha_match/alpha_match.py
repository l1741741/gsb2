#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
alpha_match —— 彩色短片 / 灰度遮罩短片的离线核对与 RGBA 合成工具。

设计原则：
  * 只依赖 Python 3 标准库 + 本机 ffmpeg / ffprobe；
  * 两份素材各自放在自己的显示时间轴（ffprobe 给出的 PTS 秒）上；
  * 按彩色帧播放顺序做贪心最近匹配，同一遮罩至多使用一次，等距时按
    (时间差, 遮罩序号) 取最小，结果完全确定；
  * 输出彩色帧顺序的 timeline.csv / mask_timeline.csv / report.json、
    逐帧 RGBA PNG，以及首处错位附近的三栏棋盘格预览图。

用法见同目录 README.md。
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import zlib
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Dict, Iterator, List, Optional, Sequence, Tuple

VERSION = "1.0.0"

# 时间比较的微秒级容差（ffprobe 的 pts_time 只打印 6 位小数）。
TIME_EPS = 1e-6
# 预览轮廓的 alpha 梯度阈值（0..255）。
CONTOUR_GRADIENT = 48


class ToolError(Exception):
    """面向用户的可定位错误：消息里必须带路径 / 取值。"""


# ---------------------------------------------------------------------------
# 数据结构
# ---------------------------------------------------------------------------

@dataclass
class VideoInfo:
    path: Path
    width: int
    height: int
    fps: float
    duration: Optional[float]
    codec: str
    pix_fmt: str
    color_range: Optional[str]
    times: List[float]  # 每帧显示时间（秒），顺序即 ffprobe/解码输出顺序

    @property
    def frame_count(self) -> int:
        return len(self.times)


@dataclass
class Row:
    """一条彩色帧的匹配记录（timeline.csv 的一行）。"""
    color_index: int
    color_time: float
    mask_index: Optional[int] = None
    mask_time_raw: Optional[float] = None
    mask_time_shifted: Optional[float] = None
    delta: Optional[float] = None          # color_time - mask_time_shifted
    status: str = "missing"               # matched | missing
    zone: str = ""                        # before_mask_start | within_mask_span | after_mask_end | no_mask
    reason: str = ""                      # ok | tolerance_exceeded | mask_frames_already_used
    preferred_mask: Optional[int] = None  # 不考虑占用时全局最近的遮罩
    preferred_delta: Optional[float] = None
    tie_break: bool = False
    contested: bool = False
    notes: List[str] = field(default_factory=list)


@dataclass
class OutputPaths:
    out_dir: Path
    timeline: Path
    mask_timeline: Path
    report: Path
    preview: Optional[Path]
    rgba_dir: Path


# ---------------------------------------------------------------------------
# ffmpeg / ffprobe 封装
# ---------------------------------------------------------------------------

def _bin(name: str, override: Optional[str], env_key: str) -> str:
    candidate = override or os.environ.get(env_key) or name
    found = shutil.which(candidate)
    if not found:
        raise ToolError(
            f"找不到可执行程序 {candidate!r}。本工具需要本机安装 ffmpeg 与 ffprobe"
            f"（macOS: brew install ffmpeg），或用 --ffmpeg-bin / --ffprobe-bin 指定路径。"
        )
    return found


def parse_rate(text: Optional[str]) -> float:
    """把 '30/1'、'2997/100'、'N/A' 解析成每秒帧数。"""
    if not text or text == "N/A":
        return 0.0
    try:
        if "/" in text:
            num, den = text.split("/", 1)
            den_f = float(den)
            if den_f == 0:
                return 0.0
            return float(num) / den_f
        return float(text)
    except (ValueError, ZeroDivisionError):
        return 0.0


def probe_video(path: str | os.PathLike[str], ffprobe_bin: str) -> VideoInfo:
    p = Path(path).expanduser()
    if not p.is_file():
        raise ToolError(f"输入素材不存在或不是文件: {p}")
    cmd = [
        ffprobe_bin, "-v", "error", "-select_streams", "v:0",
        "-show_streams", "-show_frames", "-of", "json", str(p),
    ]
    try:
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    except OSError as exc:
        raise ToolError(f"无法执行 ffprobe（{ffprobe_bin}）: {exc}") from exc
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", "replace").strip()
        raise ToolError(f"ffprobe 读取失败: {p}\n{err or '（无错误输出）'}")
    try:
        data = json.loads(proc.stdout.decode("utf-8", "replace"))
    except json.JSONDecodeError as exc:
        raise ToolError(f"ffprobe 输出无法解析: {p}: {exc}") from exc

    streams = data.get("streams") or []
    if not streams:
        raise ToolError(f"文件中没有视频流（要求 MP4 或 MOV 视频）: {p}")
    s = streams[0]
    try:
        width = int(s["width"])
        height = int(s["height"])
    except (KeyError, TypeError, ValueError) as exc:
        raise ToolError(f"ffprobe 未能给出画面宽高: {p}") from exc
    if width <= 0 or height <= 0:
        raise ToolError(f"画面尺寸非法（{width}x{height}）: {p}")

    fps = parse_rate(s.get("r_frame_rate")) or parse_rate(s.get("avg_frame_rate")) or 30.0
    duration = None
    try:
        duration = float(s.get("duration")) if s.get("duration") not in (None, "N/A") else None
    except (TypeError, ValueError):
        duration = None

    times: List[float] = []
    pts_ok = True
    for fr in data.get("frames", []):
        raw_pts = fr.get("pts_time")
        try:
            times.append(float(raw_pts))
        except (TypeError, ValueError):
            pts_ok = False
            times.append(0.0)
    if not times:
        nb = s.get("nb_frames")
        try:
            count = int(nb) if nb not in (None, "N/A") else 0
        except (TypeError, ValueError):
            count = 0
        if count <= 0 and duration:
            count = max(1, round(duration * fps))
        if count <= 0:
            raise ToolError(f"无法确定帧数与时间轴: {p}")
        times = [i / fps for i in range(count)]
    elif not pts_ok:
        # 部分帧缺 PTS：退化为按帧率等间隔放置（仍保留帧数）。
        times = [i / fps for i in range(len(times))]
    else:
        # 规范化：极小的负 PTS 平移到 0（部分编辑列表素材），保持相对间隔。
        t0 = times[0]
        if t0 < 0:
            times = [t - t0 for t in times]

    return VideoInfo(
        path=p.resolve(),
        width=width,
        height=height,
        fps=fps,
        duration=duration,
        codec=str(s.get("codec_name") or "unknown"),
        pix_fmt=str(s.get("pix_fmt") or "unknown"),
        color_range=s.get("color_range"),
        times=times,
    )


def _read_exact(stream, n: int) -> bytes:
    chunks: List[bytes] = []
    remaining = n
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def iter_raw_frames(
    path: Path, ffmpeg_bin: str, pix_fmt: str, width: int, height: int
) -> Iterator[Tuple[int, bytes]]:
    """以原始字节流逐帧解码视频。

    pix_fmt='rgb24' 时每帧 width*height*3 字节；'gray' 时每帧 width*height 字节。
    帧序号与 probe_video().times 的下标一致（同为 ffprobe/ffmpeg 解码输出顺序）。
    """
    bpp = 3 if pix_fmt == "rgb24" else 1
    frame_size = width * height * bpp
    cmd = [
        ffmpeg_bin, "-hide_banner", "-loglevel", "error",
        "-i", str(path), "-an",
        "-f", "rawvideo", "-pix_fmt", pix_fmt, "-",
    ]
    proc = subprocess.Popen(
        cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        bufsize=0,
    )
    err_chunks: List[bytes] = []

    def _drain_stderr() -> None:
        assert proc.stderr is not None
        try:
            while True:
                block = proc.stderr.read(65536)
                if not block:
                    break
                err_chunks.append(block)
        except OSError:
            pass

    drainer = threading.Thread(target=_drain_stderr, daemon=True)
    drainer.start()
    index = 0
    try:
        assert proc.stdout is not None
        while True:
            data = _read_exact(proc.stdout, frame_size)
            if not data:
                break
            if len(data) != frame_size:
                raise ToolError(
                    f"ffmpeg 解码 {path} 时第 {index} 帧数据不完整："
                    f"期望 {frame_size} 字节，实际 {len(data)} 字节"
                )
            yield index, data
            index += 1
    finally:
        try:
            if proc.stdout is not None:
                proc.stdout.close()
        except OSError:
            pass
        rc = proc.wait()
        drainer.join(timeout=2)
        if rc != 0:
            err = b"".join(err_chunks).decode("utf-8", "replace").strip()
            raise ToolError(
                f"ffmpeg 解码失败（exit={rc}）: {path}\n{err or '（无错误输出）'}"
            )


def extract_raw_range(
    path: Path, ffmpeg_bin: str, pix_fmt: str, width: int, height: int,
    start: int, end: int,
) -> List[bytes]:
    """抽取闭区间 [start, end] 的帧为原始字节列表（供预览使用）。"""
    if end < start or start < 0:
        raise ToolError(f"预览帧区间非法: start={start} end={end}")
    bpp = 3 if pix_fmt == "rgb24" else 1
    frame_size = width * height * bpp
    # 转义逗号：filtergraph 中逗号是滤镜分隔符。
    vf = f"select=between(n\\,{start}\\,{end})"
    cmd = [
        ffmpeg_bin, "-hide_banner", "-loglevel", "error",
        "-i", str(path), "-an",
        "-vf", vf, "-fps_mode", "passthrough",
        "-f", "rawvideo", "-pix_fmt", pix_fmt, "-",
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", "replace").strip()
        raise ToolError(f"ffmpeg 抽取预览帧失败: {path} [{start}..{end}]\n{err}")
    out = proc.stdout
    expected = (end - start + 1) * frame_size
    if len(out) < frame_size:
        return []
    frames = [out[i:i + frame_size] for i in range(0, len(out) - frame_size + 1, frame_size)]
    if len(frames) != end - start + 1:
        # 不致命：素材可能比区间短；调用方按 start+下标 映射并做越界保护。
        pass
    return frames


# ---------------------------------------------------------------------------
# 时间轴匹配（核心规则）
# ---------------------------------------------------------------------------

def _zone_of(ct: float, shifted_mask_times: Sequence[float]) -> str:
    if not shifted_mask_times:
        return "no_mask"
    if ct < shifted_mask_times[0] - TIME_EPS:
        return "before_mask_start"
    if ct > shifted_mask_times[-1] + TIME_EPS:
        return "after_mask_end"
    return "within_mask_span"


def match_timelines(
    color_times: Sequence[float],
    mask_times: Sequence[float],
    offset: float,
    tolerance: float,
) -> Tuple[List[Row], List[bool], List[Optional[int]]]:
    """按彩色播放顺序贪心匹配。

    规则（与 README 一致，改动前请先看 tests/test_alpha_match.py）：
      1. 遮罩显示时间先加带符号偏移：m'_j = m_j + offset；
      2. 对每个彩色帧 C_i（按时间/序号升序），在“尚未使用”的遮罩中，
         取 |c_i - m'_j| 最小且 <= tolerance 的一个；
      3. 距离相同（等距）时取遮罩序号更小者 —— 结果唯一确定；
      4. 每个遮罩最多被一个彩色帧使用；
      5. 全局最近遮罩若已被前面的彩色帧占用，记 contested；
         窗口内没有可用遮罩时记 missing 并给出原因。

    返回 rows、mask_used[j]、mask_owner[j]（占用它的彩色帧序号）。
    """
    m_shift = [t + offset for t in mask_times]
    n_c = len(color_times)
    n_m = len(m_shift)
    used = [False] * n_m
    owner: List[Optional[int]] = [None] * n_m
    rows: List[Row] = []

    for ci, ct in enumerate(color_times):
        row = Row(color_index=ci, color_time=ct, zone=_zone_of(ct, m_shift))

        # 全局最近（不考虑占用）—— 用于暴露竞争。
        pref: Optional[int] = None
        pref_key: Optional[Tuple[float, int]] = None
        for j, mt in enumerate(m_shift):
            key = (abs(ct - mt), j)
            if pref_key is None or key < pref_key:
                pref_key = key
                pref = j
        if pref is not None and pref_key is not None:
            row.preferred_mask = pref
            row.preferred_delta = ct - m_shift[pref]
        # 注意：必须在把 chosen 标记为 used 之前判断“全局最近者是否已被占用”。
        pref_already_used = pref is not None and used[pref]

        # 可用（未使用）且在容差内的候选，按 (距离, 序号) 排序。
        candidates = [
            j for j in range(n_m)
            if not used[j] and abs(ct - m_shift[j]) <= tolerance + TIME_EPS
        ]
        if candidates:
            chosen = min(candidates, key=lambda j: (abs(ct - m_shift[j]), j))
            d = abs(ct - m_shift[chosen])
            tied = [
                j for j in candidates
                if j != chosen and abs(abs(ct - m_shift[j]) - d) <= TIME_EPS
            ]
            row.mask_index = chosen
            row.mask_time_raw = mask_times[chosen]
            row.mask_time_shifted = m_shift[chosen]
            row.delta = ct - m_shift[chosen]
            row.status = "matched"
            row.reason = "ok"
            if tied:
                row.tie_break = True
                row.notes.append("tie_break:equidistant_earlier_mask_index")
            if pref is not None and pref != chosen:
                # 全局最近者不是本次分配者：它已被更早的彩色帧占用（竞争成功方）。
                row.contested = True
                row.notes.append(f"contested:preferred_mask_{pref}_already_used")
            used[chosen] = True
            owner[chosen] = ci
        else:
            row.status = "missing"
            in_window = [
                j for j in range(n_m)
                if abs(ct - m_shift[j]) <= tolerance + TIME_EPS
            ]
            if not in_window:
                row.reason = "tolerance_exceeded"
            elif all(used[j] for j in in_window):
                row.reason = "mask_frames_already_used"
            else:  # 理论上不会到达：in_window 中必有未使用者
                row.reason = "no_available_mask"
            if pref_already_used:
                # 本帧全局最近的遮罩被更早的彩色帧拿走 —— 竞争失败。
                row.contested = True
                row.notes.append(f"contested:preferred_mask_{pref}_already_used")
            row.notes.append(f"missing:{row.reason}")
        rows.append(row)

    return rows, used, owner


@dataclass
class MaskAuditRow:
    mask_index: int
    mask_time: float
    mask_time_shifted: float
    used: bool
    used_by_color_index: Optional[int]
    category: str   # matched | early_head | extra_tail | unused_middle
    run_id: str


def build_mask_audit(
    mask_times: Sequence[float],
    offset: float,
    used: Sequence[bool],
    owner: Sequence[Optional[int]],
    color_times: Sequence[float],
) -> Tuple[List[MaskAuditRow], List[dict]]:
    """逐遮罩分类，并把连续的未使用段聚成 run（“整段”可直接读出）。"""
    m_shift = [t + offset for t in mask_times]
    audit: List[MaskAuditRow] = []
    for j, mt in enumerate(mask_times):
        if used[j]:
            cat = "matched"
        elif not color_times:
            cat = "unused_middle"
        elif m_shift[j] < color_times[0] - TIME_EPS:
            cat = "early_head"          # 遮罩早到（头部多出）
        elif m_shift[j] > color_times[-1] + TIME_EPS:
            cat = "extra_tail"          # 遮罩末尾多出整段
        else:
            cat = "unused_middle"       # 时间跨度内未被使用（竞争/空档）
        audit.append(MaskAuditRow(
            mask_index=j, mask_time=mt, mask_time_shifted=m_shift[j],
            used=bool(used[j]), used_by_color_index=owner[j],
            category=cat, run_id="",
        ))

    runs: List[dict] = []
    j = 0
    n = len(audit)
    run_counters: Dict[str, int] = {}
    while j < n:
        cat = audit[j].category
        if cat == "matched":
            j += 1
            continue
        k = j
        while k + 1 < n and audit[k + 1].category == cat:
            k += 1
        run_counters[cat] = run_counters.get(cat, 0) + 1
        run_id = f"{cat}_run_{run_counters[cat]}"
        for q in range(j, k + 1):
            audit[q].run_id = run_id
        runs.append({
            "run_id": run_id,
            "category": cat,
            "start_mask_index": j,
            "end_mask_index": k,
            "count": k - j + 1,
            "start_mask_time": audit[j].mask_time,
            "end_mask_time": audit[k].mask_time,
            "start_shifted_time": audit[j].mask_time_shifted,
            "end_shifted_time": audit[k].mask_time_shifted,
        })
        j = k + 1
    return audit, runs


def choose_first_mismatch(rows: Sequence[Row]) -> Tuple[int, str]:
    """返回预览锚点彩色帧序号与类型。

    优先级（按彩色顺序遇到的第一个任意异常）：
      missing > contested > tie_break > 可测时间差(>1ms) > 全部对齐(锚点 0)。
    """
    for r in rows:
        if r.status == "missing":
            return r.color_index, "missing"
    for r in rows:
        if r.contested:
            return r.color_index, "contention"
    for r in rows:
        if r.tie_break:
            return r.color_index, "equidistant_tie"
    for r in rows:
        if r.delta is not None and abs(r.delta) > 1e-3:
            return r.color_index, "timing_offset"
    return 0, "aligned"


# ---------------------------------------------------------------------------
# 灰度范围 / 反相 / RGBA 组装 / PNG 写出
# ---------------------------------------------------------------------------

def resolve_range(args: argparse.Namespace) -> Tuple[int, int]:
    """根据 --mask-range 与显式端点确定黑/白端点（8-bit 灰度 0..255）。"""
    mode = args.mask_range
    if mode == "full":
        black, white = 0, 255
    elif mode == "limited":
        black, white = 16, 235  # BT.601/709 8-bit 有限范围
    else:  # custom
        if args.mask_black is None or args.mask_white is None:
            raise ToolError(
                "灰度范围非法：--mask-range custom 必须同时提供 "
                "--mask-black 与 --mask-white（整数 0..255，且 black < white）。"
            )
        black, white = args.mask_black, args.mask_white
    if args.mask_black is not None and mode != "custom":
        black = args.mask_black
    if args.mask_white is not None and mode != "custom":
        white = args.mask_white
    if not (isinstance(black, int) and isinstance(white, int)
            and 0 <= black <= 255 and 0 <= white <= 255):
        raise ToolError(
            f"灰度范围非法：端点必须是 0..255 的整数，收到 "
            f"--mask-black={black!r} --mask-white={white!r}。"
        )
    if black >= white:
        raise ToolError(
            f"灰度范围非法：--mask-black={black} 必须严格小于 --mask-white={white}"
            f"（全范围常用 0/255，有限范围常用 16/235）。"
        )
    return black, white


def build_alpha_lut(black: int, white: int, invert: bool) -> bytes:
    """256 项查找表：灰度 g -> alpha(0..255)，含范围映射、四舍五入与反相。"""
    span = white - black
    lut = bytearray(256)
    for g in range(256):
        v = g - black
        if v <= 0:
            a = 0
        elif v >= span:
            a = 255
        else:
            # round-half-up：floor((v*255)/span + 0.5)
            a = (2 * v * 255 + span) // (2 * span)
        if invert:
            a = 255 - a
        lut[g] = a
    return bytes(lut)


def assemble_rgba(rgb: bytes, gray: bytes, lut: bytes) -> bytes:
    """rgb24 + gray8 -> RGBA。利用切片赋值在 C 层完成通道交织。"""
    n_pixels = len(rgb) // 3
    if len(gray) != n_pixels:
        raise ToolError(f"帧像素数不一致：rgb={len(rgb)} 字节，gray={len(gray)} 字节")
    alpha = gray.translate(lut)
    rgba = bytearray(n_pixels * 4)
    rgba[0::4] = rgb[0::3]
    rgba[1::4] = rgb[1::3]
    rgba[2::4] = rgb[2::3]
    rgba[3::4] = alpha
    return bytes(rgba)


def _png_chunk(kind: bytes, data: bytes) -> bytes:
    chunk = kind + data
    return (
        struct.pack(">I", len(data))
        + chunk
        + struct.pack(">I", zlib.crc32(chunk) & 0xFFFFFFFF)
    )


def encode_png(width: int, height: int, pixels: bytes, color_type: int) -> bytes:
    """纯标准库 PNG 编码（8-bit，扫描线过滤类型 0）。color_type: 2=RGB, 6=RGBA。"""
    channels = 4 if color_type == 6 else 3
    expected = width * height * channels
    if len(pixels) != expected:
        raise ToolError(
            f"PNG 像素缓冲长度错误：期望 {expected}，实际 {len(pixels)} "
            f"（{width}x{height}, color_type={color_type}）"
        )
    stride = width * channels
    raw = bytearray((stride + 1) * height)
    for y in range(height):
        off = y * (stride + 1)
        raw[off] = 0  # filter: None
        raw[off + 1:off + 1 + stride] = pixels[y * stride:(y + 1) * stride]
    compressed = zlib.compress(bytes(raw), level=6)
    ihdr = struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", compressed)
        + _png_chunk(b"IEND", b"")
    )


def write_png(path: Path, width: int, height: int, pixels: bytes, color_type: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(encode_png(width, height, pixels, color_type))


def scale_nearest(src: bytes, width: int, height: int, factor: int, channels: int) -> Tuple[int, int, bytes]:
    """整数倍最近邻下采样（factor>=1），返回 (nw, nh, out)。"""
    factor = max(1, factor)
    nw, nh = width // factor, height // factor
    if nw == 0 or nh == 0:
        raise ToolError(f"预览缩放后尺寸为 0：{width}x{height} factor={factor}")
    out = bytearray(nw * nh * channels)
    for y in range(nh):
        sy = y * factor
        for x in range(nw):
            sx = x * factor
            si = (sy * width + sx) * channels
            di = (y * nw + x) * channels
            out[di:di + channels] = src[si:si + channels]
    return nw, nh, bytes(out)


# ---------------------------------------------------------------------------
# 5x7 点阵字体（仅用于预览图内的英文标注）
# ---------------------------------------------------------------------------

FONT: Dict[str, List[str]] = {
    " ": ["     "] * 7,
    "A": ["  #  ", " # # ", "#   #", "#   #", "#####", "#   #", "#   #"],
    "B": ["#### ", "#   #", "#   #", "#### ", "#   #", "#   #", "#### "],
    "C": [" ####", "#    ", "#    ", "#    ", "#    ", "#    ", " ####"],
    "D": ["#### ", "#   #", "#   #", "#   #", "#   #", "#   #", "#### "],
    "E": ["#####", "#    ", "#    ", "#### ", "#    ", "#    ", "#####"],
    "F": ["#####", "#    ", "#    ", "#### ", "#    ", "#    ", "#    "],
    "G": [" ####", "#    ", "#    ", "#  ##", "#   #", "#   #", " ####"],
    "H": ["#   #", "#   #", "#   #", "#####", "#   #", "#   #", "#   #"],
    "I": ["#####", "  #  ", "  #  ", "  #  ", "  #  ", "  #  ", "#####"],
    "J": ["#####", "  #  ", "  #  ", "  #  ", "  #  ", "# #  ", " ##  "],
    "K": ["#   #", "#  # ", "# #  ", "##   ", "# #  ", "#  # ", "#   #"],
    "L": ["#    ", "#    ", "#    ", "#    ", "#    ", "#    ", "#####"],
    "M": ["#   #", "## ##", "# # #", "#   #", "#   #", "#   #", "#   #"],
    "N": ["#   #", "##  #", "# # #", "#  ##", "#   #", "#   #", "#   #"],
    "O": [" ### ", "#   #", "#   #", "#   #", "#   #", "#   #", " ### "],
    "P": ["#### ", "#   #", "#   #", "#### ", "#    ", "#    ", "#    "],
    "Q": [" ### ", "#   #", "#   #", "#   #", "# # #", "#  # ", " ## #"],
    "R": ["#### ", "#   #", "#   #", "#### ", "# #  ", "#  # ", "#   #"],
    "S": [" ####", "#    ", "#    ", " ### ", "    #", "    #", "#### "],
    "T": ["#####", "  #  ", "  #  ", "  #  ", "  #  ", "  #  ", "  #  "],
    "U": ["#   #", "#   #", "#   #", "#   #", "#   #", "#   #", " ### "],
    "V": ["#   #", "#   #", "#   #", "#   #", "#   #", " # # ", "  #  "],
    "W": ["#   #", "#   #", "#   #", "# # #", "# # #", "## ##", "#   #"],
    "X": ["#   #", "#   #", " # # ", "  #  ", " # # ", "#   #", "#   #"],
    "Y": ["#   #", "#   #", " # # ", "  #  ", "  #  ", "  #  ", "  #  "],
    "Z": ["#####", "    #", "   # ", "  #  ", " #   ", "#    ", "#####"],
    "0": [" ### ", "#   #", "#  ##", "# # #", "##  #", "#   #", " ### "],
    "1": ["  #  ", " ##  ", "  #  ", "  #  ", "  #  ", "  #  ", " ### "],
    "2": [" ### ", "#   #", "    #", "   # ", "  #  ", " #   ", "#####"],
    "3": [" ### ", "#   #", "    #", "  ## ", "    #", "#   #", " ### "],
    "4": ["   # ", "  ## ", " # # ", "#  # ", "#####", "   # ", "   # "],
    "5": ["#####", "#    ", "#### ", "    #", "    #", "#   #", " ### "],
    "6": ["  ## ", " #   ", "#    ", "#### ", "#   #", "#   #", " ### "],
    "7": ["#####", "    #", "   # ", "  #  ", " #   ", "#    ", "#    "],
    "8": [" ### ", "#   #", "#   #", " ### ", "#   #", "#   #", " ### "],
    "9": [" ### ", "#   #", "#   #", " ####", "    #", "   # ", " ##  "],
    ".": ["     ", "     ", "     ", "     ", "     ", " ##  ", " ##  "],
    ",": ["     ", "     ", "     ", "     ", " ##  ", " ##  ", " #   "],
    ":": ["     ", " ##  ", " ##  ", "     ", " ##  ", " ##  ", "     "],
    "-": ["     ", "     ", "     ", "#####", "     ", "     ", "     "],
    "_": ["     ", "     ", "     ", "     ", "     ", "     ", "#####"],
    "+": ["     ", "  #  ", "  #  ", "#####", "  #  ", "  #  ", "     "],
    "=": ["     ", "     ", "#####", "     ", "#####", "     ", "     "],
    "/": ["    #", "    #", "   # ", "  #  ", " #   ", "#    ", "#    "],
    "#": [" # # ", " # # ", "#####", " # # ", "#####", " # # ", " # # "],
    "(": ["  #  ", " #   ", "#    ", "#    ", "#    ", " #   ", "  #  "],
    ")": ["  #  ", "   # ", "    #", "    #", "    #", "   # ", "  #  "],
    "%": ["#   #", "#  # ", "   # ", "  #  ", " #   ", "#  # ", "#   #"],
    "!": ["  #  ", "  #  ", "  #  ", "  #  ", "  #  ", "     ", "  #  "],
    "?": [" ### ", "#   #", "    #", "   # ", "  #  ", "     ", "  #  "],
    "[": [" ### ", " #   ", " #   ", " #   ", " #   ", " #   ", " ### "],
    "]": [" ### ", "   # ", "   # ", "   # ", "   # ", "   # ", " ### "],
    "|": ["  #  ", "  #  ", "  #  ", "  #  ", "  #  ", "  #  ", "  #  "],
}


class Canvas:
    def __init__(self, width: int, height: int, bg: Tuple[int, int, int] = (28, 28, 34)):
        self.w = width
        self.h = height
        self.buf = bytearray(bytes(bg) * (width * height))

    def px(self, x: int, y: int, color: Tuple[int, int, int]) -> None:
        if 0 <= x < self.w and 0 <= y < self.h:
            i = (y * self.w + x) * 3
            self.buf[i] = color[0]
            self.buf[i + 1] = color[1]
            self.buf[i + 2] = color[2]

    def rect(self, x: int, y: int, w: int, h: int, color: Tuple[int, int, int]) -> None:
        for yy in range(max(0, y), min(self.h, y + h)):
            for xx in range(max(0, x), min(self.w, x + w)):
                self.px(xx, yy, color)

    def outline(self, x: int, y: int, w: int, h: int, color: Tuple[int, int, int], thick: int = 1) -> None:
        for t in range(thick):
            self.rect(x - t, y - t, w + 2 * t, 1, color)
            self.rect(x - t, y + h - 1 + t, w + 2 * t, 1, color)
            self.rect(x - t, y - t, 1, h + 2 * t, color)
            self.rect(x + w - 1 + t, y - t, 1, h + 2 * t, color)

    def blit(self, src: bytes, sw: int, sh: int, channels: int, dx: int, dy: int) -> None:
        for y in range(sh):
            dst_y = dy + y
            if not (0 <= dst_y < self.h):
                continue
            row_src = y * sw * channels
            row_dst = dst_y * self.w * 3 + dx * 3
            if dx < 0:
                skip = -dx * channels
                src_off = row_src + skip
                dst_off = row_dst
                count = min(sw + dx, self.w) * channels
            else:
                src_off = row_src
                dst_off = row_dst
                count = min(sw, self.w - dx) * channels
            if count <= 0:
                continue
            if channels == 3:
                self.buf[dst_off:dst_off + count] = src[src_off:src_off + count]
            else:  # gray -> RGB 复制
                for x in range(min(sw, self.w - dx)):
                    g = src[row_src + x]
                    i = (dst_y * self.w + dx + x) * 3
                    self.buf[i] = self.buf[i + 1] = self.buf[i + 2] = g

    def text_size(self, text: str, scale: int = 2) -> Tuple[int, int]:
        if not text:
            return 0, 7 * scale
        return len(text) * 6 * scale - scale, 7 * scale

    def text(self, x: int, y: int, text: str, color: Tuple[int, int, int], scale: int = 2,
            shadow: Optional[Tuple[int, int, int]] = None) -> int:
        """绘制文本，返回结束 x。不支持的字符按空格处理。"""
        cx = x
        for ch in text.upper():
            glyph = FONT.get(ch, FONT[" "])
            if shadow is not None:
                self._draw_glyph(cx + scale, y + scale, glyph, shadow, scale)
            self._draw_glyph(cx, y, glyph, color, scale)
            cx += 6 * scale
        return cx - scale

    def _draw_glyph(self, x: int, y: int, glyph: Sequence[str], color: Tuple[int, int, int], scale: int) -> None:
        for row, line in enumerate(glyph):
            for col, ch in enumerate(line):
                if ch == "#":
                    self.rect(x + col * scale, y + row * scale, scale, scale, color)

    def to_png(self) -> bytes:
        return encode_png(self.w, self.h, bytes(self.buf), color_type=2)


def alpha_contour(alpha: bytes, pw: int, ph: int) -> set:
    """返回 alpha 梯度越过阈值的边界像素坐标集合。"""
    edge = set()
    for y in range(ph):
        base = y * pw
        for x in range(pw):
            a = alpha[base + x]
            if x + 1 < pw and abs(a - alpha[base + x + 1]) > CONTOUR_GRADIENT:
                edge.add((x, y))
            if y + 1 < ph and abs(a - alpha[base + pw + x]) > CONTOUR_GRADIENT:
                edge.add((x, y))
    return edge


def composite_checker(color_rgb: bytes, alpha: bytes, pw: int, ph: int, cell: int = 8) -> bytes:
    """把 RGBA 合成到棋盘格上，输出 RGB。"""
    out = bytearray(pw * ph * 3)
    for y in range(ph):
        for x in range(pw):
            i = y * pw + x
            a = alpha[i]
            checker = 204 if ((x // cell + y // cell) & 1) else 255
            r = (color_rgb[i * 3] * a + checker * (255 - a)) // 255
            g = (color_rgb[i * 3 + 1] * a + checker * (255 - a)) // 255
            b = (color_rgb[i * 3 + 2] * a + checker * (255 - a)) // 255
            o = i * 3
            out[o] = r
            out[o + 1] = g
            out[o + 2] = b
    return bytes(out)


def build_contact_sheet(
    window_rows: Sequence[Row],
    color_frames: Dict[int, bytes],
    mask_frames: Dict[int, bytes],
    width: int,
    height: int,
    lut: bytes,
    title: str,
    panel_max_w: int = 420,
) -> bytes:
    """生成三栏（原画面 / 遮罩 / 棋盘格合成+边界）接触表 PNG 字节。"""
    factor = max(1, (width + panel_max_w - 1) // panel_max_w)
    pw, ph = width // factor, height // factor

    margin = 14
    gap = 14
    title_h = 26
    caption_h = 12   # 面板内小字
    label_h = 20
    row_gap = 12
    sheet_w = 2 * margin + 3 * pw + 2 * gap
    sheet_h = (
        margin + title_h
        + len(window_rows) * (label_h + ph)
        + max(0, len(window_rows) - 1) * row_gap
        + margin
    )
    canvas = Canvas(sheet_w, sheet_h)
    canvas.text(margin, margin, title, (255, 214, 90), scale=2, shadow=(0, 0, 0))

    panel_x = [margin, margin + pw + gap, margin + 2 * (pw + gap)]
    captions = ["ORIGINAL COLOR", "GRAY MASK", "COMPOSITE ON CHECKER"]
    y_cursor = margin + title_h

    short_reason = {
        "tolerance_exceeded": "TOL-EXCEEDED",
        "mask_frames_already_used": "MASK-ALREADY-USED",
        "no_available_mask": "NO-AVAILABLE",
        "ok": "OK",
    }
    for r in window_rows:
        ci = r.color_index
        label = f"C{ci:04d} t={r.color_time:.3f}s "
        if r.status == "matched" and r.mask_index is not None:
            label += f"M{r.mask_index:04d} d={r.delta * 1000:+.1f}ms"
            if r.contested:
                label += " [CONTENTION]"
            elif r.tie_break:
                label += " [TIE]"
        else:
            label += f"MISSING {short_reason.get(r.reason, r.reason)}"
            if r.contested and r.preferred_mask is not None:
                label += f" PREF-M{r.preferred_mask:04d}"
        label_color = (255, 96, 96) if r.status == "missing" or r.contested else (220, 224, 235)
        label_scale = 2 if canvas.text_size(label, 2)[0] <= sheet_w - 2 * margin else 1
        canvas.text(margin, y_cursor + (2 if label_scale == 1 else 0), label,
                    label_color, scale=label_scale, shadow=(0, 0, 0))
        y_panel = y_cursor + label_h

        # ---- 面板 A：原彩色画面 + 所用遮罩边界（黄色，便于对比边缘错位）----
        rgb_native = color_frames.get(ci)
        rgb_scaled = b""
        if rgb_native is not None:
            _, _, rgb_scaled = scale_nearest(rgb_native, width, height, factor, 3)
            canvas.blit(rgb_scaled, pw, ph, 3, panel_x[0], y_panel)
        else:
            canvas.rect(panel_x[0], y_panel, pw, ph, (40, 40, 48))
        canvas.outline(panel_x[0], y_panel, pw, ph, (110, 112, 128))

        # ---- 实际分配给本彩色帧的遮罩 alpha（与导出 PNG 完全一致）----
        alpha_assigned = bytes(pw * ph)  # 缺失帧 = 全透明，绝不借用候选/上一帧
        if r.mask_index is not None and r.mask_index in mask_frames:
            _, _, gray_assigned = scale_nearest(
                mask_frames[r.mask_index], width, height, factor, 1)
            alpha_assigned = gray_assigned.translate(lut)

        # ---- 面板 B：展示遮罩本身。命中行展示分配帧；缺失行只展示“全局最近
        #      候选”作诊断，并用红框标明它并未被使用。----
        shown_index: Optional[int] = None
        if r.mask_index is not None and r.mask_index in mask_frames:
            shown_index = r.mask_index
            gray_shown = gray_assigned
            alpha_shown = alpha_assigned
        elif r.preferred_mask is not None and r.preferred_mask in mask_frames:
            shown_index = r.preferred_mask
            _, _, gray_shown = scale_nearest(
                mask_frames[shown_index], width, height, factor, 1)
            alpha_shown = gray_shown.translate(lut)
        else:
            gray_shown = None
            alpha_shown = bytes(pw * ph)

        if gray_shown is not None:
            canvas.blit(gray_shown, pw, ph, 1, panel_x[1], y_panel)
            for (ex, ey) in alpha_contour(alpha_shown, pw, ph):
                canvas.px(panel_x[1] + ex, y_panel + ey, (0, 235, 255))
            border_color = (255, 80, 80) if r.status == "missing" else (110, 112, 128)
            canvas.outline(panel_x[1], y_panel, pw, ph, border_color)
            if r.status == "missing":
                tag = f"PREFERRED M{shown_index:04d} NOT USED"
                ts = 1 if canvas.text_size(tag, 1)[0] <= pw - 4 else 0
                if ts:
                    canvas.text(panel_x[1] + 2, y_panel + ph - 10, tag,
                                (255, 120, 120), scale=1, shadow=(0, 0, 0))
        else:
            canvas.rect(panel_x[1], y_panel, pw, ph, (18, 18, 22))
            tw, th = canvas.text_size("NO MASK", scale=2)
            canvas.text(panel_x[1] + max(0, (pw - tw) // 2),
                        y_panel + max(0, (ph - th) // 2),
                        "NO MASK", (150, 150, 160), scale=2)
            canvas.outline(panel_x[1], y_panel, pw, ph, (110, 112, 128))

        # ---- 面板 C：棋盘格 + 按“实际分配 alpha”的合成 + 红色合成边界 ----
        comp = composite_checker(rgb_scaled, alpha_assigned, pw, ph)
        canvas.blit(comp, pw, ph, 3, panel_x[2], y_panel)
        for (ex, ey) in alpha_contour(alpha_assigned, pw, ph):
            canvas.px(panel_x[2] + ex, y_panel + ey, (255, 0, 60))
        canvas.outline(panel_x[2], y_panel, pw, ph, (110, 112, 128))
        if r.status == "missing":
            tag = "TRANSPARENT EMPTY FRAME"
            canvas.text(panel_x[2] + 2, y_panel + ph - 10, tag,
                        (255, 120, 120), scale=1, shadow=(0, 0, 0))

        # ---- 面板 A 上叠加“实际用于合成的遮罩”边界（黄色）----
        for (ex, ey) in alpha_contour(alpha_assigned, pw, ph):
            canvas.px(panel_x[0] + ex, y_panel + ey, (255, 220, 0))

        # ---- 面板小标题（带黑色描边阴影）----
        for px_, cap in zip(panel_x, captions):
            canvas.text(px_ + 3, y_panel + 3, cap, (255, 255, 255), scale=1,
                        shadow=(0, 0, 0))

        y_cursor = y_panel + ph + row_gap

    return canvas.to_png()


# ---------------------------------------------------------------------------
# 输出校验与写入
# ---------------------------------------------------------------------------

def resolve_output_paths(args: argparse.Namespace) -> OutputPaths:
    out_dir = Path(args.output_dir).expanduser().resolve()
    timeline = (Path(args.timeline).expanduser().resolve()
                if args.timeline else out_dir / "timeline.csv")
    mask_timeline = (Path(args.mask_timeline).expanduser().resolve()
                     if args.mask_timeline else out_dir / "mask_timeline.csv")
    report = (Path(args.report).expanduser().resolve()
              if args.report else out_dir / "report.json")
    preview: Optional[Path] = None
    if getattr(args, "preview", True):
        preview = (Path(args.preview_path).expanduser().resolve()
                   if args.preview_path else out_dir / "preview_contact.png")
    return OutputPaths(
        out_dir=out_dir, timeline=timeline, mask_timeline=mask_timeline,
        report=report, preview=preview, rgba_dir=out_dir / "rgba",
    )


def validate_output_paths(paths: OutputPaths, color_path: Path, mask_path: Path) -> None:
    inputs = {color_path.expanduser().resolve(), mask_path.expanduser().resolve()}
    file_roles: List[Tuple[str, Path]] = [
        ("timeline 时间表 (--timeline)", paths.timeline),
        ("mask_timeline 遮罩时间表 (--mask-timeline)", paths.mask_timeline),
        ("report 报告 (--report)", paths.report),
    ]
    if paths.preview is not None:
        file_roles.append(("preview 预览图 (--preview-path)", paths.preview))
    dir_roles: List[Tuple[str, Path]] = [
        ("output-dir 输出目录 (-o/--output-dir)", paths.out_dir),
        ("rgba 逐帧目录", paths.rgba_dir),
    ]
    all_roles = file_roles + dir_roles

    seen: Dict[Path, str] = {}
    for role, p in all_roles:
        if p in seen:
            raise ToolError(f"输出路径重叠：{seen[p]} 与 {role} 解析为同一路径: {p}")
        seen[p] = role

    for role, p in all_roles:
        if p in inputs:
            raise ToolError(f"输出路径与输入素材重叠，可能覆盖源文件：{role} -> {p}")

    for role, p in file_roles:
        if p.exists() and p.is_dir():
            raise ToolError(f"输出路径类型冲突：{role} 指向一个已存在的目录: {p}（请改用文件路径）")
    for role, p in dir_roles:
        if p.exists() and p.is_file():
            raise ToolError(f"输出路径类型冲突：{role} 指向一个已存在的文件: {p}（请改用目录路径）")


def f6(v: Optional[float]) -> str:
    return "" if v is None else f"{v:.6f}"


def write_timeline_csv(path: Path, rows: Sequence[Row]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    cols = [
        "color_index", "color_time", "mask_index", "mask_time_raw",
        "mask_time_shifted", "delta_color_minus_mask", "abs_delta",
        "status", "zone", "reason", "preferred_mask_index",
        "preferred_delta", "tie_break", "contested", "notes",
    ]
    with path.open("w", encoding="utf-8", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(cols)
        for r in rows:
            w.writerow([
                r.color_index, f6(r.color_time),
                "" if r.mask_index is None else r.mask_index,
                f6(r.mask_time_raw), f6(r.mask_time_shifted),
                f6(r.delta), f6(abs(r.delta) if r.delta is not None else None),
                r.status, r.zone, r.reason,
                "" if r.preferred_mask is None else r.preferred_mask,
                f6(r.preferred_delta),
                "true" if r.tie_break else "false",
                "true" if r.contested else "false",
                ";".join(r.notes),
            ])


def write_mask_timeline_csv(path: Path, audit: Sequence[MaskAuditRow]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    cols = ["mask_index", "mask_time", "mask_time_shifted", "used",
            "used_by_color_index", "category", "run_id"]
    with path.open("w", encoding="utf-8", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(cols)
        for m in audit:
            w.writerow([
                m.mask_index, f6(m.mask_time), f6(m.mask_time_shifted),
                "true" if m.used else "false",
                "" if m.used_by_color_index is None else m.used_by_color_index,
                m.category, m.run_id,
            ])


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------

def _json_safe_info(info: VideoInfo) -> dict:
    return {
        "path": str(info.path),
        "width": info.width,
        "height": info.height,
        "fps": round(info.fps, 6),
        "duration": info.duration,
        "codec": info.codec,
        "pix_fmt": info.pix_fmt,
        "color_range_tag": info.color_range,
        "frame_count": info.frame_count,
    }


def build_report(
    args: argparse.Namespace,
    color_info: VideoInfo,
    mask_info: VideoInfo,
    rows: Sequence[Row],
    audit: Sequence[MaskAuditRow],
    runs: Sequence[dict],
    anchor: int,
    anchor_kind: str,
    window: Tuple[int, int],
    paths: OutputPaths,
    preview_info: Optional[dict],
    export_status: str,
    empty_indices: Sequence[int],
    png_count: int = 0,
) -> dict:
    missing_rows = [r for r in rows if r.status == "missing"]
    contention = [
        {
            "color_index": r.color_index,
            "color_time": round(r.color_time, 6),
            "preferred_mask_index": r.preferred_mask,
            "preferred_delta": round(r.preferred_delta, 6) if r.preferred_delta is not None else None,
            "assigned_mask_index": r.mask_index,
            "assigned_delta": round(r.delta, 6) if r.delta is not None else None,
        }
        for r in rows if r.contested
    ]
    tie_rows = [r.color_index for r in rows if r.tie_break]

    def color_indices_by_zone(zone: str) -> List[int]:
        return [r.color_index for r in missing_rows if r.zone == zone]

    run_by_cat: Dict[str, List[dict]] = {}
    for run in runs:
        run_by_cat.setdefault(run["category"], []).append(run)

    return {
        "tool": "alpha_match",
        "version": VERSION,
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "inputs": {
            "color": _json_safe_info(color_info),
            "mask": _json_safe_info(mask_info),
        },
        "options": {
            "mask_offset_seconds": args.mask_offset,
            "tolerance_seconds": args.tolerance,
            "mask_range": args.mask_range,
            "mask_black": args.mask_black if args.mask_black is not None else (
                0 if args.mask_range == "full" else 16 if args.mask_range == "limited" else None),
            "mask_white": args.mask_white if args.mask_white is not None else (
                255 if args.mask_range == "full" else 235 if args.mask_range == "limited" else None),
            "invert": bool(args.invert),
            "command": args.command,
            "on_missing": getattr(args, "on_missing", None),
        },
        "summary": {
            "color_frames": len(rows),
            "mask_frames": len(audit),
            "matched_color_frames": len(rows) - len(missing_rows),
            "missing_color_frames": len(missing_rows),
            "used_mask_frames": sum(1 for m in audit if m.used),
            "unused_mask_frames": sum(1 for m in audit if not m.used),
            "contention_events": len(contention),
            "tie_break_rows": tie_rows,
        },
        "anomalies": {
            # 遮罩早到：头部连续未使用段
            "early_mask_runs": run_by_cat.get("early_head", []),
            # 遮罩末尾多出整段
            "extra_tail_mask_runs": run_by_cat.get("extra_tail", []),
            # 时间跨度内的多余遮罩段（竞争/空档/多出的中段）
            "unused_middle_mask_runs": run_by_cat.get("unused_middle", []),
            # 末尾缺帧：彩色帧时间已越过遮罩最后一帧
            "tail_missing_color_frames": color_indices_by_zone("after_mask_end"),
            "head_missing_color_frames": color_indices_by_zone("before_mask_start"),
            "middle_missing_color_frames": color_indices_by_zone("within_mask_span"),
            "contention_events": contention,
            "tie_break_color_indices": tie_rows,
        },
        "first_mismatch": {
            "anchor_color_index": anchor,
            "kind": anchor_kind,
            "preview_window_color_indices": list(window),
        },
        "outputs": {
            "timeline_csv": str(paths.timeline),
            "mask_timeline_csv": str(paths.mask_timeline),
            "report_json": str(paths.report),
            "preview_png": str(paths.preview) if paths.preview else None,
            "rgba_dir": str(paths.rgba_dir),
            "png_count": png_count,
        },
        "export": {
            "status": export_status,
            "empty_transparent_frame_indices": list(empty_indices),
        },
        "preview": preview_info,
    }


def _generate_preview(
    args: argparse.Namespace,
    color_info: VideoInfo,
    mask_info: VideoInfo,
    rows: Sequence[Row],
    anchor: int,
    anchor_kind: str,
    paths: OutputPaths,
    ffmpeg_bin: str,
) -> Optional[dict]:
    if not args.preview:
        return None
    half = max(0, args.preview_frames)
    lo = max(0, anchor - half)
    hi = min(len(rows) - 1, anchor + half)
    window_rows = [rows[i] for i in range(lo, hi + 1)]

    color_frames_list = extract_raw_range(
        color_info.path, ffmpeg_bin, "rgb24", color_info.width, color_info.height, lo, hi)
    color_frames: Dict[int, bytes] = {lo + k: data for k, data in enumerate(color_frames_list)}

    needed: set = set()
    for r in window_rows:
        if r.mask_index is not None:
            needed.add(r.mask_index)
        if r.preferred_mask is not None:
            needed.add(r.preferred_mask)
    mask_frames: Dict[int, bytes] = {}
    if needed and mask_info.frame_count > 0:
        mlo, mhi = min(needed), max(needed)
        mlo = max(0, mlo)
        mhi = min(mask_info.frame_count - 1, mhi)
        mlist = extract_raw_range(
            mask_info.path, ffmpeg_bin, "gray", mask_info.width, mask_info.height, mlo, mhi)
        for k, data in enumerate(mlist):
            idx = mlo + k
            if idx in needed:
                mask_frames[idx] = data

    black, white = resolve_range(args)
    lut = build_alpha_lut(black, white, bool(args.invert))
    kind_label = {
        "missing": "MISSING",
        "contention": "MASK CONTENTION",
        "equidistant_tie": "EQUIDISTANT TIE",
        "timing_offset": "NON-INTEGER OFFSET",
        "aligned": "NO ANOMALY - FIRST FRAMES",
    }.get(anchor_kind, anchor_kind.upper())
    title = f"PREVIEW C{anchor:04d} {kind_label}"
    png_bytes = build_contact_sheet(
        window_rows, color_frames, mask_frames,
        color_info.width, color_info.height, lut, title,
        panel_max_w=max(64, args.preview_max_width),
    )
    assert paths.preview is not None
    paths.preview.parent.mkdir(parents=True, exist_ok=True)
    paths.preview.write_bytes(png_bytes)
    return {
        "path": str(paths.preview),
        "anchor_color_index": anchor,
        "anchor_kind": anchor_kind,
        "window_color_indices": [lo, hi],
        "panel_layout": "row=one color frame; panels: original | mask | checker composite + boundary",
    }


def export_rgba_frames(
    args: argparse.Namespace,
    color_info: VideoInfo,
    mask_info: VideoInfo,
    rows: Sequence[Row],
    lut: bytes,
    paths: OutputPaths,
    ffmpeg_bin: str,
) -> List[int]:
    """逐帧输出 RGBA PNG；缺失帧写全透明空帧（保留原序号/时间，不补上一帧）。"""
    paths.rgba_dir.mkdir(parents=True, exist_ok=True)
    width, height = color_info.width, color_info.height
    plane = width * height
    pad = max(4, len(str(max(1, len(rows) - 1))))
    prefix = args.frame_prefix or "color_"

    empty_indices = [r.color_index for r in rows if r.status == "missing"]

    # 遮罩 alpha 平面按“遮罩序号槽位”落到临时文件，避免把整部短片留在内存，
    # 同时允许彩色帧按任意匹配结果随机取槽（匹配序号不保证单调）。
    spill = tempfile.NamedTemporaryFile(
        prefix="alpha_match_mask_", suffix=".raw", dir=tempfile.gettempdir(), delete=False)
    spill_path = Path(spill.name)
    spill.close()
    try:
        with open(spill_path, "r+b") as sf:
            decoded = 0
            for j, gray in iter_raw_frames(mask_info.path, ffmpeg_bin, "gray", width, height):
                if j >= mask_info.frame_count:
                    raise ToolError(
                        f"遮罩解码帧数({j + 1})超过 ffprobe 帧数({mask_info.frame_count}): {mask_info.path}")
                alpha = gray.translate(lut)
                sf.seek(j * plane)
                sf.write(alpha)
                decoded += 1
            if decoded != mask_info.frame_count:
                raise ToolError(
                    f"遮罩帧数不一致：ffprobe={mask_info.frame_count}，实际解码={decoded}，"
                    f"文件: {mask_info.path}")

        written = 0
        with open(spill_path, "rb") as sf:
            for i, rgb in iter_raw_frames(color_info.path, ffmpeg_bin, "rgb24", width, height):
                if i >= len(rows):
                    raise ToolError(
                        f"彩色解码帧数({i + 1})超过时间轴帧数({len(rows)}): {color_info.path}")
                row = rows[i]
                if row.mask_index is not None:
                    sf.seek(row.mask_index * plane)
                    alpha = sf.read(plane)
                    if len(alpha) != plane:
                        raise ToolError(f"遮罩临时槽读取不完整: mask_index={row.mask_index}")
                else:
                    # 透明空帧：显式全 0，绝不沿用上一帧遮罩。
                    alpha = b"\x00" * plane
                # alpha 已是按范围/反相查找后的最终值，直接与彩色 RGB 交织。
                n_pixels = len(rgb) // 3
                if len(alpha) != n_pixels:
                    raise ToolError(
                        f"帧缓冲尺寸不符：rgb={len(rgb)} 字节，alpha={len(alpha)} 字节，"
                        f"彩色帧序号={i}")
                rgba = bytearray(n_pixels * 4)
                rgba[0::4] = rgb[0::3]
                rgba[1::4] = rgb[1::3]
                rgba[2::4] = rgb[2::3]
                rgba[3::4] = alpha
                out_path = paths.rgba_dir / f"{prefix}{i:0{pad}d}.png"
                write_png(out_path, width, height, bytes(rgba), 6)
                written += 1
        if written != len(rows):
            raise ToolError(f"彩色导出帧数不一致：时间轴={len(rows)}，实际写出={written}")
    finally:
        try:
            spill_path.unlink()
        except OSError:
            pass
    return empty_indices


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--color", required=True, help="彩色短片路径（MP4/MOV）")
    common.add_argument("--mask", required=True, help="同尺寸灰度遮罩短片路径（MP4/MOV）")
    common.add_argument("-o", "--output-dir", required=True,
                        help="输出目录：时间表/报告/预览，导出时另有 rgba/ 子目录")
    common.add_argument("--mask-offset", type=float, default=0.0,
                        help="带符号的遮罩时间偏移（秒）。匹配使用 mask_pts + offset；"
                             "正值把遮罩时间轴向后推，负值提前。默认 0")
    common.add_argument("--tolerance", type=float, default=0.05,
                        help="时间容差（秒，默认 0.05）。只接受 |彩色时间 - 偏移后遮罩时间| <= 容差 的匹配")
    common.add_argument("--mask-range", choices=["full", "limited", "custom"], default="full",
                        help="灰度范围：full=0..255 全范围（默认）；limited=16..235 有限/TV 范围；custom 配合端点")
    common.add_argument("--mask-black", type=int, default=None,
                        help="灰度黑场端点（0..255）。full 默认 0，limited 默认 16；显式给出则覆盖")
    common.add_argument("--mask-white", type=int, default=None,
                        help="灰度白场端点（0..255）。full 默认 255，limited 默认 235；显式给出则覆盖")
    common.add_argument("--invert", action="store_true",
                        help="反相透明度（灰度越暗越不透明）")
    common.add_argument("--preview", action=argparse.BooleanOptionalAction, default=True,
                        help="是否导出首处错位附近的棋盘格三栏预览（默认开启，--no-preview 关闭）")
    common.add_argument("--preview-frames", type=int, default=2,
                        help="预览锚点前后各取多少彩色帧（默认 2，即最多 5 行）")
    common.add_argument("--preview-max-width", type=int, default=420,
                        help="预览单栏面板的最大宽度（像素，整数倍缩小，默认 420）")
    common.add_argument("--timeline", default=None, help="timeline.csv 输出路径（默认 <out>/timeline.csv）")
    common.add_argument("--mask-timeline", default=None, help="mask_timeline.csv 输出路径")
    common.add_argument("--report", default=None, help="report.json 输出路径")
    common.add_argument("--preview-path", default=None, help="预览 PNG 输出路径")
    common.add_argument("--ffmpeg-bin", default=None, help="ffmpeg 可执行文件（默认取 PATH 中的 ffmpeg）")
    common.add_argument("--ffprobe-bin", default=None, help="ffprobe 可执行文件")

    parser = argparse.ArgumentParser(
        prog="alpha_match.py",
        description="彩色短片 + 灰度遮罩短片的离线时间轴核对与 RGBA 合成工具（Python 标准库 + ffmpeg）。",
    )
    parser.add_argument("--version", action="version", version=f"alpha_match {VERSION}")
    sub = parser.add_subparsers(dest="command", required=True)

    p_check = sub.add_parser("check", parents=[common],
                             help="只做核对：时间表、报告、预览；不写 RGBA 帧")
    p_export = sub.add_parser("export", parents=[common],
                              help="核对并导出逐帧 RGBA PNG")
    p_export.add_argument("--on-missing", choices=["fail", "empty"], default="fail",
                          help="存在缺失遮罩时：fail=停在检查阶段、不写 PNG（默认，退出码 2）；"
                               "empty=缺失帧写全透明空帧，保留原序号与时间")
    p_export.add_argument("--frame-prefix", default="color_",
                          help="PNG 文件名前缀（默认 color_，文件名为 <prefix><原序号补零>.png）")
    return parser


def run(args: argparse.Namespace) -> int:
    if not math.isfinite(args.mask_offset):
        raise ToolError("遮罩时间偏移 --mask-offset 必须是有限数字（秒，可带正负号与小数）。")
    if not math.isfinite(args.tolerance) or args.tolerance < 0:
        raise ToolError("时间容差 --tolerance 必须是非负数字（秒）。")
    if args.preview_frames < 0:
        raise ToolError("预览帧数 --preview-frames 必须是非负整数。")

    ffmpeg_bin = _bin("ffmpeg", args.ffmpeg_bin, "ALPHA_MATCH_FFMPEG")
    ffprobe_bin = _bin("ffprobe", args.ffprobe_bin, "ALPHA_MATCH_FFPROBE")

    color_path = Path(args.color).expanduser()
    mask_path = Path(args.mask).expanduser()
    color_info = probe_video(color_path, ffprobe_bin)
    mask_info = probe_video(mask_path, ffprobe_bin)

    if color_info.path == mask_info.path:
        raise ToolError(f"彩色素材与灰度遮罩不能是同一个文件: {color_info.path}")
    if color_info.width != mask_info.width or color_info.height != mask_info.height:
        raise ToolError(
            f"尺寸不合：彩色素材为 {color_info.width}x{color_info.height}（{color_info.path}），"
            f"遮罩为 {mask_info.width}x{mask_info.height}（{mask_info.path}）。"
            f"请先把遮罩缩放到同尺寸，例如：\n"
            f"  ffmpeg -i {mask_path} -vf scale={color_info.width}:{color_info.height} "
            f"-c:v png {mask_path.stem}_same_size.mov"
        )

    black, white = resolve_range(args)
    lut = build_alpha_lut(black, white, bool(args.invert))

    paths = resolve_output_paths(args)
    validate_output_paths(paths, color_info.path, mask_info.path)
    paths.out_dir.mkdir(parents=True, exist_ok=True)

    rows, used, owner = match_timelines(
        color_info.times, mask_info.times, args.mask_offset, args.tolerance)
    audit, runs = build_mask_audit(
        mask_info.times, args.mask_offset, used, owner, color_info.times)
    anchor, anchor_kind = choose_first_mismatch(rows)
    half = max(0, args.preview_frames)
    window = (max(0, anchor - half), min(len(rows) - 1, anchor + half))

    missing = [r for r in rows if r.status == "missing"]
    export_mode = args.command == "export"
    halt = export_mode and bool(missing) and args.on_missing == "fail"

    preview_info = None
    if args.preview:
        # 无论是否停在检查阶段都导出预览，方便编辑直接看首处错位。
        preview_info = _generate_preview(
            args, color_info, mask_info, rows, anchor, anchor_kind, paths, ffmpeg_bin)

    if halt:
        export_status = "halted_at_check:missing_mask"
        empty_indices: List[int] = []
        png_count = 0
    elif export_mode:
        export_status = "completed" if not missing else "completed_with_empty_frames"
        empty_indices = [r.color_index for r in missing]
        png_count = 0  # 导出后回填
    else:
        export_status = "not_run_check_only"
        empty_indices = []
        png_count = 0

    report = build_report(
        args, color_info, mask_info, rows, audit, runs, anchor, anchor_kind,
        window, paths, preview_info, export_status, empty_indices, png_count)

    write_timeline_csv(paths.timeline, rows)
    write_mask_timeline_csv(paths.mask_timeline, audit)
    paths.report.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"[alpha_match] 彩色 {color_info.path.name} "
          f"{color_info.width}x{color_info.height} {color_info.frame_count} 帧 @ {color_info.fps:.3f}fps")
    print(f"[alpha_match] 遮罩 {mask_info.path.name} "
          f"{mask_info.width}x{mask_info.height} {mask_info.frame_count} 帧 @ {mask_info.fps:.3f}fps；"
          f"offset={args.mask_offset:+.6f}s tolerance={args.tolerance:.6f}s "
          f"range={args.mask_range}({black}..{white}) invert={int(bool(args.invert))}")
    print(f"[alpha_match] 匹配：{len(rows) - len(missing)}/{len(rows)} 彩色帧命中，"
          f"缺失 {len(missing)}；使用遮罩 {sum(1 for m in audit if m.used)}/{len(audit)}；"
          f"竞争事件 {sum(1 for r in rows if r.contested)}；等距判定 {len(report['summary']['tie_break_rows'])}")
    print(f"[alpha_match] 时间表: {paths.timeline}")
    print(f"[alpha_match] 遮罩表: {paths.mask_timeline}")
    print(f"[alpha_match] 报告:   {paths.report}")
    if preview_info:
        print(f"[alpha_match] 预览:   {paths.preview}（锚点 C{anchor:04d} / {anchor_kind}，窗口 {window[0]}..{window[1]}）")

    if halt:
        sys.stdout.flush()
        tail = report["anomalies"]["tail_missing_color_frames"]
        early_runs = report["anomalies"]["early_mask_runs"]
        extra_runs = report["anomalies"]["extra_tail_mask_runs"]
        print(
            f"[alpha_match] 存在 {len(missing)} 个缺失遮罩的彩色帧，按 --on-missing=fail "
            f"已停在检查阶段：未写出任何 RGBA PNG。", file=sys.stderr)
        if tail:
            print(f"[alpha_match]   末尾缺帧彩色序号: {tail}", file=sys.stderr)
        if early_runs:
            print(f"[alpha_match]   遮罩早到段: {[(r['start_mask_index'], r['end_mask_index']) for r in early_runs]}",
                  file=sys.stderr)
        if extra_runs:
            print(f"[alpha_match]   遮罩末尾多出段: {[(r['start_mask_index'], r['end_mask_index'], r['count']) for r in extra_runs]}",
                  file=sys.stderr)
        print("[alpha_match] 确认记录后，可用 --on-missing empty 导出透明空帧（保留序号/时间），"
              "或调整 --mask-offset / --tolerance 后重跑。", file=sys.stderr)
        return 2

    if export_mode:
        empty = export_rgba_frames(args, color_info, mask_info, rows, lut, paths, ffmpeg_bin)
        png_count = len(rows)
        report["export"]["status"] = (
            "completed" if not empty else "completed_with_empty_transparent_frames")
        report["export"]["empty_transparent_frame_indices"] = empty
        report["outputs"]["png_count"] = png_count
        paths.report.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"[alpha_match] 已写出 {png_count} 帧 RGBA PNG -> {paths.rgba_dir}")
        if empty:
            print(f"[alpha_match] 其中全透明空帧序号（未补帧）: {empty}")
    else:
        print("[alpha_match] check 完成（未导出 PNG）。需要合成请运行 export 子命令。")
    return 0


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return run(args)
    except ToolError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("中断。", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
