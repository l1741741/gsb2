"""WAV 读写：支持 PCM 8/16/24/32-bit 与 IEEE float 32/64-bit，内部统一为 float64 [-1, 1]。

只用标准库（wave 模块对非 PCM 格式支持不全，这里直接解析 RIFF 容器）。
"""
from __future__ import annotations

import struct
from dataclasses import dataclass

WAVE_FORMAT_PCM = 0x0001
WAVE_FORMAT_IEEE_FLOAT = 0x0003
WAVE_FORMAT_EXTENSIBLE = 0xFFFE


@dataclass
class WavData:
    """内存中的音频：分声道 float64 样本。"""

    channels: list  # list[array('d')]，长度 = 声道数
    sample_rate: int
    sample_width: int  # 源文件每样本字节数
    is_float: bool

    @property
    def num_channels(self) -> int:
        return len(self.channels)

    @property
    def num_frames(self) -> int:
        return len(self.channels[0]) if self.channels else 0

    def require_stereo(self) -> None:
        if self.num_channels != 2:
            raise ValueError(f"本工具只处理立体声 WAV，输入为 {self.num_channels} 声道")


def _read_fmt_chunk(data: bytes, offset: int, size: int):
    """解析 fmt 块，返回 (format_tag, channels, sample_rate, sample_width, valid_bits)。"""
    if size < 16:
        raise ValueError("fmt 块长度不足 16 字节，不是合法 WAV")
    format_tag, channels, sample_rate, _byte_rate, _block_align, bits = struct.unpack_from(
        "<HHIIHH", data, offset
    )
    valid_bits = bits
    if format_tag == WAVE_FORMAT_EXTENSIBLE and size >= 40:
        # WAVEFORMATEXTENSIBLE：前 16 字节之后是 cbSize(2)+有效位(2)+掩码(4)+GUID(16)
        ext_tag = struct.unpack_from("<H", data, offset + 24)[0]
        if ext_tag in (WAVE_FORMAT_PCM, WAVE_FORMAT_IEEE_FLOAT):
            format_tag = ext_tag
        valid_bits = struct.unpack_from("<H", data, offset + 18)[0] or bits
    sample_width = bits // 8
    return format_tag, channels, sample_rate, sample_width, valid_bits


def _decode_samples(raw: bytes, format_tag: int, sample_width: int, nchannels: int, nframes: int):
    """交错字节 -> 分声道 float64 数组。"""
    from array import array

    out = [array("d", [0.0]) * nframes for _ in range(nchannels)]
    scale_int = float(1 << (sample_width * 8 - 1))

    if format_tag == WAVE_FORMAT_PCM:
        if sample_width == 1:
            # 8-bit PCM 是无符号
            for i in range(nframes):
                base = i * nchannels
                for c in range(nchannels):
                    out[c][i] = (raw[base + c] - 128) / 128.0
        elif sample_width == 2:
            n = nframes * nchannels
            vals = struct.unpack("<%dh" % n, raw[: n * 2])
            for c in range(nchannels):
                col = out[c]
                for i in range(nframes):
                    col[i] = vals[i * nchannels + c] / 32768.0
        elif sample_width == 3:
            for i in range(nframes):
                base = i * nchannels * 3
                for c in range(nchannels):
                    p = base + c * 3
                    b = raw[p] | (raw[p + 1] << 8) | (raw[p + 2] << 16)
                    if b & 0x800000:
                        b -= 0x1000000
                    out[c][i] = b / 8388608.0
        elif sample_width == 4:
            n = nframes * nchannels
            vals = struct.unpack("<%di" % n, raw[: n * 4])
            for c in range(nchannels):
                col = out[c]
                for i in range(nframes):
                    col[i] = vals[i * nchannels + c] / 2147483648.0
        else:
            raise ValueError(f"不支持的 PCM 位深: {sample_width * 8}-bit")
        return out

    if format_tag == WAVE_FORMAT_IEEE_FLOAT:
        if sample_width == 4:
            n = nframes * nchannels
            vals = struct.unpack("<%df" % n, raw[: n * 4])
            for c in range(nchannels):
                col = out[c]
                for i in range(nframes):
                    col[i] = vals[i * nchannels + c]
        elif sample_width == 8:
            n = nframes * nchannels
            vals = struct.unpack("<%dd" % n, raw[: n * 8])
            for c in range(nchannels):
                col = out[c]
                for i in range(nframes):
                    col[i] = vals[i * nchannels + c]
        else:
            raise ValueError(f"不支持的 float 位深: {sample_width * 8}-bit")
        return out

    raise ValueError(f"不支持的 WAV 编码: format_tag=0x{format_tag:04x}")


def read_wav(path: str) -> WavData:
    """读取 WAV 文件。"""
    with open(path, "rb") as f:
        data = f.read()
    if len(data) < 12 or data[0:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise ValueError(f"{path} 不是 RIFF/WAVE 文件")

    pos = 12
    fmt = None
    audio_bytes = None
    while pos + 8 <= len(data):
        chunk_id = data[pos : pos + 4]
        chunk_size = struct.unpack_from("<I", data, pos + 4)[0]
        body = pos + 8
        if body + chunk_size > len(data):
            raise ValueError(f"{path} 的 {chunk_id!r} 块超出文件长度")
        if chunk_id == b"fmt ":
            fmt = _read_fmt_chunk(data, body, chunk_size)
        elif chunk_id == b"data":
            audio_bytes = data[body : body + chunk_size]
        pos = body + chunk_size + (chunk_size & 1)  # 块按偶数字节对齐

    if fmt is None:
        raise ValueError(f"{path} 缺少 fmt 块")
    if audio_bytes is None:
        raise ValueError(f"{path} 缺少 data 块")

    format_tag, channels, sample_rate, sample_width, _valid_bits = fmt
    if channels < 1:
        raise ValueError("声道数必须 >= 1")
    if sample_rate <= 0:
        raise ValueError("采样率必须为正数")
    frame_size = sample_width * channels
    nframes = len(audio_bytes) // frame_size
    if nframes == 0:
        raise ValueError(f"{path} 没有音频样本")
    ch = _decode_samples(audio_bytes, format_tag, sample_width, channels, nframes)
    return WavData(channels=ch, sample_rate=sample_rate, sample_width=sample_width,
                   is_float=(format_tag == WAVE_FORMAT_IEEE_FLOAT))


def _encode_samples(wav: WavData, sample_width: int, is_float: bool):
    """分声道 float64 -> 交错字节；返回 (字节, 削波样本数, 最大幅度)。"""
    nframes = wav.num_frames
    nchannels = wav.num_channels
    flat = [0.0] * (nframes * nchannels)
    for i in range(nframes):
        base = i * nchannels
        for c in range(nchannels):
            flat[base + c] = wav.channels[c][i]

    peak = 0.0
    for v in flat:
        a = abs(v)
        if a > peak:
            peak = a

    clipped = 0
    if is_float:
        if sample_width == 4:
            return struct.pack("<%df" % len(flat), *flat), clipped, peak
        if sample_width == 8:
            return struct.pack("<%dd" % len(flat), *flat), clipped, peak
        raise ValueError("float WAV 只支持 32/64-bit")

    if sample_width == 1:
        out = bytearray(len(flat))
        for i, v in enumerate(flat):
            x = round(v * 128.0)
            if x > 127:
                x, clipped = 127, clipped + 1
            elif x < -128:
                x, clipped = -128, clipped + 1
            out[i] = x + 128
        return bytes(out), clipped, peak

    if sample_width == 2:
        ints = []
        for v in flat:
            x = round(v * 32768.0)
            if x > 32767:
                x, clipped = 32767, clipped + 1
            elif x < -32768:
                x, clipped = -32768, clipped + 1
            ints.append(x)
        return struct.pack("<%dh" % len(ints), *ints), clipped, peak

    if sample_width == 3:
        out = bytearray(len(flat) * 3)
        for i, v in enumerate(flat):
            x = round(v * 8388608.0)
            if x > 8388607:
                x, clipped = 8388607, clipped + 1
            elif x < -8388608:
                x, clipped = -8388608, clipped + 1
            p = i * 3
            out[p] = x & 0xFF
            out[p + 1] = (x >> 8) & 0xFF
            out[p + 2] = (x >> 16) & 0xFF
        return bytes(out), clipped, peak

    if sample_width == 4:
        ints = []
        for v in flat:
            x = round(v * 2147483648.0)
            if x > 2147483647:
                x, clipped = 2147483647, clipped + 1
            elif x < -2147483648:
                x, clipped = -2147483648, clipped + 1
            ints.append(x)
        return struct.pack("<%di" % len(ints), *ints), clipped, peak

    raise ValueError(f"不支持的输出位深: {sample_width * 8}-bit")


def write_wav(path: str, wav: WavData, sample_width: int | None = None,
              is_float: bool | None = None) -> dict:
    """写 WAV，默认保持源格式。返回写入统计（含整数格式下的削波数）。"""
    if sample_width is None:
        sample_width = wav.sample_width
    if is_float is None:
        is_float = wav.is_float

    body, clipped, peak = _encode_samples(wav, sample_width, is_float)
    format_tag = WAVE_FORMAT_IEEE_FLOAT if is_float else WAVE_FORMAT_PCM
    nchannels = wav.num_channels
    byte_rate = wav.sample_rate * nchannels * sample_width
    block_align = nchannels * sample_width
    bits = sample_width * 8
    fmt_chunk = struct.pack("<HHIIHH", format_tag, nchannels, wav.sample_rate,
                            byte_rate, block_align, bits)
    header = b"RIFF" + struct.pack("<I", 4 + (8 + len(fmt_chunk)) + (8 + len(body)))
    header += b"WAVE" + b"fmt " + struct.pack("<I", len(fmt_chunk)) + fmt_chunk
    header += b"data" + struct.pack("<I", len(body))
    with open(path, "wb") as f:
        f.write(header)
        f.write(body)
    return {
        "path": path,
        "frames": wav.num_frames,
        "sample_rate": wav.sample_rate,
        "sample_width": sample_width,
        "is_float": is_float,
        "clipped_samples": clipped,
        "peak": peak,
    }
