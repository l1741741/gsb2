"""ffmpeg/ffprobe 封装：探测、解码为浮点、写回增益结果、参考测量。

本模块只做 I/O 与外部命令调用；响度算法在 dsp.py 内独立实现，
ffmpeg ebur128 的结果仅作为交叉验证参考写入报告。
"""

from __future__ import annotations

import json
import math
import os
import shutil
import struct
import subprocess
from array import array

from .dsp import FS


class MediaError(RuntimeError):
    """媒体文件无法探测或解码。"""


def _run(cmd: list[str], capture: bool = True) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(
            cmd,
            stdout=subprocess.PIPE if capture else None,
            stderr=subprocess.PIPE if capture else None,
            check=False,
        )
    except FileNotFoundError as exc:  # pragma: no cover - 环境问题
        raise MediaError(f"找不到可执行文件: {cmd[0]}") from exc


def require_ffmpeg() -> None:
    for name in ("ffmpeg", "ffprobe"):
        if shutil.which(name) is None:
            raise MediaError(f"环境中未找到 {name}，请先安装 ffmpeg。")


def probe(path: str) -> dict:
    """返回媒体信息：时长、声道数、采样率、是否含视频/音频流。"""
    if not os.path.exists(path):
        raise MediaError(f"文件不存在: {path}")
    proc = _run([
        "ffprobe", "-v", "error", "-print_format", "json",
        "-show_format", "-show_streams", path,
    ])
    if proc.returncode != 0:
        raise MediaError(
            f"ffprobe 无法读取 {path}: {proc.stderr.decode('utf-8', 'replace').strip()}"
        )
    info = json.loads(proc.stdout.decode("utf-8"))
    streams = info.get("streams", [])
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    has_video = any(s.get("codec_type") == "video" for s in streams)
    duration = None
    for src in (info.get("format", {}), audio or {}):
        txt = src.get("duration")
        if txt is not None:
            try:
                duration = float(txt)
                break
            except ValueError:
                pass
    return {
        "path": path,
        "duration_s": duration,
        "has_audio": audio is not None,
        "has_video": has_video,
        "channels": int(audio["channels"]) if audio else 0,
        "sample_rate": int(audio["sample_rate"]) if audio else 0,
        "codec": audio.get("codec_name") if audio else None,
    }


def decode_float(path: str) -> tuple[list[array], int]:
    """解码音频为 48 kHz f32le，按声道拆分为 array('f')。

    返回 (声道列表, 每声道样本数)。无音频流或解码失败时抛 MediaError。
    """
    proc = _run([
        "ffmpeg", "-v", "error", "-i", path,
        "-vn", "-ac", "0", "-ar", str(FS),
        "-c:a", "pcm_f32le", "-f", "f32le", "-",
    ])
    if proc.returncode != 0:
        raise MediaError(
            f"ffmpeg 解码失败 {path}: "
            f"{proc.stderr.decode('utf-8', 'replace').strip()}"
        )
    raw = proc.stdout
    info = probe(path)
    n_ch = info["channels"]
    if n_ch <= 0:
        raise MediaError(f"{path} 没有可解码的音频流")
    total_frames = len(raw) // 4
    if total_frames % n_ch != 0:
        raise MediaError(f"{path} 解码出的 PCM 数据与声道数不一致")
    frames = total_frames // n_ch
    # 先整体解包再按声道交错拆分（比逐样本 struct.unpack 快）
    all_samples = struct.unpack("<%df" % total_frames, raw)
    channels = [array("f", (0.0,)) * frames for _ in range(n_ch)]
    for ch in range(n_ch):
        dst = channels[ch]
        for i in range(frames):
            dst[i] = all_samples[i * n_ch + ch]
    return channels, frames


def encode_wav(channels: list[array], out_path: str,
               sample_rate: int = FS) -> None:
    """把浮点声道交错写为 32-bit IEEE float WAV（WAVE_FORMAT_IEEE_FLOAT=3）。

    标准库 wave 模块只会写 PCM 格式标签，浮点样本会被解码器误判为 int32，
    因此这里手动写 WAV 头。
    """
    import struct as _struct

    n_ch = len(channels)
    frames = len(channels[0])
    byte_depth = 4
    interleaved = array("f", [0.0]) * (frames * n_ch)
    for i in range(frames):
        base = i * n_ch
        for ch in range(n_ch):
            interleaved[base + ch] = channels[ch][i]
    pcm = interleaved.tobytes()

    fmt_chunk = _struct.pack(
        "<HHIIHH",
        3,                       # wFormatTag = IEEE float
        n_ch,
        sample_rate,
        sample_rate * n_ch * byte_depth,  # 平均字节率
        n_ch * byte_depth,                 # 块对齐
        byte_depth * 8,                    # 位深
    )
    with open(out_path, "wb") as fh:
        fh.write(b"RIFF")
        fh.write(_struct.pack("<I", 4 + (8 + len(fmt_chunk)) + (8 + len(pcm))))
        fh.write(b"WAVE")
        fh.write(b"fmt ")
        fh.write(_struct.pack("<I", len(fmt_chunk)))
        fh.write(fmt_chunk)
        fh.write(b"data")
        fh.write(_struct.pack("<I", len(pcm)))
        fh.write(pcm)


def write_adjusted(src_path: str, channels: list[array], out_path: str) -> str:
    """写调整结果。

    - 源含视频：ffmpeg 视频流直接拷贝，音频替换为 24-bit PCM MOV/MP4 容器，
      时长由音频/视频帧结构保持，不重采样、不做时间拉伸。
    - 纯音频：写 32-bit float WAV，方便试听且绝不硬削波。
    """
    info = probe(src_path)
    if info["has_video"]:
        _write_with_video(src_path, channels, out_path)
    else:
        encode_wav(channels, out_path)
    return out_path


def _write_with_video(src_path: str, channels: list[array], out_path: str) -> None:
    n_ch = len(channels)
    frames = len(channels[0])
    interleaved = array("f", [0.0]) * (frames * n_ch)
    for i in range(frames):
        base = i * n_ch
        for ch in range(n_ch):
            interleaved[base + ch] = channels[ch][i]
    cmd = [
        "ffmpeg", "-v", "error", "-y",
        "-i", src_path,
        "-f", "f32le", "-ar", str(FS), "-ac", str(n_ch), "-i", "-",
        "-map", "0:v:0", "-map", "1:a:0",
        "-c:v", "copy",
        "-c:a", "pcm_s24le", "-ar", str(FS), "-ac", str(n_ch),
        "-shortest", out_path,
    ]
    proc = subprocess.run(
        cmd, input=interleaved.tobytes(),
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False,
    )
    if proc.returncode != 0:
        raise MediaError(
            f"写回调整结果失败 {out_path}: "
            f"{proc.stderr.decode('utf-8', 'replace').strip()}"
        )


def ffmpeg_reference(path: str) -> dict:
    """调用 ffmpeg ebur128=peak=true 取参考 I/LRA/TPK，仅用于交叉验证。

    解析失败或文件不可读时返回 {"available": False}。
    """
    proc = _run([
        "ffmpeg", "-hide_banner", "-i", path,
        "-af", "ebur128=peak=true", "-f", "null", "-",
    ])
    text = proc.stderr.decode("utf-8", "replace")
    if proc.returncode != 0:
        return {"available": False, "error": text.strip()[:300]}

    # 只解析 Summary 之后的汇总块，避免抓到逐帧行里门限未打开的 -70.0
    summary = text.split("Summary:")[-1] if "Summary:" in text else text

    def grab(pattern: str):
        import re
        m = re.search(pattern, summary)
        if not m:
            return None
        val = m.group(1)
        if val in ("-inf", "inf"):
            return float("-inf") if val.startswith("-") else float("inf")
        return float(val)

    return {
        "available": True,
        "integrated_lufs": grab(r"I:\s+(-?[0-9.]+|-inf) LUFS"),
        "lra_lu": grab(r"LRA:\s+(-?[0-9.]+) LU"),
        "true_peak_dbfs": grab(r"Peak:\s+(-?[0-9.]+|-inf) dBFS"),
    }
