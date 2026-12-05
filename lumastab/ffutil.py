"""ffmpeg / ffprobe 子进程封装：只走 rawvideo rgb24 管道，不依赖第三方库。"""

from __future__ import annotations

import json
import subprocess
from fractions import Fraction
from pathlib import Path


class FFmpegError(RuntimeError):
    pass


def _run(cmd: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True)


def probe(path: str | Path) -> dict:
    """返回视频流信息：宽、高、帧率(Fraction)、帧数、像素格式、时长秒。"""
    cmd = [
        "ffprobe", "-v", "error",
        "-select_streams", "v:0",
        "-show_entries",
        "stream=width,height,r_frame_rate,avg_frame_rate,nb_frames,pix_fmt,duration",
        "-of", "json", str(path),
    ]
    p = _run(cmd)
    if p.returncode != 0:
        raise FFmpegError(f"ffprobe 失败：{p.stderr.decode('utf-8', 'replace')}")
    data = json.loads(p.stdout.decode("utf-8"))
    streams = data.get("streams")
    if not streams:
        raise FFmpegError(f"找不到视频流：{path}")
    s = streams[0]
    rfr = Fraction(s["r_frame_rate"])
    afr = Fraction(s.get("avg_frame_rate", "0/1"))
    constant_fps = afr == 0 or afr == rfr
    nb = s.get("nb_frames")
    return {
        "width": int(s["width"]),
        "height": int(s["height"]),
        "fps": rfr,
        "constant_fps": constant_fps,
        "nb_frames": int(nb) if nb and nb.isdigit() else None,
        "pix_fmt": s.get("pix_fmt", "unknown"),
        "duration": float(s["duration"]) if s.get("duration") else None,
    }


class RawReader:
    """把视频逐帧解码成 rgb24（或 gray）字节串的读取器。"""

    def __init__(self, path: str | Path, width: int, height: int,
                 pix_fmt: str = "rgb24"):
        self.pix_fmt = pix_fmt
        self.frame_size = width * height * (1 if pix_fmt == "gray" else 3)
        self.cmd = [
            "ffmpeg", "-v", "error", "-i", str(path),
            "-f", "rawvideo", "-pix_fmt", pix_fmt, "-",
        ]
        self.proc = subprocess.Popen(
            self.cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE
        )
        self._closed = False

    def read_frame(self) -> bytes | None:
        buf = self.proc.stdout.read(self.frame_size)
        if not buf:
            return None
        if len(buf) != self.frame_size:
            raise FFmpegError("解码出的帧尺寸异常，素材可能不是固定规格")
        return buf

    def drain(self) -> None:
        """读完剩余数据，让 ffmpeg 自然收尾（避免 SIGPIPE 假报错）。"""
        if self.proc.stdout:
            while self.proc.stdout.read(self.frame_size):
                pass

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self.proc.stdout:
            self.proc.stdout.close()
        err = self.proc.stderr.read() if self.proc.stderr else b""
        rc = self.proc.wait()
        if rc != 0:
            text = err.decode("utf-8", "replace")
            # Broken pipe 是消费者主动停止读取造成的（如提前关管道），
            # 不是素材解码错误；坏帧/不支持的编码会带独立诊断
            if "Broken pipe" in text:
                return
            raise FFmpegError(f"ffmpeg 解码失败(rc={rc})：{text}")

    def __enter__(self) -> "RawReader":
        return self

    def __exit__(self, *exc) -> None:
        self.close()


class RawWriter:
    """把 rgb24（或 gray）原始帧编码成视频的写入器。

    默认 H.264/yuv444p；蒙版等需要精确保留 0/255 的场景请用
    codec="ffv1"（无损，输出 .mkv）。
    """

    def __init__(
        self,
        path: str | Path,
        width: int,
        height: int,
        fps: Fraction,
        pix_fmt: str = "yuv444p",
        crf: int = 10,
        preset: str = "slow",
        input_pix_fmt: str = "rgb24",
        codec: str = "libx264",
    ):
        self.path = str(path)
        cmd = [
            "ffmpeg", "-y", "-v", "error",
            "-f", "rawvideo", "-pix_fmt", input_pix_fmt,
            "-s", f"{width}x{height}", "-r", str(fps),
            "-i", "-",
            "-c:v", codec,
        ]
        if codec == "libx264":
            cmd += ["-preset", preset, "-crf", str(crf),
                    "-pix_fmt", pix_fmt, "-movflags", "+faststart"]
        elif codec == "ffv1":
            # 无损灰度：0/255 不做受限范围压缩
            cmd += ["-pix_fmt", "gray", "-level", "3"]
        cmd += [self.path]
        self.proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)

    def write_frame(self, buf: bytes | bytearray) -> None:
        if self.proc.stdin:
            self.proc.stdin.write(bytes(buf))

    def close(self) -> None:
        if self.proc.stdin:
            self.proc.stdin.close()
        err = self.proc.stderr.read() if self.proc.stderr else b""
        rc = self.proc.wait()
        if rc != 0:
            raise FFmpegError(
                f"ffmpeg 编码失败(rc={rc})：{err.decode('utf-8', 'replace')}"
            )

    def __enter__(self) -> "RawWriter":
        return self

    def __exit__(self, *exc) -> None:
        self.close()
