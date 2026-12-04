"""PCM WAV 读写（无第三方依赖，仅支持整数 PCM）。

读入统一转成 [-1.0, 1.0] 的 float；写回时按目标位重量化，
并统计量化阶段是否削顶。
"""

import array
import wave


_SUPPORTED_WIDTHS = (1, 2, 3, 4)


class WavFormatError(ValueError):
    """WAV 文件格式不被支持时抛出。"""


def read_mono_wav(path):
    """读取单声道 PCM WAV。

    返回 ``(samples_float, sample_rate)``，样本归一化到 [-1.0, 1.0]。
    仅支持 8/16/24/32 位整数 PCM；多声道、非 PCM、压缩格式都会报错。
    """
    with wave.open(str(path), "rb") as wf:
        channels = wf.getnchannels()
        if channels != 1:
            raise WavFormatError(f"{path} 不是单声道 WAV（声道数={channels}）")
        sample_width = wf.getsampwidth()
        if sample_width not in _SUPPORTED_WIDTHS:
            raise WavFormatError(
                f"{path} 的采样位宽 {sample_width * 8} 位不受支持"
            )
        sample_rate = wf.getframerate()
        frame_count = wf.getnframes()
        raw = wf.readframes(frame_count)

    return _decode_pcm(raw, sample_width, frame_count), sample_rate


def _decode_pcm(raw, width, frame_count):
    if width == 1:
        # 8 位 PCM 是无符号的，静音点在 128。
        return [(b - 128) / 128.0 for b in raw[:frame_count]]
    if width == 2:
        values = array.array("h")
        values.frombytes(raw[: frame_count * 2])
        if array.array("h").itemsize != 2:  # 极端平台兜底
            values = [int.from_bytes(raw[i * 2:i * 2 + 2], "little", signed=True)
                      for i in range(frame_count)]
        return [v / 32768.0 for v in values]
    if width == 3:
        return [
            int.from_bytes(raw[i * 3:i * 3 + 3], "little", signed=True) / 8388608.0
            for i in range(frame_count)
        ]
    # width == 4：32 位有符号整数 PCM。
    values = array.array("i")
    values.frombytes(raw[: frame_count * 4])
    if array.array("i").itemsize != 4:
        values = [int.from_bytes(raw[i * 4:i * 4 + 4], "little", signed=True)
                  for i in range(frame_count)]
    return [v / 2147483648.0 for v in values]


def write_stereo_wav(path, left, right, sample_rate, sample_width=2):
    """写立体声 PCM WAV，返回削顶统计字典。

    ``left``、``right`` 为等长 float 序列，幅度可超出 [-1, 1]；
    超出部分在量化时削顶并计入 ``clipped_samples``。
    支持 16 位（默认）和 24 位输出。
    """
    if len(left) != len(right):
        raise ValueError("左右声道长度不一致")
    if sample_width not in (2, 3):
        raise ValueError("输出仅支持 16 位或 24 位 PCM")

    frames = bytearray()
    peak = 0.0
    clipped = 0
    for l_sample, r_sample in zip(left, right):
        for sample in (l_sample, r_sample):
            magnitude = abs(sample)
            if magnitude > peak:
                peak = magnitude
            if sample >= 1.0:
                clipped += 1
                encoded = _encode_one(1.0, sample_width)
            elif sample <= -1.0:
                clipped += 1
                encoded = _encode_one(-1.0, sample_width)
            else:
                encoded = _encode_one(sample, sample_width)
            frames.extend(encoded)

    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(sample_width)
        wf.setframerate(sample_rate)
        wf.writeframes(bytes(frames))

    return {
        "peak_amplitude": peak,
        "clipped_samples": clipped,
        "frame_count": len(left),
        "sample_width_bits": sample_width * 8,
    }


def _encode_one(sample, width):
    if width == 2:
        integer = int(round(sample * 32767.0))
        integer = max(-32768, min(32767, integer))
        return integer.to_bytes(2, "little", signed=True)
    integer = int(round(sample * 8388607.0))
    integer = max(-8388608, min(8388607, integer))
    return integer.to_bytes(3, "little", signed=True)
