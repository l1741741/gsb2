"""ffprobe / ffmpeg 管道封装。

设计约定:
* 帧号一律按解码顺序(固定帧率下即呈现顺序)从 0 开始计, 即第 n 帧
  对应时间 n / avg_frame_rate。报告与 CSV 同时给出帧号和时间, 可互查。
* 压缩并排(compressed SbS): 全帧宽 W 不等于 2 * 单眼原宽 mono_width,
  用 crop+scale 先把每只眼还原到 mono_width 再送出; 全宽并排则只做 crop。
  后续所有比较、校样都在还原后的像素尺度上进行。
* 像素格式统一 rgb24, 每只眼缓冲大小 = mono_width * height * 3。
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from dataclasses import dataclass
from typing import Iterable

from .errors import LayoutError


@dataclass(frozen=True)
class VideoMeta:
    width: int
    height: int
    fps: float
    nb_frames: int          # ffprobe 给出的帧数(未知时为 -1)
    codec: str
    has_fixed_fps: bool     # r_frame_rate == avg_frame_rate 时视为固定帧率


def _ffmpeg_bin(name: str) -> str:
    """ffmpeg/ffprobe 路径可用环境变量覆盖, 默认走 PATH。"""
    override = os.environ.get(f"STEREO_CHECK_{name.upper()}")
    if override:
        if os.path.isfile(override) and os.access(override, os.X_OK):
            return override
        raise LayoutError(f"环境变量指向的 {name} 不可执行: {override}")
    found = shutil.which(name)
    if not found:
        raise LayoutError(f"未找到可执行文件 {name}, 请先安装 ffmpeg 或设置 PATH")
    return found


def probe(path: str) -> VideoMeta:
    """用 ffprobe 读取视频流元数据, 非视频文件/无视频流报 LayoutError。"""
    ffprobe = _ffmpeg_bin("ffprobe")
    cmd = [
        ffprobe, "-v", "error",
        "-select_streams", "v:0",
        "-show_entries",
        "stream=width,height,avg_frame_rate,r_frame_rate,nb_frames,codec_name",
        "-of", "json", path,
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True)
    except OSError as exc:  # pragma: no cover - 环境问题
        raise LayoutError(f"调用 ffprobe 失败: {exc}") from exc
    if proc.returncode != 0:
        raise LayoutError(f"ffprobe 无法读取视频 {path!r}: {proc.stderr.strip()}")
    try:
        info = json.loads(proc.stdout)
        stream = info["streams"][0]
    except (json.JSONDecodeError, KeyError, IndexError) as exc:
        raise LayoutError(f"{path!r} 中没有可识别的视频流") from exc

    width = int(stream["width"])
    height = int(stream["height"])

    def _parse_rate(value: str) -> float:
        num, _, den = value.partition("/")
        den_f = float(den) if den else 1.0
        return float(num) / den_f if den_f else 0.0

    avg_fps = _parse_rate(stream.get("avg_frame_rate", "0/1"))
    r_fps = _parse_rate(stream.get("r_frame_rate", "0/1"))
    if avg_fps <= 0:
        raise LayoutError(f"{path!r} 帧率无效({stream.get('avg_frame_rate')}), 要求固定帧率")
    fixed = bool(r_fps) and abs(avg_fps - r_fps) < 1e-6

    nb = int(stream.get("nb_frames") or -1)
    if nb < 0:
        # ffv1/mkv 等容器头部不带帧数时, 全量计数(本地离线可接受)。
        nb = _count_frames(ffprobe, path)
    return VideoMeta(
        width=width,
        height=height,
        fps=avg_fps,
        nb_frames=nb,
        codec=stream.get("codec_name", "unknown"),
        has_fixed_fps=fixed,
    )


def _count_frames(ffprobe: str, path: str) -> int:
    cmd = [
        ffprobe, "-v", "error", "-count_frames",
        "-select_streams", "v:0",
        "-show_entries", "stream=nb_read_frames",
        "-of", "csv=p=0", path,
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode == 0 and proc.stdout.strip().isdigit():
            return int(proc.stdout.strip())
    except OSError:  # pragma: no cover
        pass
    return -1


def _split_chain(mono_width: int, height: int, compressed: bool,
                 frame_index: int) -> str:
    """split -> 每路 crop[/scale] 还原 -> select 目标帧 -> rgb24。

    两路 select 的 n 与输入帧号一致, 固定帧率下可按帧号往返定位;
    不依赖可能落在关键帧之间的 -ss 快速寻址。
    """
    if compressed:
        return (
            "split=2[sl][sr];"
            "[sl]crop=iw/2:ih:0:0,scale={w}:{h}:flags=lanczos,"
            "select=eq(n\\,{n}),format=rgb24[lout];"
            "[sr]crop=iw/2:ih:iw/2:0,scale={w}:{h}:flags=lanczos,"
            "select=eq(n\\,{n}),format=rgb24[rout]"
        ).format(w=mono_width, h=height, n=frame_index)
    return (
        "split=2[sl][sr];"
        "[sl]crop=iw/2:ih:0:0,select=eq(n\\,{n}),format=rgb24[lout];"
        "[sr]crop=iw/2:ih:iw/2:0,select=eq(n\\,{n}),format=rgb24[rout]"
    ).format(n=frame_index)


def read_frame_eyes(path: str, frame_index: int, mono_width: int,
                    compressed: bool) -> tuple[VideoMeta, bytearray, bytearray]:
    """精确取回第 frame_index 帧(从 0 计)的左右眼还原画面。

    返回 (meta, 左眼 rgb24, 右眼 rgb24), 缓冲均为 mono_width*height*3。
    """
    meta = probe(path)
    if meta.width < 2 or meta.width % 2 != 0:
        raise LayoutError(
            f"全帧宽 {meta.width} 为奇数或过小, 不可能是左右并排布局"
        )
    if compressed:
        if mono_width <= 0:
            raise LayoutError("压缩并排模式必须用 --mono-width 给出单眼原宽")
        if mono_width == meta.width // 2:
            compressed = False  # 原宽等于半幅宽即等同全宽并排
    else:
        mono_width = meta.width // 2

    if frame_index < 0:
        raise LayoutError(f"帧号不能为负: {frame_index}")
    if meta.nb_frames >= 0 and frame_index >= meta.nb_frames:
        raise LayoutError(
            f"帧号 {frame_index} 超出范围(共 {meta.nb_frames} 帧, "
            f"帧号 0..{meta.nb_frames - 1})"
        )

    ffmpeg = _ffmpeg_bin("ffmpeg")
    cmd = [
        ffmpeg, "-nostdin", "-v", "error",
        "-i", path,
        "-filter_complex",
        _split_chain(mono_width, meta.height, compressed, frame_index),
        "-map", "[lout]", "-map", "[rout]",
        "-frames:v", "1",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
    ]
    frame_bytes = mono_width * meta.height * 3
    proc = subprocess.run(cmd, capture_output=True)
    if proc.returncode != 0:
        msg = proc.stderr.decode("utf-8", "replace").strip()
        raise LayoutError(f"ffmpeg 解码第 {frame_index} 帧失败: {msg}")
    if len(proc.stdout) < frame_bytes * 2:
        raise LayoutError(
            f"ffmpeg 输出被截断: 期望 {frame_bytes * 2} 字节, "
            f"得到 {len(proc.stdout)}"
        )
    left = bytearray(proc.stdout[:frame_bytes])
    right = bytearray(proc.stdout[frame_bytes:frame_bytes * 2])
    return meta, left, right


def encode_sbs_video(out_path: str, width: int, height: int, fps: float,
                     frames: Iterable[bytes | bytearray],
                     codec: str = "ffv1") -> None:
    """把逐帧产出的 rgb24 全宽并排帧编码为视频(默认 ffv1 无损)。

    合成样片使用; ffv1/mkv 数学无损, 对应点偏差可按生成规则精确核算。
    """
    ffmpeg = _ffmpeg_bin("ffmpeg")
    cmd = [
        ffmpeg, "-nostdin", "-v", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s", f"{width}x{height}", "-r", f"{fps}",
        "-i", "-",
        "-c:v", codec,
        "-pix_fmt", "rgb24" if codec == "ffv1" else "yuv420p",
        out_path,
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE,
                            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    assert proc.stdin is not None
    expected = width * height * 3
    try:
        for frame in frames:
            if len(frame) != expected:
                raise LayoutError("送入编码器的帧尺寸与声明不符")
            proc.stdin.write(bytes(frame))
        proc.stdin.close()
    except BrokenPipeError:  # pragma: no cover - ffmpeg 早退时由 wait 报错
        pass
    stderr = proc.stderr.read().decode("utf-8", "replace")
    code = proc.wait()
    if code != 0:
        raise LayoutError(f"ffmpeg 编码失败: {stderr.strip()}")
