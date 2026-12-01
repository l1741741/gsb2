"""可复现样片的画面生成器（仅标准库）。

不依赖 PIL / drawtext（本机 ffmpeg 未编译 freetype）：用内置 5×7 点阵字体
把段落代号、全局帧号、成片时间、源节目时间直接画进 RGB 帧，再由
:func:`encode_vfr_video` 用本机 ffmpeg 编码成**真实可变帧率** MP4。

VFR 构造方法（确定性、时间戳已知）：
1. 以高网格帧率 ``grid_fps``（样片用 120）把每一帧画面按其持续 tick 数
   重复写入 rawvideo 管道；
2. 用 ``select`` 只保留每个画面第一次出现的网格帧（其 PTS 恰为累计 tick/grid）；
3. 以 ``-fps_mode passthrough`` 编码，输出帧的呈现时间就是设计好的不等长间隔。
"""

from __future__ import annotations

import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Sequence

from .errors import ChapterToolError

WIDTH = 320
HEIGHT = 180

# ---------------------------------------------------------------------------
# 5x7 点阵字体（每个字形 7 行、每行 5 位）
# ---------------------------------------------------------------------------

FONT: dict[str, list[str]] = {
    "A": ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
    "B": ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
    "C": ["01111", "10000", "10000", "10000", "10000", "10000", "01111"],
    "D": ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
    "E": ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
    "F": ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
    "G": ["01111", "10000", "10000", "10111", "10001", "10001", "01111"],
    "H": ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
    "I": ["11111", "00100", "00100", "00100", "00100", "00100", "11111"],
    "J": ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
    "K": ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
    "L": ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
    "M": ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
    "N": ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
    "O": ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
    "P": ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
    "Q": ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
    "R": ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
    "S": ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
    "T": ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
    "U": ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
    "V": ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
    "W": ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
    "X": ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
    "Y": ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
    "Z": ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
    "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
    "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
    "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
    "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
    "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
    "5": ["11111", "10000", "10000", "11110", "00001", "00001", "11110"],
    "6": ["01110", "10000", "10000", "11110", "10001", "10001", "01110"],
    "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
    "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
    "9": ["01110", "10001", "10001", "01111", "00001", "00001", "01110"],
    ":": ["00000", "00100", "00100", "00000", "00100", "00100", "00000"],
    ".": ["00000", "00000", "00000", "00000", "00000", "00110", "00110"],
    "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
    "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
    "_": ["00000", "00000", "00000", "00000", "00000", "00000", "11111"],
    "#": ["01010", "01010", "11111", "01010", "11111", "01010", "01010"],
    "=": ["00000", "11111", "00000", "11111", "00000", "00000", "00000"],
    "%": ["11001", "11010", "00010", "00100", "01000", "01011", "10011"],
    "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
    "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
    ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
    "'": ["00100", "00100", "01000", "00000", "00000", "00000", "00000"],
    '"': ["01010", "01010", "01010", "00000", "00000", "00000", "00000"],
    "!": ["00100", "00100", "00100", "00100", "00100", "00000", "00100"],
    "?": ["01110", "10001", "00001", "00010", "00100", "00000", "00100"],
    ",": ["00000", "00000", "00000", "00000", "00110", "00100", "01000"],
    " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
}

Color = tuple[int, int, int]


class Canvas:
    """简单 RGB 画布（逐像素操作，样片分辨率小，足够快）。"""

    def __init__(self, width: int = WIDTH, height: int = HEIGHT, bg: Color = (16, 18, 26)):
        self.w = width
        self.h = height
        self.buf = bytearray(bytes(bg) * width * height)

    def fill_rect(self, x: int, y: int, w: int, h: int, color: Color) -> None:
        x0, y0 = max(0, x), max(0, y)
        x1, y1 = min(self.w, x + w), min(self.h, y + h)
        if x1 <= x0 or y1 <= y0:
            return
        row = bytes(color) * (x1 - x0)
        for yy in range(y0, y1):
            start = (yy * self.w + x0) * 3
            self.buf[start:start + len(row)] = row

    def frame_rect(self, x: int, y: int, w: int, h: int, color: Color, t: int = 2) -> None:
        self.fill_rect(x, y, w, t, color)
        self.fill_rect(x, y + h - t, w, t, color)
        self.fill_rect(x, y, t, h, color)
        self.fill_rect(x + w - t, y, t, h, color)

    def text(self, text: str, x: int, y: int, scale: int = 2, color: Color = (235, 238, 245)) -> int:
        """绘制点阵文本，返回绘制宽度。"""
        cx = x
        for ch in text.upper():
            glyph = FONT.get(ch, FONT["?"])
            for row_idx, row in enumerate(glyph):
                for col_idx, bit in enumerate(row):
                    if bit == "1":
                        self.fill_rect(cx + col_idx * scale, y + row_idx * scale,
                                       scale, scale, color)
            cx += 6 * scale
        return cx - x

    def to_rgb(self) -> bytes:
        return bytes(self.buf)


@dataclass
class FrameSpec:
    global_index: int          # 交付片（VFR 输出）中的帧序号
    total_frames: int
    segment_id: str
    segment_code: str          # 画面上的大代号，如 E4 ENC1
    local_index: int
    pts_sec: float             # 该帧在成片时间轴上的 PTS
    src_time_sec: float | None # 对应的源节目时钟时间；过场为 None
    hold_ticks: int            # 在高网格中的持续 tick 数（VFR 间隔）
    bg: Color
    accent: Color
    progress: float            # 段内进度 0..1
    replay: bool = False
    transition: bool = False


def render_frame(spec: FrameSpec) -> bytes:
    """按 FrameSpec 绘制一帧带可读标签的画面。"""
    c = Canvas(bg=spec.bg)
    # 顶部色条 + 左侧色带
    c.fill_rect(0, 0, WIDTH, 6, spec.accent)
    c.fill_rect(0, 0, 10, HEIGHT, spec.accent)
    # 舞台感的背景块
    c.fill_rect(10, 6, WIDTH - 10, HEIGHT - 6, tuple(max(0, ch - 6) for ch in spec.bg))
    c.fill_rect(24, 30, 120, 70, tuple(min(255, ch + 14) for ch in spec.bg))
    c.fill_rect(170, 30, 126, 70, tuple(min(255, ch + 8) for ch in spec.bg))

    if spec.replay:
        c.frame_rect(3, 3, WIDTH - 6, HEIGHT - 6, (235, 72, 72), t=3)
        c.text("REPLAY", WIDTH - 92, 14, scale=2, color=(255, 120, 120))
    if spec.transition:
        c.text("TRANSITION", WIDTH - 132, 14, scale=2, color=(255, 214, 90))

    # 大代号
    c.text(spec.segment_code, 22, 16, scale=3, color=spec.accent)
    # 信息行（样片时间均 < 100s，06.3f => 如 00.000 / 28.950）
    c.text(f"FRAME {spec.global_index:04d}/{spec.total_frames:04d}", 22, 52, scale=2)
    c.text(f"T {spec.pts_sec:06.3f}S", 22, 74, scale=2, color=(180, 220, 255))
    if spec.src_time_sec is None:
        c.text("SRC ------  N/A", 22, 96, scale=2, color=(255, 214, 90))
    else:
        c.text(f"SRC {spec.src_time_sec:06.3f}P", 22, 96, scale=2, color=(170, 240, 190))
    c.text(spec.segment_id.upper(), 22, 118, scale=2, color=(150, 158, 175))

    # 段内进度条
    bar_x, bar_y, bar_w, bar_h = 22, 146, WIDTH - 44, 12
    c.fill_rect(bar_x, bar_y, bar_w, bar_h, (40, 44, 58))
    fill_w = int(bar_w * max(0.0, min(1.0, spec.progress)))
    c.fill_rect(bar_x, bar_y, fill_w, bar_h, spec.accent)
    c.frame_rect(bar_x, bar_y, bar_w, bar_h, (90, 96, 116), t=1)
    c.text(f"{int(spec.progress * 100):03d}%", bar_x + bar_w - 46, bar_y + 16, scale=1,
           color=(220, 224, 235))
    return c.to_rgb()


def encode_vfr_video(
    frames: Sequence[tuple[bytes, int]],
    out_path: str | Path,
    *,
    ffmpeg_bin: str,
    width: int = WIDTH,
    height: int = HEIGHT,
    grid_fps: int = 120,
    audio_duration: float | None = None,
    crf: int = 20,
) -> None:
    """把 (RGB 帧字节, 持续 tick 数) 序列编码为 VFR MP4。

    每个画面在 ``grid_fps`` 网格上重复 ``hold_ticks`` 个**完全相同**的网格帧；
    随后用 ``mpdecimate`` 丢弃重复帧（SAD=0 的持有副本），保留每个画面的首网格帧。
    保留帧的 PTS 恰为累计 tick/grid，于是输出是帧间隔不等的真实 VFR 视频，
    且帧时间戳在生成前即可精确计算（由调用方对照 manifest 复核）。
    """
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    cmd: list[str] = [
        ffmpeg_bin, "-v", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s", f"{width}x{height}", "-r", str(grid_fps),
        "-i", "-",
    ]
    if audio_duration is not None:
        cmd += [
            "-f", "lavfi", "-i",
            f"anullsrc=channel_layout=stereo:sample_rate=48000:duration={audio_duration:.6f}",
        ]
    # 阈值取宽松/默认量级：完全相同的持有帧 SAD=0 必丢；相邻不同画面因帧号、
    # 时间、进度条与配色变化差异显著，不会被误丢。
    cmd += [
        "-vf", "mpdecimate=hi=768:lo=320:frac=0.1",
        "-fps_mode", "passthrough",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", str(crf),
        "-pix_fmt", "yuv420p", "-bf", "0",
    ]
    if audio_duration is not None:
        cmd += ["-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac", "-b:a", "64k"]
    else:
        cmd += ["-map", "0:v:0"]
    cmd.append(str(out_path))

    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                             stderr=subprocess.PIPE)
    assert proc.stdin is not None
    try:
        try:
            for rgb, hold in frames:
                hold = max(1, int(hold))
                proc.stdin.write(rgb * hold)
            proc.stdin.close()
        except BrokenPipeError as exc:
            err = proc.stderr.read().decode("utf-8", "replace") if proc.stderr else ""
            proc.wait()
            if proc.stderr is not None:
                proc.stderr.close()
            raise ChapterToolError(f"向 ffmpeg 写入帧失败: {exc}\n{err[-2000:]}") from exc
        stderr = proc.stderr.read().decode("utf-8", "replace") if proc.stderr else ""
        rc = proc.wait()
        if proc.stderr is not None:
            proc.stderr.close()
        if rc != 0:
            raise ChapterToolError(f"样片编码失败 (rc={rc}):\n{stderr[-2000:]}")
    finally:
        # 确保子进程与管道不遗留
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def extract_frame(video: str | Path, frame_index: int, out_png: str | Path,
                 ffmpeg_bin: str) -> Path:
    """按 0 基帧号导出单帧 PNG（报告定位用）。"""
    out_png = Path(out_png)
    out_png.parent.mkdir(parents=True, exist_ok=True)
    proc = subprocess.run(
        [ffmpeg_bin, "-v", "error", "-y", "-i", str(video),
         "-vf", f"select=eq(n\\,{frame_index})", "-vframes", "1", str(out_png)],
        capture_output=True, text=True,
    )
    if proc.returncode != 0 or not out_png.exists():
        raise ChapterToolError(f"导出帧 {frame_index} 失败: {proc.stderr[-1000:]}")
    return out_png
