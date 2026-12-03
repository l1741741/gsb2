"""WAV PCM 读写（仅标准库 wave/struct/array）。

支持读取 8/16/24/32 位整数 PCM 的单声道或立体声 WAV；写出固定为
16-bit PCM（试听用途，与量化误差 1 个 PCM 单位的约定一致）。

所有样本统一换算成 [-1, 1) 的 float 后交给引擎，引擎不接触位深。
"""

from __future__ import annotations

import os
import struct
import wave
from dataclasses import dataclass

from .errors import TruncatedWavError, WavFormatError

_CHANNEL_LABELS = ("L", "R")


@dataclass(frozen=True)
class WavInfo:
    path: str
    channels: int
    sample_width: int  # 字节
    frame_rate: int
    n_frames: int
    comp_type: str

    @property
    def bits_per_sample(self) -> int:
        return self.sample_width * 8


def _decode_block(raw: bytes, channels: int, width: int) -> list[float]:
    """把交错 PCM 字节解码为归一化 float（按帧交错的扁平列表）。"""
    if width == 1:
        # 8-bit PCM 是无符号，中心 128
        return [(b - 128) / 128.0 for b in raw]
    if width == 2:
        vals = struct.unpack("<%dh" % (len(raw) // 2), raw)
        return [v / 32768.0 for v in vals]
    if width == 4:
        vals = struct.unpack("<%di" % (len(raw) // 4), raw)
        return [v / 2147483648.0 for v in vals]
    if width == 3:
        out: list[float] = []
        for i in range(0, len(raw), 3):
            b0, b1, b2 = raw[i], raw[i + 1], raw[i + 2]
            v = b0 | (b1 << 8) | (b2 << 16)
            if v & 0x800000:
                v -= 1 << 24  # 补码
            out.append(v / 8388608.0)
        return out
    raise WavFormatError(f"不支持的采样位深 {width * 8} bit")


class WavReader:
    """分帧读取 WAV，残缺数据一定报错而不是静默补零。"""

    def __init__(self, path: str, expected_channels: int | None = None,
                 role: str = "输入"):
        self.path = path
        self.role = role
        try:
            self._wf = wave.open(path, "rb")
        except FileNotFoundError:
            raise
        except wave.Error as exc:
            raise WavFormatError(f"{role}文件 {path} 无法打开: {exc}") from exc

        params = self._wf.getparams()
        if params.comptype != "NONE":
            raise WavFormatError(
                f"{role}文件 {path} 使用了压缩格式 {params.comptype!r}/"
                f"{params.compname!r}，本渲染器只支持整数 PCM"
            )
        if params.sampwidth not in (1, 2, 3, 4):
            raise WavFormatError(
                f"{role}文件 {path} 位深 {params.sampwidth * 8} bit 不受支持"
            )
        if expected_channels is not None and params.nchannels != expected_channels:
            label = "单声道" if expected_channels == 1 else (
                "立体声(2声道)" if expected_channels == 2 else
                f"{expected_channels} 声道"
            )
            raise WavFormatError(
                f"{role}文件 {path} 应为{label}，实际为 {params.nchannels} 声道"
            )
        self.info = WavInfo(
            path=path,
            channels=params.nchannels,
            sample_width=params.sampwidth,
            frame_rate=params.framerate,
            n_frames=params.nframes,
            comp_type=params.comptype,
        )
        self._frames_read = 0

    def read_frames(self, n_frames: int) -> list[list[float]]:
        """读取至多 n_frames 帧，返回按声道分组的列表。

        到达 EOF 时返回空列表；文件头声明的帧数与实际数据不一致、
        或最后一帧被截断时抛 TruncatedWavError。
        """
        wanted = min(n_frames, self.info.n_frames - self._frames_read)
        if wanted <= 0:
            return [[] for _ in range(self.info.channels)]
        raw = self._wf.readframes(wanted)
        width = self.info.sample_width
        frame_bytes = width * self.info.channels
        if len(raw) % frame_bytes != 0:
            got_frames = self._frames_read + len(raw) // frame_bytes
            raise TruncatedWavError(
                self.path, self.info.n_frames, got_frames,
                detail=f"最后一帧不完整（剩余 {len(raw) % frame_bytes} 字节）",
            )
        got = len(raw) // frame_bytes
        flat = _decode_block(raw, self.info.channels, width)
        ch = self.info.channels
        deinterleaved = [flat[i::ch] for i in range(ch)]
        self._frames_read += got
        if got != wanted:
            raise TruncatedWavError(
                self.path, self.info.n_frames, self._frames_read,
                detail="数据区在文件头声明的长度之前结束",
            )
        return deinterleaved

    def read_all_mono(self) -> list[float]:
        data = self.read_frames(self.info.n_frames)
        self.close()
        return data[0]

    def close(self) -> None:
        self._wf.close()

    @property
    def frames_read(self) -> int:
        return self._frames_read

    def __enter__(self) -> "WavReader":
        return self

    def __exit__(self, *exc) -> None:
        self.close()


class StereoWriter:
    """16-bit 立体声 PCM 写出器；量化规则全项目唯一，便于核对 1 LSB。"""

    def __init__(self, path: str, frame_rate: int):
        directory = os.path.dirname(os.path.abspath(path))
        os.makedirs(directory, exist_ok=True)
        self._wf = wave.open(path, "wb")
        self._wf.setnchannels(2)
        self._wf.setsampwidth(2)
        self._wf.setframerate(frame_rate)
        self.path = path
        self.frame_rate = frame_rate
        self._frames_written = 0

    @staticmethod
    def quantize_16(sample: float) -> int:
        """四舍五入到最近整数并夹到 int16 范围（对称，无 -32768 负值坑）。"""
        v = int(round(sample * 32768.0))
        if v > 32767:
            return 32767
        if v < -32768:
            return -32768
        return v

    def write_frames(self, left: list[float], right: list[float]) -> None:
        if len(left) != len(right):
            raise ValueError("左右声道写入帧数不一致")
        buf = bytearray(len(left) * 4)
        pack = struct.pack
        for i, (l, r) in enumerate(zip(left, right)):
            buf[i * 4:i * 4 + 2] = pack("<h", self.quantize_16(l))
            buf[i * 4 + 2:i * 4 + 4] = pack("<h", self.quantize_16(r))
        self._wf.writeframesraw(bytes(buf))
        self._frames_written += len(left)

    def close(self) -> int:
        self._wf.close()
        return self._frames_written

    @property
    def frames_written(self) -> int:
        return self._frames_written

    def __enter__(self) -> "StereoWriter":
        return self

    def __exit__(self, *exc) -> None:
        self.close()


def channel_label(index: int) -> str:
    return _CHANNEL_LABELS[index] if 0 <= index < len(_CHANNEL_LABELS) else str(index)
