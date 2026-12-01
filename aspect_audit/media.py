"""Media probing and frame extraction via the local ffmpeg/ffprobe binaries.

Coordinate convention (verified against ffmpeg 9):

* ffprobe reports the display-matrix rotation in degrees.  For ``rotation == 90``
  ffmpeg's own autorotate is equivalent to ``-noautorotate -vf transpose=2`` and
  maps coded normalized coordinates ``(fx, fy)`` to display normalized coords
  ``(fx', fy') = (fy, 1 - fx)``.
* Non-square pixels are corrected by stretching the coded width by ``SAR``
  (``display_width = coded_width * sar_num / sar_den``).  SAR does not change
  normalized edge fractions of the whole frame; it changes the square-pixel
  aspect ratio of every rectangle.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterator

FRAME_READ_CHUNK = 1 << 20


class MediaError(RuntimeError):
    pass


def find_binary(name: str) -> str:
    env = os.environ.get(f"ASPECT_AUDIT_{name.upper()}_BIN")
    if env and Path(env).exists():
        return env
    found = shutil.which(name)
    if not found:
        raise MediaError(
            f"找不到 {name} 可执行文件；请安装 ffmpeg 或设置环境变量 "
            f"ASPECT_AUDIT_{name.upper()}_BIN")
    return found


def ffmpeg_version(ffmpeg_bin: str | None = None) -> str:
    exe = ffmpeg_bin or find_binary("ffmpeg")
    try:
        out = subprocess.run([exe, "-version"], capture_output=True, text=True,
                             check=True, timeout=30).stdout
        return out.splitlines()[0].strip() if out else "ffmpeg"
    except (subprocess.SubprocessError, OSError) as exc:  # pragma: no cover
        return f"ffmpeg (version unavailable: {exc})"


def parse_rate(text: str | None) -> float:
    """Parse an ffprobe rate like '30000/1001' or '25'."""
    if not text or text in ("0/0", "N/A"):
        return 0.0
    try:
        if "/" in text:
            num, den = text.split("/", 1)
            den_f = float(den)
            return float(num) / den_f if den_f else 0.0
        return float(text)
    except (ValueError, ZeroDivisionError):
        return 0.0


def parse_sar(text: str | None) -> tuple[int, int]:
    if not text or text in ("0:1", "1:1", "N/A"):
        return 1, 1
    if ":" in text:
        a, b = text.split(":", 1)
        try:
            return max(1, int(a)), max(1, int(b))
        except ValueError:
            return 1, 1
    return 1, 1


def normalize_rotation(value: float | int | None) -> int:
    """Normalize a rotation angle to one of 0/90/180/270."""
    if value is None:
        return 0
    try:
        deg = float(value)
    except (TypeError, ValueError):
        return 0
    return int(round(deg / 90.0)) * 90 % 360


@dataclass(frozen=True)
class DisplayTransform:
    """Geometry of a video stream in final display (square-pixel) coordinates."""

    path: str
    coded_w: int
    coded_h: int
    sar_num: int = 1
    sar_den: int = 1
    rotation: int = 0  # 0/90/180/270, ffprobe display-matrix convention
    fps: float = 0.0
    duration: float | None = None
    codec: str = ""
    raw: dict = field(default_factory=dict, compare=False, repr=False)

    @property
    def sar_stretched_w(self) -> int:
        """Coded width after applying the sample aspect ratio."""
        if self.sar_num == self.sar_den:
            return self.coded_w
        return max(1, int(round(self.coded_w * self.sar_num / self.sar_den)))

    @property
    def disp_w(self) -> int:
        """Full-display raster width in square pixels (before report scaling)."""
        if self.rotation in (90, 270):
            return self.coded_h
        return self.sar_stretched_w

    @property
    def disp_h(self) -> int:
        if self.rotation in (90, 270):
            return self.sar_stretched_w
        return self.coded_h

    def out_height(self, out_w: int) -> int:
        """Even height that preserves display aspect at report width out_w."""
        h = int(round(out_w * self.disp_h / max(1, self.disp_w)))
        h = max(2, h)
        return h - (h & 1)

    def filter_chain(self, out_w: int, out_h: int, pixfmt: str) -> str:
        """ffmpeg -vf chain producing display-oriented square-pixel frames."""
        parts: list[str] = []
        if (self.sar_num, self.sar_den) != (1, 1):
            parts.append(f"scale={self.sar_stretched_w}:{self.coded_h}:flags=bilinear")
        if self.rotation == 90:
            parts.append("transpose=2")
        elif self.rotation == 270:
            parts.append("transpose=1")
        elif self.rotation == 180:
            parts.append("transpose=1,transpose=1")
        parts.append(f"scale={out_w}:{out_h}:flags=bilinear")
        parts.append("setsar=1")
        parts.append(f"format={pixfmt}")
        return ",".join(parts)

    def map_rect_to_display(self, rect: tuple[float, float, float, float]
                            ) -> tuple[float, float, float, float]:
        """Map a coded-frame normalized rect (l,t,r,b) to display fractions."""
        l, t, r, b = rect
        if self.rotation == 0:
            return l, t, r, b
        if self.rotation == 90:
            # (fx,fy) -> (fy, 1-fx)
            return t, 1.0 - r, b, 1.0 - l
        if self.rotation == 270:
            # (fx,fy) -> (1-fy, fx)
            return 1.0 - b, l, 1.0 - t, r
        # 180
        return 1.0 - r, 1.0 - b, 1.0 - l, 1.0 - t

    def to_dict(self) -> dict:
        return {
            "path": self.path,
            "coded_width": self.coded_w,
            "coded_height": self.coded_h,
            "sample_aspect_ratio": f"{self.sar_num}:{self.sar_den}",
            "rotation_deg": self.rotation,
            "display_width": self.disp_w,
            "display_height": self.disp_h,
            "fps": round(self.fps, 6),
            "duration_sec": self.duration,
            "codec": self.codec,
        }


def probe(path: str | Path, ffprobe_bin: str | None = None) -> DisplayTransform:
    """Run ffprobe and build the display transform for the first video stream."""
    path = str(path)
    if not Path(path).is_file():
        raise MediaError(f"视频文件不存在或不可读: {path}")
    exe = ffprobe_bin or find_binary("ffprobe")
    cmd = [exe, "-v", "error", "-print_format", "json",
           "-show_format", "-show_streams", path]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    except subprocess.SubprocessError as exc:
        raise MediaError(f"ffprobe 调用失败: {exc}") from exc
    if proc.returncode != 0:
        raise MediaError(f"ffprobe 无法读取 {path}: {proc.stderr.strip()[:400]}")
    try:
        info = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise MediaError(f"ffprobe 输出无法解析: {exc}") from exc

    vstreams = [s for s in info.get("streams", [])
                if s.get("codec_type") == "video"]
    if not vstreams:
        raise MediaError(f"文件中没有视频流: {path}")
    st = vstreams[0]

    width = int(st.get("width") or 0)
    height = int(st.get("height") or 0)
    if width <= 0 or height <= 0:
        raise MediaError(f"视频流尺寸异常: {path} {width}x{height}")

    sar_n, sar_d = parse_sar(st.get("sample_aspect_ratio"))
    rotation = 0
    for side in st.get("side_data_list") or []:
        if side.get("side_data_type") == "Display Matrix" and "rotation" in side:
            rotation = normalize_rotation(side.get("rotation"))
            break
    if rotation == 0:
        tags = st.get("tags") or {}
        tag_rot = tags.get("rotate") or tags.get("Rotate")
        if tag_rot:
            rotation = normalize_rotation(tag_rot)

    duration = None
    for candidate in (st.get("duration"), (info.get("format") or {}).get("duration")):
        if candidate:
            try:
                duration = float(candidate)
                break
            except (TypeError, ValueError):
                continue

    fps = parse_rate(st.get("avg_frame_rate")) or parse_rate(st.get("r_frame_rate"))
    return DisplayTransform(
        path=path, coded_w=width, coded_h=height,
        sar_num=sar_n, sar_den=sar_d, rotation=rotation,
        fps=fps, duration=duration, codec=str(st.get("codec_name") or ""),
        raw=info,
    )


def _read_exact(pipe, size: int) -> bytes | None:
    """Read exactly size bytes; return None on clean EOF before any byte."""
    chunks: list[bytes] = []
    remaining = size
    while remaining > 0:
        chunk = pipe.read(remaining)
        if not chunk:
            if not chunks:
                return None
            raise MediaError("ffmpeg 输出的原始帧长度不足（视频可能已损坏或时间窗越界）")
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def iter_sampled_frames(tr: DisplayTransform, start: float, duration: float,
                        sample_fps: float, out_w: int,
                        pixfmt: str = "gray") -> Iterator[tuple[int, float, bytes, int, int]]:
    """Decode a window and yield ``(index, abs_timestamp, raw_bytes, w, h)``.

    Frames are produced in final display coordinates at ``out_w`` width with
    proportional even height.  Sampling is done by the ffmpeg ``fps`` filter.
    Timestamps are approximate (used for segmentation timing only); evidence
    screenshots re-seek precisely.
    """
    ffmpeg = find_binary("ffmpeg")
    out_h = tr.out_height(out_w)
    channels = 1 if pixfmt == "gray" else 3
    frame_size = out_w * out_h * channels
    chain = f"fps={sample_fps:.6f},{tr.filter_chain(out_w, out_h, pixfmt)}"
    cmd = [ffmpeg, "-v", "error", "-nostdin", "-noautorotate",
           "-ss", f"{max(0.0, start):.3f}", "-i", tr.path,
           "-t", f"{max(0.01, duration):.3f}",
           "-vf", chain,
           "-f", "rawvideo", "-pix_fmt", pixfmt, "-"]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    assert proc.stdout is not None and proc.stderr is not None
    # Drain stderr on a background thread so a verbose error cannot fill the
    # pipe buffer and deadlock the frame reader.
    err_chunks: list[bytes] = []

    def _drain_stderr() -> None:
        err_chunks.append(proc.stderr.read())  # type: ignore[union-attr]

    import threading
    err_thread = threading.Thread(target=_drain_stderr, daemon=True)
    err_thread.start()
    idx = 0
    try:
        while True:
            buf = _read_exact(proc.stdout, frame_size)
            if buf is None:
                break
            yield idx, start + idx / max(sample_fps, 1e-6), buf, out_w, out_h
            idx += 1
    finally:
        proc.stdout.close()
        err_thread.join(timeout=5)
        stderr = b"".join(err_chunks).decode(errors="replace")
        rc = proc.wait()
        if rc != 0 and idx == 0:
            raise MediaError(
                f"ffmpeg 解码失败 ({tr.path} @ {start:.2f}s): {stderr.strip()[:500]}")


def grab_frame_rgb(tr: DisplayTransform, time_sec: float,
                   out_w: int = 560) -> tuple[int, int, bytes]:
    """Grab one display-oriented RGB24 frame at an absolute timestamp."""
    ffmpeg = find_binary("ffmpeg")
    out_h = tr.out_height(out_w)
    frame_size = out_w * out_h * 3
    cmd = [ffmpeg, "-v", "error", "-nostdin", "-noautorotate",
           "-ss", f"{max(0.0, time_sec):.3f}", "-i", tr.path,
           "-frames:v", "1",
           "-vf", tr.filter_chain(out_w, out_h, "rgb24"),
           "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]
    proc = subprocess.run(cmd, capture_output=True, timeout=120)
    if proc.returncode != 0:
        raise MediaError(
            f"ffmpeg 截帧失败 ({tr.path} @ {time_sec:.2f}s): "
            f"{proc.stderr.decode(errors='replace').strip()[:500]}")
    if len(proc.stdout) < frame_size:
        raise MediaError(
            f"截帧数据不足: 期望 {frame_size} 字节, 实际 {len(proc.stdout)}")
    return out_w, out_h, proc.stdout[:frame_size]
