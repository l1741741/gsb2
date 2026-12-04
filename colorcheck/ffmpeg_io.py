"""ffprobe 元数据读取与 ffmpeg 单帧解码。

设计约束：
- 只解码一次目标帧，拿到原始 YUV 字节后所有解释都在 Python 侧完成；
- 不用任何 ffmpeg 色彩滤镜（scale/zscale/colorspace 都会按标签做
  范围或矩阵转换），输出像素格式与解码器原生格式保持一致，保证
  拿到的是码流里的原始 8 位码值；
- 帧号按“显示顺序”（PTS 升序）定义，而不是解码器输出顺序 n
  （含 B 帧时两者不同）。
"""

from __future__ import annotations

import json
import subprocess
from dataclasses import dataclass, field

import numpy as np

from .chroma import chroma_plane_dims

FFMPEG_ACCEPTED_CONTAINERS = {".mp4", ".mov"}

# 本工具明确支持的解码后像素格式：planar 4:2:0、8 位。
# yuvj* 与 yuv* 的平面内存布局完全相同，仅范围标签语义不同。
SUPPORTED_PIX_FMTS = {"yuv420p", "yuvj420p"}

# ffprobe 字段 -> 规范名
_MATRIX_MAP = {
    "bt709": "bt709",
    "bt470bg": "bt601",       # BT.470 BG / SMPTE 170M 都归入 601 系
    "smpte170m": "bt601",
    "bt2020nc": "bt2020nc",
    "bt2020c": "bt2020c",
    "rgb": "rgb",
    "fcc": "fcc",
    "ycgco": "ycgco",
    "smpte240m": "smpte240m",
    "unspecified": None,
    "unknown": None,
    "reserved": "reserved",
}
_RANGE_MAP = {
    "tv": "limited",
    "mpeg": "limited",
    "pc": "full",
    "jpeg": "full",
    "unspecified": None,
    "unknown": None,
}
_PRIMARIES_MAP = {
    "bt709": "bt709",
    "bt470m": "bt470m",
    "bt470bg": "bt470bg",
    "smpte170m": "smpte170m",
    "bt2020": "bt2020",
    "unspecified": None,
    "unknown": None,
}
_TRANSFER_MAP = {
    "bt709": "bt709",
    "smpte170m": "smpte170m",
    "bt470m": "bt470m",
    "bt470bg": "bt470bg",
    "iec61966-2-1": "iec61966-2-1",   # sRGB
    "unspecified": None,
    "unknown": None,
}


class UnsupportedInputError(Exception):
    """输入的位深/像素格式/容器等不在支持范围内，消息含具体原因。"""


@dataclass
class ColorTags:
    """一层（流或帧）上能读到的全部色彩标记，原值与规范值都保留。"""

    layer: str
    matrix_raw: str | None = None
    matrix: str | None = None
    range_raw: str | None = None
    sample_range: str | None = None
    primaries_raw: str | None = None
    primaries: str | None = None
    transfer_raw: str | None = None
    transfer: str | None = None
    chroma_location_raw: str | None = None
    field_order: str | None = None

    def missing_fields(self) -> list[str]:
        missing = []
        if self.matrix is None:
            missing.append("matrix")
        if self.sample_range is None:
            missing.append("range")
        if self.primaries is None:
            missing.append("primaries")
        if self.transfer is None:
            missing.append("transfer")
        return missing


@dataclass
class VideoInfo:
    path: str
    width: int
    height: int
    pix_fmt: str
    bits_per_raw_sample: int | None
    codec_name: str
    chroma_location_effective: str | None
    stream_tags: ColorTags
    frame_tags: ColorTags
    format_tags: dict
    nb_frames_stream: int | None
    frame_count_probed: int
    frame_index: int
    frame_pts: int | None
    frame_pts_time: str | None
    keyframe: bool
    pict_type: str
    warnings: list[str] = field(default_factory=list)


def _run(cmd: list[str]) -> subprocess.CompletedProcess:
    try:
        proc = subprocess.run(
            cmd, capture_output=True, check=False,
        )
    except FileNotFoundError as exc:
        raise RuntimeError(
            f"找不到可执行文件 {cmd[0]!r}，请先安装 ffmpeg 并加入 PATH"
        ) from exc
    if proc.returncode != 0:
        raise RuntimeError(
            f"{cmd[0]} 执行失败 (exit {proc.returncode}):\n"
            f"{proc.stderr.decode('utf-8', 'replace')[-2000:]}"
        )
    return proc


def _parse_tags(layer: str, src: dict) -> ColorTags:
    def pick(*keys):
        for k in keys:
            v = src.get(k)
            if v not in (None, "", "unknown", "unspecified"):
                return str(v)
            if v in ("unknown", "unspecified"):
                return str(v)
        return None

    matrix_raw = pick("color_space", "color_matrix")
    range_raw = pick("color_range")
    primaries_raw = pick("color_primaries")
    transfer_raw = pick("color_transfer")
    chroma_raw = pick("chroma_location")
    return ColorTags(
        layer=layer,
        matrix_raw=matrix_raw,
        matrix=_MATRIX_MAP.get(matrix_raw, matrix_raw),
        range_raw=range_raw,
        sample_range=_RANGE_MAP.get(range_raw),
        primaries_raw=primaries_raw,
        primaries=_PRIMARIES_MAP.get(primaries_raw, primaries_raw),
        transfer_raw=transfer_raw,
        transfer=_TRANSFER_MAP.get(transfer_raw, transfer_raw),
        chroma_location_raw=chroma_raw,
        field_order=src.get("field_order"),
    )


def probe_video(path: str, frame_index: int, probe_limit: int = 0) -> VideoInfo:
    """读取流级与帧级色彩标记，并按显示顺序定位 frame_index。

    probe_limit>0 时只探测前 N 帧（大文件加速）；目标帧超出则自动
    退回全量探测。
    """
    import os

    ext = os.path.splitext(path)[1].lower()
    if ext not in FFMPEG_ACCEPTED_CONTAINERS:
        raise UnsupportedInputError(
            f"容器 {ext or '(无扩展名)'} 不受支持，本工具仅接受 "
            f"{sorted(FFMPEG_ACCEPTED_CONTAINERS)}"
        )

    def _probe(limit: int) -> dict:
        cmd = [
            "ffprobe", "-v", "error", "-print_format", "json",
            "-show_format", "-show_streams", "-show_frames",
        ]
        if limit:
            cmd += ["-read_intervals", f"%+#{limit}"]
        cmd.append(path)
        return json.loads(_run(cmd).stdout or b"{}")

    data = _probe(probe_limit)
    streams = [s for s in data.get("streams", [])
               if s.get("codec_type") == "video"]
    if not streams:
        raise UnsupportedInputError("文件中没有视频流")
    if len(streams) > 1:
        raise UnsupportedInputError(
            f"发现 {len(streams)} 条视频流，本工具暂只支持单视频流输入"
        )
    st = streams[0]

    pix_fmt = st.get("pix_fmt", "")
    bprs = st.get("bits_per_raw_sample")
    bits = int(bprs) if bprs and str(bprs).isdigit() else None
    # 部分封装不写 bits_per_raw_sample，位深从 pix_fmt 尾部数字推断
    import re
    _m = re.search(r"p(\d{2})(le|be)?$", pix_fmt)
    if bits is None and _m:
        bits = int(_m.group(1))
    if bits is not None and bits > 8:
        raise UnsupportedInputError(
            f"位深 {bits} 位（pix_fmt={pix_fmt}）不受支持：本工具只处理 "
            "8 位 SDR；10/12 位 HLG/HDR 内容的量化常数与传递函数不同，"
            "不能套用 8 位 BT.601/709 公式"
        )
    if pix_fmt not in SUPPORTED_PIX_FMTS:
        if pix_fmt in ("nv12", "nv21"):
            reason = "半平面 (semi-planar) NV12/NV21 布局"
        elif pix_fmt.startswith("yuv422"):
            reason = f"4:2:2 色度抽样（pix_fmt={pix_fmt}）"
        elif pix_fmt.startswith("yuv444"):
            reason = f"4:4:4 色度抽样（pix_fmt={pix_fmt}）"
        elif re.search(r"p(10|12|16)", pix_fmt):
            reason = f"高位深像素格式（pix_fmt={pix_fmt}）"
        else:
            reason = f"像素格式 {pix_fmt}"
        raise UnsupportedInputError(
            f"{reason} 不在支持范围：本工具仅接受 planar 4:2:0 8 位 "
            "(yuv420p/yuvj420p)，请先用 ffmpeg 转码或换源文件"
        )

    frames = [f for f in data.get("frames", [])
              if f.get("codec_type", f.get("media_type")) == "video"]
    nb_stream = st.get("nb_frames")
    nb_stream = int(nb_stream) if nb_stream and nb_stream.isdigit() else None

    # 显示顺序 = PTS 升序。无 PTS 的极个别情况退回解码顺序并告警。
    warnings: list[str] = []
    if any(f.get("pts") is None for f in frames):
        warnings.append(
            "部分帧缺少 PTS，帧顺序按解码顺序 n 处理，可能与显示顺序不一致"
        )
        ordered = sorted(enumerate(frames),
                         key=lambda t: (t[1].get("pts") is None,
                                        t[1].get("pts", t[0])))
    else:
        ordered = sorted(enumerate(frames), key=lambda t: int(t[1]["pts"]))

    if probe_limit and frame_index >= len(ordered):
        # 限量探测没覆盖目标帧，全量重来
        return probe_video(path, frame_index, probe_limit=0)
    if frame_index >= len(ordered):
        raise UnsupportedInputError(
            f"帧号 {frame_index} 超出范围：该视频按显示顺序共 "
            f"{len(ordered)} 帧（编号 0..{len(ordered) - 1}）"
        )

    decode_n, target = ordered[frame_index]
    if decode_n != frame_index:
        warnings.append(
            f"显示顺序第 {frame_index} 帧对应解码顺序 n={decode_n}"
            "（流中存在重排序帧/B 帧）"
        )

    stream_tags = _parse_tags("stream", st)
    frame_tags = _parse_tags("frame", target)
    fmt_tags = data.get("format", {}).get("tags", {}) or {}

    # 色度对齐：帧级优先，缺省回退流级；都没有时按 H.264 规范默认 left，
    # 但会在报告里标明这是回退假设而非文件声明。
    chroma_eff = (frame_tags.chroma_location_raw
                  or stream_tags.chroma_location_raw)
    if chroma_eff is None:
        chroma_eff = "left"
        warnings.append(
            "chroma_location 两层均未声明，按 H.264 规范回退假设 left"
            "（topleft），该假设未经文件确认"
        )

    return VideoInfo(
        path=path,
        width=int(st["width"]),
        height=int(st["height"]),
        pix_fmt=pix_fmt,
        bits_per_raw_sample=bits,
        codec_name=st.get("codec_name", "?"),
        chroma_location_effective=chroma_eff,
        stream_tags=stream_tags,
        frame_tags=frame_tags,
        format_tags=fmt_tags,
        nb_frames_stream=nb_stream,
        frame_count_probed=len(ordered),
        frame_index=frame_index,
        frame_pts=int(target["pts"]) if target.get("pts") is not None else None,
        frame_pts_time=target.get("pts_time"),
        keyframe=bool(target.get("key_frame")),
        pict_type=target.get("pict_type", "?"),
        warnings=warnings,
    )


def decode_frame_raw(info: VideoInfo) -> tuple[np.ndarray, np.ndarray, np.ndarray]:  # noqa: F821
    """用 ffmpeg 解码目标帧，返回原始 (Y, Cb, Cr) uint8 平面。

    输出 pix_fmt 与解码器原生格式一致，不挂任何色彩滤镜，
    因此返回的码值就是码流中的原始 YUV 值。
    """
    select_expr = (f"eq(pts\\,{info.frame_pts})"
                   if info.frame_pts is not None
                   else f"eq(n\\,{info.frame_index})")
    w, h = info.width, info.height
    cw, ch = chroma_plane_dims(w, h)
    y_size = w * h
    c_size = cw * ch
    expected = y_size + 2 * c_size
    cmd = [
        "ffmpeg", "-v", "error",
        "-i", info.path,
        "-vf", f"select={select_expr}",
        "-fps_mode", "passthrough",
        "-frames:v", "1",
        "-pix_fmt", info.pix_fmt,   # 原生格式，避免任何转换
        "-f", "rawvideo", "-",
    ]
    proc = _run(cmd)
    buf = proc.stdout
    if len(buf) != expected:
        raise RuntimeError(
            f"解码字节数 {len(buf)} 与期望 {expected} "
            f"(Y {y_size} + 2*C {c_size}) 不符，帧定位或像素格式有误"
        )
    raw = np.frombuffer(buf, dtype=np.uint8)
    y = raw[:y_size].reshape(h, w).copy()
    off = y_size
    cb = raw[off:off + c_size].reshape(ch, cw).copy()
    off += c_size
    cr = raw[off:off + c_size].reshape(ch, cw).copy()
    return y, cb, cr
