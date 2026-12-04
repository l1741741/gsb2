"""本机 ffmpeg 管道封装。

- 按时间区间用输入跳转（默认 accurate_seek）解码，-copyts 保留绝对时间戳；
- 用 ``field=top/bottom`` 滤镜在 ffmpeg 内部分离奇偶场，再缩放到分析/预览尺寸；
- 导出时把 Python 排好序的逐场 RGB 帧管道送入 libx264。

所有解码都输出裸流（gray8 / rgb24），帧边界由调用方按固定尺寸 read 精确切分。
"""

from __future__ import annotations

import os
import re
import subprocess
from dataclasses import dataclass
from typing import IO

from .probe import find_ffmpeg

_PTS_RE = re.compile(r"pts_time:([0-9]+(?:\.[0-9]+)?)")


class FFmpegError(RuntimeError):
    pass


def _base_decode_cmd(path: str, start_sec: float, parity: str,
                     out_w: int, out_h: int, pix_fmt: str,
                     with_showinfo: bool) -> list[str]:
    if parity not in ("top", "bottom"):
        raise ValueError(f"parity 必须是 top/bottom，收到 {parity!r}")
    vf = f"field={parity},scale={out_w}:{out_h}:flags=neighbor,format={pix_fmt}"
    if with_showinfo:
        vf += ",showinfo"
    return _raw_decode_cmd(path, start_sec, vf, out_w, out_h, pix_fmt)


def _raw_decode_cmd(path: str, start_sec: float, vf: str,
                    out_w: int, out_h: int, pix_fmt: str) -> list[str]:
    return [
        find_ffmpeg(), "-hide_banner", "-nostats", "-loglevel", "info",
        "-ss", f"{start_sec:.6f}",
        "-i", path,
        "-copyts",
        "-map", "0:v:0",
        "-an",
        "-vf", vf,
        "-f", "rawvideo",
        "-pix_fmt", pix_fmt,
        "-",
    ]


def read_exactly(stream: IO[bytes], n: int) -> bytes | None:
    """从管道精确读 n 字节；干净 EOF 返回 None；读到半截抛错。"""
    chunks: list[bytes] = []
    remaining = n
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            if not chunks:
                return None
            raise FFmpegError(f"裸流在帧中途结束：还需 {remaining} 字节，已读 {n - remaining}")
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


@dataclass
class FieldStream:
    """单条场流（top 或 bottom）的裸帧读取器。"""
    parity: str
    width: int
    height: int
    channels: int
    proc: subprocess.Popen
    log_path: str | None
    _log_fh: object | None = None

    @property
    def frame_size(self) -> int:
        return self.width * self.height * self.channels

    def read_frame(self) -> bytes | None:
        return read_exactly(self.proc.stdout, self.frame_size)  # type: ignore[arg-type]

    def pts_times(self) -> list[float]:
        if not self.log_path or not os.path.exists(self.log_path):
            return []
        try:
            with open(self.log_path, "r", encoding="utf-8", errors="replace") as fh:
                text = fh.read()
        except OSError:
            return []
        return [float(m) for m in _PTS_RE.findall(text)]

    def close(self) -> tuple[int, str]:
        err_tail = ""
        try:
            if self.proc.stdout:
                self.proc.stdout.close()
        except OSError:
            pass
        rc = self.proc.wait()
        if self._log_fh is not None:
            try:
                self._log_fh.close()
            except OSError:
                pass
        if rc != 0 and self.log_path and os.path.exists(self.log_path):
            try:
                with open(self.log_path, "r", encoding="utf-8", errors="replace") as fh:
                    err_tail = fh.read()[-2000:]
            except OSError:
                pass
        return rc, err_tail

    def terminate(self) -> None:
        """取样帧数已够、不再读剩余流时，温和终止 ffmpeg（避免 SIGPIPE 噪音）。"""
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                try:
                    self.proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass
        try:
            if self.proc.stdout:
                self.proc.stdout.close()
        except OSError:
            pass
        if self._log_fh is not None:
            try:
                self._log_fh.close()
            except OSError:
                pass


def open_field_stream(path: str, start_sec: float, parity: str,
                      out_w: int, out_h: int, pix_fmt: str = "gray",
                      log_dir: str | None = None,
                      with_showinfo: bool = True) -> FieldStream:
    channels = 1 if pix_fmt == "gray" else 3
    log_path = None
    log_fh = None
    if log_dir is not None:
        os.makedirs(log_dir, exist_ok=True)
        log_path = os.path.join(log_dir, f"decode_{parity}_{pix_fmt}_{out_w}x{out_h}.log")
        log_fh = open(log_path, "wb")  # noqa: SIM115 - 由 FieldStream.close 关闭
    cmd = _base_decode_cmd(path, start_sec, parity, out_w, out_h, pix_fmt, with_showinfo)
    try:
        proc = subprocess.Popen(
            cmd, stdout=subprocess.PIPE,
            stderr=log_fh if log_fh is not None else subprocess.DEVNULL,
            bufsize=frame_bufsize(out_w, out_h, channels),
        )
    except OSError as exc:
        if log_fh:
            log_fh.close()
        raise FFmpegError(f"无法启动 ffmpeg 解码 {path}: {exc}") from exc
    return FieldStream(parity=parity, width=out_w, height=out_h, channels=channels,
                       proc=proc, log_path=log_path, _log_fh=log_fh)


def frame_bufsize(w: int, h: int, ch: int) -> int:
    return max(1 << 20, w * h * ch * 2)


def open_raw_stream(path: str, start_sec: float, vf: str, out_w: int, out_h: int,
                    pix_fmt: str = "rgb24", log_dir: str | None = None,
                    log_name: str = "decode_full",
                    with_showinfo: bool = False) -> FieldStream:
    """按自定义滤镜链解码一条裸流（例如完整源帧缩放）。"""
    channels = 1 if pix_fmt == "gray" else 3
    if with_showinfo and "showinfo" not in vf:
        vf = vf + ",showinfo"
    log_path = None
    log_fh = None
    if log_dir is not None:
        os.makedirs(log_dir, exist_ok=True)
        log_path = os.path.join(log_dir, f"{log_name}_{pix_fmt}_{out_w}x{out_h}.log")
        log_fh = open(log_path, "wb")  # 由 FieldStream.close 关闭
    cmd = _raw_decode_cmd(path, start_sec, vf, out_w, out_h, pix_fmt)
    try:
        proc = subprocess.Popen(
            cmd, stdout=subprocess.PIPE,
            stderr=log_fh if log_fh is not None else subprocess.DEVNULL,
            bufsize=frame_bufsize(out_w, out_h, channels),
        )
    except OSError as exc:
        if log_fh:
            log_fh.close()
        raise FFmpegError(f"无法启动 ffmpeg 解码 {path}: {exc}") from exc
    return FieldStream(parity="raw", width=out_w, height=out_h, channels=channels,
                       proc=proc, log_path=log_path, _log_fh=log_fh)


class FieldPairReader:
    """同步读取同一区间的 top/bottom 两条场流，按源帧配对。"""

    def __init__(self, top: FieldStream, bottom: FieldStream):
        self.top = top
        self.bottom = bottom
        self.frames_read = 0

    @classmethod
    def open(cls, path: str, start_sec: float, out_w: int, out_h: int,
             pix_fmt: str = "gray", log_dir: str | None = None,
             with_showinfo: bool = True) -> "FieldPairReader":
        top = open_field_stream(path, start_sec, "top", out_w, out_h,
                                pix_fmt, log_dir, with_showinfo)
        bottom = open_field_stream(path, start_sec, "bottom", out_w, out_h,
                                   pix_fmt, log_dir, with_showinfo)
        return cls(top, bottom)

    def read_pair(self) -> tuple[bytes, bytes] | None:
        t = self.top.read_frame()
        b = self.bottom.read_frame()
        if t is None and b is None:
            return None
        if t is None or b is None:
            raise FFmpegError(
                f"top/bottom 场流帧数不一致（第 {self.frames_read} 对之后）："
                f"top={'EOF' if t is None else 'ok'}, bottom={'EOF' if b is None else 'ok'}"
            )
        self.frames_read += 1
        return t, b

    def close(self) -> tuple[int, int, str, str]:
        """正常读到 EOF 后回收两个进程，返回 (rc_top, rc_bottom, err_top, err_bottom)。"""
        rc_t, err_t = self.top.close()
        rc_b, err_b = self.bottom.close()
        return rc_t, rc_b, err_t, err_b

    def terminate(self) -> None:
        """按区间帧数提前停止时终止两个解码进程。"""
        self.top.terminate()
        self.bottom.terminate()


def start_video_encoder(out_path: str, width: int, height: int, fps_out: float,
                        crf: int = 18, pix_fmt: str = "yuv420p",
                        preset: str = "medium") -> subprocess.Popen:
    """启动 raw rgb24 输入 → H.264 mp4 输出的编码器（无音频）。"""
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    cmd = [
        find_ffmpeg(), "-y", "-hide_banner", "-loglevel", "error",
        "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s", f"{width}x{height}",
        "-r", f"{fps_out:.6f}",
        "-i", "-",
        "-an",
        "-c:v", "libx264",
        "-preset", preset,
        "-crf", str(crf),
        "-pix_fmt", pix_fmt,
        "-movflags", "+faststart",
        out_path,
    ]
    return subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                            stderr=subprocess.PIPE)


def run_ffmpeg_simple(cmd: list[str], input_bytes: bytes | None = None,
                      timeout: int | None = None) -> subprocess.CompletedProcess:
    """运行普通 ffmpeg 命令（小样生成/合成用），失败时带上 stderr 尾部。"""
    proc = subprocess.run(cmd, input=input_bytes, capture_output=True,
                          timeout=timeout, check=False)
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace")[-3000:]
        raise FFmpegError(f"命令失败 ({proc.returncode}): {' '.join(cmd[:6])}...\n{err}")
    return proc
