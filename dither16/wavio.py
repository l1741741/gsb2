"""最小 PCM WAV 读写层（仅依赖标准库）。

- 读取：支持 WAVE_FORMAT_PCM(0x0001) 与 WAVE_FORMAT_EXTENSIBLE(0xFFFE,
  子类型为 PCM) 的 24 位 PCM WAV，按块流式解码，避免整文件驻留内存。
- 写入：16 位 PCM（转换输出与误差校听文件）和 24 位 PCM（自检样片）。

内部统一用「每声道整数码」表示采样：24 位输入码范围 [-2^23, 2^23-1]，
16 位输出码范围 [-2^15, 2^15-1]。
"""
from __future__ import annotations

import array
import os
import struct
import sys
import wave
from dataclasses import dataclass


class WavError(ValueError):
    """WAV 容器或格式不受支持。"""


@dataclass(frozen=True)
class WavInfo:
    path: str
    sample_rate: int
    channels: int
    sampwidth: int          # 字节数，2 或 3
    frames: int             # 每个声道的采样数
    data_offset: int        # data 块负载起始字节偏移
    data_size: int          # data 块负载字节数


def _read_exact(f, n: int) -> bytes:
    buf = f.read(n)
    if len(buf) != n:
        raise WavError("WAV 文件被截断")
    return buf


def read_wav_info(path: str) -> WavInfo:
    """解析 RIFF/WAVE 头，返回格式信息与 data 块位置。"""
    with open(path, "rb") as f:
        riff = _read_exact(f, 12)
        if riff[:4] != b"RIFF" or riff[8:12] != b"WAVE":
            raise WavError(f"{path}: 不是合法的 RIFF/WAVE 文件")

        fmt_body: bytes | None = None
        data_offset = -1
        data_size = -1

        while True:
            hdr = f.read(8)
            if len(hdr) < 8:
                break
            chunk_id, chunk_size = struct.unpack("<4sI", hdr)
            body_start = f.tell()

            if chunk_id == b"fmt ":
                fmt_body = _read_exact(f, chunk_size)
                # 块按偶数字节对齐，跳过填充字节
                if chunk_size & 1:
                    f.seek(1, os.SEEK_CUR)
            elif chunk_id == b"data":
                data_offset = body_start
                data_size = chunk_size
                break  # 标准 WAV 中 fmt 必先于 data
            else:
                f.seek(chunk_size + (chunk_size & 1), os.SEEK_CUR)

        if fmt_body is None:
            raise WavError(f"{path}: 缺少 fmt 块")
        if data_offset < 0:
            raise WavError(f"{path}: 缺少 data 块")
        if len(fmt_body) < 16:
            raise WavError(f"{path}: fmt 块长度不足")

        tag, channels, sample_rate, _byte_rate, block_align, bits = struct.unpack(
            "<HHIIHH", fmt_body[:16]
        )

        is_pcm = tag == 0x0001
        if tag == 0xFFFE and len(fmt_body) >= 38:
            # WAVEFORMATEXTENSIBLE 的 SubFormat GUID 位于扩展区偏移 22，
            # PCM 子类型 GUID 前两字节为 0x0001（小端）。
            sub_tag = struct.unpack("<H", fmt_body[22:24])[0]
            is_pcm = sub_tag == 0x0001
        if not is_pcm:
            raise WavError(
                f"{path}: 仅支持 PCM WAV（检测到格式标签 0x{tag:04X}，"
                "浮点/压缩格式请先导出为 PCM）"
            )
        if channels not in (1, 2):
            raise WavError(f"{path}: 仅支持单声道或立体声，检测到 {channels} 声道")
        if bits not in (16, 24):
            raise WavError(f"{path}: 仅支持 24 位输入（本工具也写 16 位输出），检测到 {bits} 位")
        if block_align != channels * (bits // 8):
            raise WavError(
                f"{path}: blockAlign={block_align} 与 {channels} 声道 × {bits} 位不一致"
            )

        frames = data_size // block_align
        return WavInfo(
            path=path,
            sample_rate=sample_rate,
            channels=channels,
            sampwidth=bits // 8,
            frames=frames,
            data_offset=data_offset,
            data_size=data_size,
        )


def decode_s24_interleaved(raw: bytes) -> list[int]:
    """把交错的 24 位小端有符号 PCM 字节解码为整数码列表。"""
    count = len(raw) // 3
    out = [0] * count
    j = 0
    for i in range(count):
        b0 = raw[j]
        b1 = raw[j + 1]
        b2 = raw[j + 2]
        j += 3
        v = b0 | (b1 << 8) | (b2 << 16)
        if b2 & 0x80:  # 符号扩展
            v -= 1 << 24
        out[i] = v
    return out


def encode_s24_interleaved(samples: list[int]) -> bytes:
    """把交错整数码编码为 24 位小端有符号 PCM（调用方负责范围合法）。"""
    out = bytearray(len(samples) * 3)
    j = 0
    for v in samples:
        v &= 0xFFFFFF
        out[j] = v & 0xFF
        out[j + 1] = (v >> 8) & 0xFF
        out[j + 2] = (v >> 16) & 0xFF
        j += 3
    return bytes(out)


class WavReader:
    """按块读取 24 位 WAV；``read_block`` 返回交错整数码，末尾块可能较短。"""

    def __init__(self, path: str):
        self.info = read_wav_info(path)
        if self.info.sampwidth != 3:
            raise WavError(
                f"{path}: 转换输入必须是 24 位 PCM（检测到 {self.info.sampwidth * 8} 位；"
                "16 位文件无需再转换）"
            )
        self._f = open(path, "rb")
        self._f.seek(self.info.data_offset)
        self._frames_read = 0

    def __enter__(self) -> "WavReader":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def close(self) -> None:
        if not self._f.closed:
            self._f.close()

    @property
    def frames_read(self) -> int:
        return self._frames_read

    def read_block(self, block_frames: int = 4096) -> list[int] | None:
        """读取至多 block_frames 个帧；文件结束返回 None。"""
        nbytes = block_frames * self.info.channels * 3
        raw = self._f.read(nbytes)
        if not raw:
            return None
        samples = decode_s24_interleaved(raw)
        self._frames_read += len(samples) // self.info.channels
        return samples


def _s16_bytes(codes) -> bytes:
    arr = array.array("h", codes)
    if sys.byteorder != "little":
        arr.byteswap()
    return arr.tobytes()


def write_s16_wav(path: str, sample_rate: int, channels: int, codes) -> None:
    """把一整块（或可迭代的）交错 16 位整数码写成 WAV。"""
    with wave.open(path, "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(_s16_bytes(list(codes)))


class S16WavWriter:
    """分块写 16 位 PCM WAV。"""

    def __init__(self, path: str, sample_rate: int, channels: int):
        self._w = wave.open(path, "wb")
        self._w.setnchannels(channels)
        self._w.setsampwidth(2)
        self._w.setframerate(sample_rate)
        self.frames_written = 0

    def write_block(self, codes) -> None:
        codes = list(codes)
        self._w.writeframes(_s16_bytes(codes))
        self.frames_written += len(codes) // self._w.getnchannels()

    def close(self) -> None:
        self._w.close()

    def __enter__(self) -> "S16WavWriter":
        return self

    def __exit__(self, *exc) -> None:
        self.close()


def write_s24_wav(path: str, sample_rate: int, channels: int, samples: list[int]) -> None:
    """写 24 位 PCM WAV（用于生成自检样片）。"""
    with wave.open(path, "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(3)
        w.setframerate(sample_rate)
        w.writeframes(encode_s24_interleaved(samples))


def read_s16_interleaved(path: str) -> list[int]:
    """读回 16 位 WAV 的全部交错整数码（测试与校验用）。"""
    with wave.open(path, "rb") as w:
        if w.getsampwidth() != 2 or w.getcomptype() != "NONE":
            raise WavError(f"{path}: 不是 16 位 PCM WAV")
        raw = w.readframes(w.getnframes())
    arr = array.array("h")
    arr.frombytes(raw)
    if sys.byteorder != "little":
        arr.byteswap()
    return list(arr)
