"""RIFF/WAV 底层读写。

只支持任务要求的未压缩 PCM：单声道/立体声、16/24-bit。解析时自行遍历
RIFF 块，因此：

- ``fmt `` / ``data`` 之外的块（``cue ``、``LIST/adtl/labl``、
  ``LIST/INFO``、自定义块、块间 padding）不会干扰数据定位；
- ``data`` 载荷只记录偏移与长度，切割时按字节范围流式 seek + 分块拷贝，
  绝不把整条录音读进内存。

写出的分段文件保留原 ``fmt`` 参数与原始音频字节，并把命中的 cue 点以新文件
起点为基准重写位置；cue ID 保持不变，名称通过重建的 ``LIST/adtl/labl``
按同一 ID 关联，因此不会因分段/重编号而错配。
"""

from __future__ import annotations

import os
import struct
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import BinaryIO, Iterable, Optional

__all__ = [
    "WavError",
    "WavParseError",
    "WavFormatError",
    "CuePoint",
    "WavFile",
    "read_wav_info",
    "decode_text",
    "encode_marker_name",
    "chunk_bytes",
    "copy_audio_range",
    "write_cut_wav",
]

CHUNK_HEADER = struct.Struct("<4sI")
CUE_POINT = struct.Struct("<II4sIII")  # id, position, chunkID, chunkStart, blockStart, sampleOffset
FMT_PCM = struct.Struct("<HHIIHH")    # tag, channels, rate, byteRate, blockAlign, bits


class WavError(Exception):
    """WAV 相关错误基类。"""


class WavParseError(WavError):
    """文件结构无法解析。"""


class WavFormatError(WavError):
    """文件编码不在支持范围内（非 PCM / 位深或声道数不支持）。"""


@dataclass
class CuePoint:
    """一个 cue 点。位置一律以 ``sample_offset``（data 块内的采样帧偏移）为准。"""

    cue_id: int
    position: int          # 原始 dwPosition（多数文件与 sample_offset 相同）
    chunk_id: bytes
    chunk_start: int
    block_start: int
    sample_offset: int
    name: Optional[str] = None


@dataclass
class WavFile:
    """解析得到的源 WAV 元信息（不含音频载荷）。"""

    path: Path
    channels: int
    sample_rate: int
    bits_per_sample: int
    block_align: int
    byte_rate: int
    format_tag: int
    data_offset: int       # data 载荷在文件中的起始字节偏移
    data_size: int         # data 载荷字节数（不含 chunk 头与 padding）
    total_frames: int      # data_size // block_align
    cues: list[CuePoint] = field(default_factory=list)
    cue_names: dict[int, str] = field(default_factory=dict)
    #: 需要原样带回输出的 LIST/INFO 块：(chunk 头起始偏移, 含 padding 的整块字节数)
    info_chunk_refs: list[tuple[int, int]] = field(default_factory=list)


def decode_text(raw: bytes) -> str:
    """解码 WAV 内文本：优先 UTF-8，其次中文 Windows 常见的 GBK，最后 latin-1。"""
    for enc in ("utf-8", "gbk", "latin-1"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")  # pragma: no cover


def encode_marker_name(name: str) -> bytes:
    """标记名统一以 UTF-8 + NUL 写入 labl。"""
    return name.encode("utf-8") + b"\x00"


def chunk_bytes(chunk_id: bytes, payload: bytes) -> bytes:
    """组装一个带长度与奇数字节 padding 的 RIFF 块。"""
    out = CHUNK_HEADER.pack(chunk_id, len(payload)) + payload
    if len(payload) & 1:
        out += b"\x00"
    return out


def _parse_cue_payload(payload: bytes, source: Path) -> list[CuePoint]:
    # 标准 cue 块布局：开头一个 DWORD dwNumCuePoints，随后是若干 24 字节 CUEPOINT。
    if len(payload) < 4:
        raise WavParseError(f"{source}: cue 块长度 {len(payload)} 过小")
    (count,) = struct.unpack_from("<I", payload, 0)
    expected_size = 4 + count * CUE_POINT.size
    if expected_size > len(payload):
        raise WavParseError(
            f"{source}: cue 声明 {count} 个标记需要 {expected_size} 字节，"
            f"但块只有 {len(payload)} 字节"
        )
    points: list[CuePoint] = []
    for i in range(count):
        off = 4 + i * CUE_POINT.size
        cue_id, position, chunk_id, chunk_start, block_start, sample_offset = (
            CUE_POINT.unpack_from(payload, off)
        )
        points.append(
            CuePoint(
                cue_id=cue_id,
                position=position,
                chunk_id=chunk_id,
                chunk_start=chunk_start,
                block_start=block_start,
                sample_offset=sample_offset,
            )
        )
    return points


def build_cue_payload(points: Iterable[tuple[int, int]]) -> bytes:
    """构造标准 cue 块载荷：``dwNumCuePoints`` + CUEPOINT 数组。

    ``points`` 为 ``(cue_id, 采样帧位置)``；写出时 dwPosition 与
    dwSampleOffset 都取该帧位置（与主流 WAV 写入器一致）。
    """
    points = list(points)
    records = b"".join(
        CUE_POINT.pack(cue_id, frame, b"data", 0, 0, frame)
        for cue_id, frame in points
    )
    return struct.pack("<I", len(points)) + records


def _parse_adtl_payload(payload: bytes, source: Path) -> dict[int, str]:
    """解析 LIST/adtl 内的 labl 子块，返回 cue ID -> 名称。"""
    names: dict[int, str] = {}
    if len(payload) < 4 or payload[:4] != b"adtl":
        return names
    pos = 4
    while pos + CHUNK_HEADER.size <= len(payload):
        sub_id, sub_size = CHUNK_HEADER.unpack_from(payload, pos)
        body_start = pos + CHUNK_HEADER.size
        body = payload[body_start: body_start + sub_size]
        if len(body) < sub_size:
            raise WavParseError(f"{source}: adtl 子块 {sub_id!r} 被截断")
        if sub_id == b"labl" and sub_size >= 4:
            cue_id = struct.unpack_from("<I", body, 0)[0]
            raw_name = body[4:]
            nul = raw_name.find(b"\x00")
            if nul >= 0:
                raw_name = raw_name[:nul]
            names[cue_id] = decode_text(raw_name)
        pos = body_start + sub_size + (sub_size & 1)
    return names


def read_wav_info(path: str | os.PathLike[str]) -> WavFile:
    """解析 WAV 头与全部元数据块；不读取音频采样载荷。"""
    path = Path(path)
    try:
        f = open(path, "rb")
    except OSError as exc:
        raise WavParseError(f"无法打开 WAV 文件 {path}: {exc}") from exc

    with f:
        header = f.read(12)
        if len(header) < 12:
            raise WavParseError(f"{path}: 文件过小，不是 WAV")
        riff_id, _riff_size, wave_id = struct.unpack("<4sI4s", header)
        if riff_id != b"RIFF" or wave_id != b"WAVE":
            raise WavParseError(f"{path}: 缺少 RIFF/WAVE 标识")

        channels = sample_rate = bits = block_align = byte_rate = format_tag = None
        data_offset = data_size = None
        cues: list[CuePoint] = []
        cue_names: dict[int, str] = {}
        info_refs: list[tuple[int, int]] = []

        while True:
            header_bytes = f.read(CHUNK_HEADER.size)
            if not header_bytes:
                break
            if len(header_bytes) < CHUNK_HEADER.size:
                raise WavParseError(f"{path}: RIFF 块头被截断")
            chunk_id, chunk_size = CHUNK_HEADER.unpack(header_bytes)
            payload_start = f.tell()
            chunk_header_offset = payload_start - CHUNK_HEADER.size

            if chunk_id == b"fmt ":
                payload = f.read(chunk_size)
                if len(payload) != chunk_size:
                    raise WavParseError(f"{path}: fmt 块被截断")
                if chunk_size < FMT_PCM.size:
                    raise WavParseError(f"{path}: fmt 块长度 {chunk_size} 过小")
                (
                    format_tag,
                    channels,
                    sample_rate,
                    byte_rate,
                    block_align,
                    bits,
                ) = FMT_PCM.unpack_from(payload, 0)
                if format_tag == 0xFFFE:  # WAVE_FORMAT_EXTENSIBLE
                    if chunk_size < 40:
                        raise WavFormatError(
                            f"{path}:  EXTENSIBLE fmt 块长度不足，无法确认 PCM 子格式"
                        )
                    subformat = payload[24:40]  # GUID，前 2 字节为底层格式码
                    if subformat[:2] != struct.pack("<H", 1):
                        raise WavFormatError(
                            f"{path}: 仅支持 PCM，EXTENSIBLE 子格式不是 PCM"
                        )
                    valid_bits = struct.unpack_from("<H", payload, 16)[0]
                    if valid_bits:
                        bits = valid_bits
                elif format_tag != 1:
                    raise WavFormatError(
                        f"{path}: 仅支持未压缩 PCM，遇到 format tag={format_tag}"
                    )
                if channels not in (1, 2):
                    raise WavFormatError(f"{path}: 仅支持单声道/立体声，得到 {channels} 声道")
                if bits not in (16, 24):
                    raise WavFormatError(f"{path}: 仅支持 16/24-bit PCM，得到 {bits}-bit")
                if chunk_size & 1:
                    f.read(1)

            elif chunk_id == b"data":
                data_offset = payload_start
                data_size = chunk_size
                # 跳过整个音频载荷（含奇数 padding），继续扫描后续块。
                f.seek(chunk_size + (chunk_size & 1), os.SEEK_CUR)

            elif chunk_id == b"cue ":
                payload = f.read(chunk_size)
                if len(payload) != chunk_size:
                    raise WavParseError(f"{path}: cue 块被截断")
                cues.extend(_parse_cue_payload(payload, path))
                if chunk_size & 1:
                    f.read(1)

            elif chunk_id == b"LIST":
                payload = f.read(chunk_size)
                if len(payload) != chunk_size:
                    raise WavParseError(f"{path}: LIST 块被截断")
                if len(payload) >= 4 and payload[:4] == b"INFO":
                    info_refs.append(
                        (chunk_header_offset, CHUNK_HEADER.size + chunk_size + (chunk_size & 1))
                    )
                elif len(payload) >= 4 and payload[:4] == b"adtl":
                    cue_names.update(_parse_adtl_payload(payload, path))
                if chunk_size & 1:
                    f.read(1)

            else:
                # 未知块（含自定义块）：按长度跳过，不影响定位。
                f.seek(chunk_size + (chunk_size & 1), os.SEEK_CUR)

    if channels is None or sample_rate is None or bits is None:
        raise WavParseError(f"{path}: 缺少有效的 fmt 块")
    if data_offset is None or data_size is None:
        raise WavParseError(f"{path}: 缺少 data 块")
    if block_align is None or block_align <= 0:
        raise WavParseError(f"{path}: block align 非法")
    if data_size % block_align != 0:
        raise WavParseError(
            f"{path}: data 载荷 {data_size} 字节不是 block_align {block_align} 的整数倍"
        )

    for cue in cues:
        cue.name = cue_names.get(cue.cue_id)

    return WavFile(
        path=path,
        channels=channels,
        sample_rate=sample_rate,
        bits_per_sample=bits,
        block_align=block_align,
        byte_rate=byte_rate or sample_rate * block_align,
        format_tag=format_tag or 1,
        data_offset=data_offset,
        data_size=data_size,
        total_frames=data_size // block_align,
        cues=cues,
        cue_names=cue_names,
        info_chunk_refs=info_refs,
    )


def copy_audio_range(
    source_path: str | os.PathLike[str],
    wav: WavFile,
    start_frame: int,
    end_frame: int,
    out_fh: BinaryIO,
    chunk_size: int = 1 << 20,
) -> int:
    """把源文件 ``[start_frame, end_frame)`` 的原始音频字节流式拷到 ``out_fh``。

    每次调用都独立打开源文件并 seek，不依赖任何“上一次读到哪里”的状态；
    内存占用上限约为 ``chunk_size`` 字节。返回拷贝的音频字节数。
    """
    if not (0 <= start_frame <= end_frame <= wav.total_frames):
        raise WavError(
            f"取样帧范围非法: [{start_frame}, {end_frame}) / 共 {wav.total_frames} 帧"
        )
    start_byte = wav.data_offset + start_frame * wav.block_align
    total_bytes = (end_frame - start_frame) * wav.block_align
    remaining = total_bytes
    with open(source_path, "rb") as src:
        src.seek(start_byte)
        while remaining > 0:
            buf = src.read(min(chunk_size, remaining))
            if not buf:
                raise WavParseError(
                    f"{source_path}: 音频数据在预期范围之前结束（还需 {remaining} 字节）"
                )
            out_fh.write(buf)
            remaining -= len(buf)
    return total_bytes


def _read_info_chunks(wav: WavFile) -> bytes:
    """原样读出源中的 LIST/INFO 块字节（数量少，作为元数据保留）。"""
    if not wav.info_chunk_refs:
        return b""
    pieces: list[bytes] = []
    with open(wav.path, "rb") as f:
        for offset, length in wav.info_chunk_refs:
            f.seek(offset)
            chunk = f.read(length)
            if len(chunk) != length:
                raise WavParseError(f"{wav.path}: INFO 块读取不完整")
            pieces.append(chunk)
    return b"".join(pieces)


def write_cut_wav(
    dest: str | os.PathLike[str],
    wav: WavFile,
    cut_start: int,
    cut_end: int,
    markers: Iterable[tuple[int, int, Optional[str]]],
    *,
    copy_info: bool = True,
) -> int:
    """写出一个分段 WAV。

    :param markers: 命中的标记 ``(cue_id, 输出坐标帧, 名称)``，位置已相对新文件
        起点重算；cue ID 与名称的对应关系原样保留。
    :return: 最终文件字节数。
    """
    dest = Path(dest)
    if not (0 <= cut_start < cut_end <= wav.total_frames):
        raise WavError(f"写出范围非法: [{cut_start}, {cut_end}) / {wav.total_frames}")

    frame_count = cut_end - cut_start
    audio_bytes = frame_count * wav.block_align

    fmt_payload = FMT_PCM.pack(
        1,
        wav.channels,
        wav.sample_rate,
        wav.sample_rate * wav.block_align,
        wav.block_align,
        wav.bits_per_sample,
    )
    fmt_chunk = chunk_bytes(b"fmt ", fmt_payload)

    ordered_markers = sorted(markers, key=lambda m: (m[1], m[0]))
    cue_chunk = (
        chunk_bytes(b"cue ", build_cue_payload(
            [(cue_id, out_frame) for cue_id, out_frame, _name in ordered_markers]
        ))
        if ordered_markers
        else b""
    )

    labl_body = b"".join(
        chunk_bytes(b"labl", struct.pack("<I", cue_id) + encode_marker_name(name))
        for cue_id, _out_frame, name in ordered_markers
        if name is not None
    )
    adtl_chunk = chunk_bytes(b"LIST", b"adtl" + labl_body) if labl_body else b""

    info_blob = _read_info_chunks(wav) if copy_info else b""
    data_chunk_header = CHUNK_HEADER.pack(b"data", audio_bytes)
    data_pad = b"\x00" if audio_bytes & 1 else b""

    riff_size = (
        4  # WAVE
        + len(fmt_chunk)
        + len(cue_chunk)
        + len(adtl_chunk)
        + len(data_chunk_header)
        + audio_bytes
        + len(data_pad)
        + len(info_blob)
    )

    dest.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        dir=str(dest.parent), prefix="." + dest.name + ".", suffix=".tmp"
    )
    tmp_path = Path(tmp_name)
    # mkstemp 默认 0600；按当前 umask 放宽到常规产物权限（如 0644），
    # 方便把切出的文件直接交给音效编辑同事。
    umask = os.umask(0)
    os.umask(umask)
    try:
        os.fchmod(fd, 0o666 & ~umask)
    except OSError:
        pass
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(b"RIFF")
            out.write(struct.pack("<I", riff_size))
            out.write(b"WAVE")
            out.write(fmt_chunk)
            if cue_chunk:
                out.write(cue_chunk)
            if adtl_chunk:
                out.write(adtl_chunk)
            out.write(data_chunk_header)
            copy_audio_range(wav.path, wav, cut_start, cut_end, out)
            if data_pad:
                out.write(data_pad)
            if info_blob:
                out.write(info_blob)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp_path, dest)
    except BaseException:
        try:
            tmp_path.unlink()
        except OSError:
            pass
        raise

    return dest.stat().st_size
