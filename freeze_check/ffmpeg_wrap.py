"""ffmpeg / ffprobe 进程封装。

设计约定：
- 只解码视频流（``-an -vn`` 按需使用），不碰音轨，不重编码原片；
- ffprobe 负责给出每帧的实际显示时间戳与帧时长（同时覆盖 CFR / VFR）；
- ffmpeg 只负责把画面解码成原始灰度 / RGB 字节流输出到管道；
- 任何子进程失败都抛出带 ffmpeg 原始日志尾部的异常，便于报告定位原因。
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess

from .errors import VideoDecodeError, VideoProbeError


def _find_tool(name: str) -> str:
    env_path = os.environ.get(f"FREEZE_CHECK_{name.upper()}")
    if env_path and os.path.isfile(env_path) and os.access(env_path, os.X_OK):
        return env_path
    found = shutil.which(name)
    if not found:
        raise VideoProbeError(f"本机找不到可执行文件 {name}，请先安装 ffmpeg 或将其加入 PATH")
    return found


FFMPEG = _find_tool("ffmpeg")
FFPROBE = _find_tool("ffprobe")


def _run(cmd: list[str], error_type: type[Exception], what: str) -> subprocess.Popen:
    try:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
    except OSError as exc:  # pragma: no cover - 环境异常路径
        raise error_type(f"{what} 启动失败：{exc}") from exc
    return proc


def _tail(data: bytes, limit: int = 1200) -> str:
    text = data.decode("utf-8", "replace").strip()
    if len(text) > limit:
        text = "…" + text[-limit:]
    return text


def probe_video(path: str) -> dict:
    """读取容器/视频流信息与逐帧显示时间。

    返回字典：
      ``stream``        视频流信息（width/height/avg_frame_rate/r_frame_rate 等）
      ``format``        容器信息（duration 等）
      ``frames``        逐帧列表，每项含 pts_time / duration_time（缺失为 None）
    """
    cmd = [
        FFPROBE,
        "-v",
        "error",
        "-show_entries",
        "format=duration:stream=index,codec_name,width,height,avg_frame_rate,"
        "r_frame_rate,time_base,nb_frames,pix_fmt",
        "-show_entries",
        "frame=pts_time,duration_time,pkt_duration_time,pict_type",
        "-of",
        "json",
        path,
    ]
    proc = _run(cmd, VideoProbeError, "ffprobe")
    out, err = proc.communicate()
    if proc.returncode != 0:
        raise VideoProbeError(f"ffprobe 读取失败：{_tail(err)}")
    try:
        data = json.loads(out.decode("utf-8", "replace"))
    except json.JSONDecodeError as exc:
        raise VideoProbeError(f"ffprobe 输出无法解析：{exc}") from exc

    streams = [s for s in data.get("streams", []) if s.get("width")]
    if not streams:
        raise VideoProbeError("文件中没有可识别的视频流（可能是纯音频或已损坏）")
    raw_frames = data.get("frames", [])
    frames = []
    for fr in raw_frames:
        pts = fr.get("pts_time")
        dur = fr.get("duration_time")
        pkt_dur = fr.get("pkt_duration_time")
        frames.append(
            {
                "pts_time": _to_float(pts),
                "duration_time": _to_float(dur),
                "pkt_duration_time": _to_float(pkt_dur),
                "pict_type": fr.get("pict_type"),
            }
        )
    return {"stream": streams[0], "format": data.get("format", {}), "frames": frames}


def _to_float(value) -> float | None:
    if value is None or value == "N/A":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def gray_stream(path: str, crop: tuple[int, int, int, int] | None,
                analysis_width: int,
                effective_width: int | None = None
                ) -> subprocess.Popen:
    """启动 ffmpeg，把整段视频按顺序解码为灰度裸流。

    ``crop`` 为 ``(x, y, w, h)`` 时先裁剪再缩放，保证只检查指定画面区域。
    ``effective_width`` 是经 :func:`analysis_dimensions` 收敛后的实际输出宽
    （裁剪后画面可能比 analysis_width 更窄，不能放大）。
    返回 ffmpeg 进程；输出尺寸由调用方用 :func:`analysis_dimensions` 推算，
    并负责按帧读取管道、最后 ``wait``。
    """
    vf_parts = []
    if crop is not None:
        x, y, w, h = crop
        vf_parts.append(f"crop={w}:{h}:{x}:{y}")
    scale_w = effective_width if effective_width is not None else analysis_width
    # 只用于差异计算，缩小到 scale_w 足够灵敏且内存友好，-2 保证偶数尺寸
    vf_parts.append(f"scale={scale_w}:-2")
    vf_parts.append("format=gray")
    cmd = [
        FFMPEG,
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "error",
        "-i",
        path,
        "-an",
        "-sn",
        "-dn",
        # 关键：VFR 文件必须直通，否则 ffmpeg 会按固定帧率复制帧，
        # 导致解码帧号与 ffprobe 的显示时间戳错位
        "-fps_mode",
        "passthrough",
        "-vf",
        ",".join(vf_parts),
        "-f",
        "rawvideo",
        "-pix_fmt",
        "gray",
        "pipe:1",
    ]
    proc = _run(cmd, VideoDecodeError, "ffmpeg 灰度解码")
    # 等 ffmpeg 初始化，尽早拿到尺寸错误；尺寸由滤镜链决定，这里按比例推算
    return proc


def analysis_dimensions(src_w: int, src_h: int,
                        crop: tuple[int, int, int, int] | None,
                        analysis_width: int) -> tuple[int, int]:
    """根据源尺寸与裁剪框推算灰度裸流的输出尺寸。

    ffmpeg 的 ``scale=W:-2`` 在输入本身比 W 更窄时不会放大到 W
    （仅当给定 ``-1`` 类比例约束且显式要求时才放大，默认不放大），
    且高度按“向下取整到偶数”。这里必须与滤镜实际输出严格一致，
    否则按帧读取裸流会整体错位。
    """
    base_w, base_h = (crop[2], crop[3]) if crop else (src_w, src_h)
    out_w = min(analysis_width, base_w)
    raw_h = base_h * out_w / base_w
    out_h = int(raw_h)  # floor
    out_h += out_h % 2  # 保证偶数
    out_h = max(2, out_h)
    return out_w, out_h


def read_gray_frames(proc: subprocess.Popen, frame_size: int):
    """从灰度进程的管道里按帧 yield bytes。

    正常的流结束只可能发生在帧边界；若在帧中间断开说明 ffmpeg 出错。
    """
    stdout = proc.stdout
    assert stdout is not None
    while True:
        chunk = b""
        while len(chunk) < frame_size:
            part = stdout.read(frame_size - len(chunk))
            if not part:
                break
            chunk += part
        if not chunk:
            break
        if len(chunk) != frame_size:
            proc.wait()
            err = proc.stderr.read() if proc.stderr else b""
            raise VideoDecodeError(
                f"灰度流在帧中间截断（收到 {len(chunk)}/{frame_size} 字节），"
                f"ffmpeg 日志：{_tail(err)}"
            )
        yield chunk
    returncode = proc.wait()
    err = proc.stderr.read() if proc.stderr else b""
    if returncode != 0:
        raise VideoDecodeError(f"ffmpeg 灰度解码失败：{_tail(err)}")


def extract_color_frame(path: str, index: int, pts_time: float | None,
                        out_w: int) -> tuple[bytes, int, int] | None:
    """抽取第 ``index`` 帧（显示顺序，从 0 起）的 RGB 裸数据。

    三级定位策略：
      A. 输入端快速 seek 到目标时间附近（现代 ffmpeg 对 mp4 默认帧级精确）；
      B. 输出端按时间戳 seek（从头解码，作为兜底）；
      C. 从头解码并用 ``select=eq(n,...)`` 按全局帧号取。
    调用方可用 :func:`verify_rgb_against_gray` 校验取到的确实是目标帧。
    返回 ``(rgb24 字节, 宽, 高)``；三级都失败返回 None。
    """
    attempts: list[list[str]] = []
    if pts_time is not None and pts_time > 0:
        attempts.append([
            FFMPEG, "-hide_banner", "-nostdin", "-loglevel", "error",
            "-ss", f"{max(0.0, pts_time - 0.05):.3f}", "-i", path,
            "-an", "-sn", "-dn",
            "-fps_mode", "passthrough",
            "-vf", f"scale={out_w}:-2,format=rgb24",
            "-frames:v", "1",
            "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
        ])
        attempts.append([
            FFMPEG, "-hide_banner", "-nostdin", "-loglevel", "error",
            "-i", path,
            "-an", "-sn", "-dn",
            "-fps_mode", "passthrough",
            "-ss", f"{max(0.0, pts_time - 1e-4):.3f}",
            "-vf", f"scale={out_w}:-2,format=rgb24",
            "-frames:v", "1",
            "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
        ])
    attempts.append([
        FFMPEG, "-hide_banner", "-nostdin", "-loglevel", "error",
        "-i", path,
        "-an", "-sn", "-dn",
        "-fps_mode", "passthrough",
        "-vf", f"select='eq(n\\,{index})',scale={out_w}:-2,format=rgb24",
        "-frames:v", "1",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
    ])
    for cmd in attempts:
        data = _capture(cmd)
        if data:
            return data, out_w
    return None


def _capture(cmd: list[str]) -> bytes:
    proc = _run(cmd, VideoDecodeError, "ffmpeg 抽帧")
    out, err = proc.communicate()
    if proc.returncode != 0:
        # 抽帧失败不致命，交给上层兜底/标注
        return b""
    return out
