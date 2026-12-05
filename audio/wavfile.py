# -*- coding: utf-8 -*-
"""PCM WAV 读写，仅依赖标准库。

读取时统一转成 [-1, 1] 的 float，按声道返回 list[list[float]]；
写回时按输入的采样位深重新量化，支持 8/16/24/32-bit 无压缩 PCM。
"""

import wave

_SUPPORTED_WIDTHS = (1, 2, 3, 4)


class WavFormatError(ValueError):
    pass


def read_wav(path):
    """读取 PCM WAV。

    返回 dict:
      sample_rate, channels, sample_width, frames, data(list[list[float]])
    """
    with wave.open(path, "rb") as wf:
        if wf.getcomptype() != "NONE":
            raise WavFormatError("只支持无压缩 PCM WAV，收到压缩格式: %s" % wf.getcomptype())
        nch = wf.getnchannels()
        sw = wf.getsampwidth()
        sr = wf.getframerate()
        nframes = wf.getnframes()
        if sw not in _SUPPORTED_WIDTHS:
            raise WavFormatError("不支持的采样位深: %d 字节" % sw)
        raw = wf.readframes(nframes)

    data = [[] for _ in range(nch)]
    bytes_per_frame = nch * sw
    if sw == 1:
        # 8-bit PCM 是无符号的，中点 128
        for fi in range(nframes):
            base = fi * bytes_per_frame
            for c in range(nch):
                data[c].append((raw[base + c] - 128) / 128.0)
        return _result(sr, nch, sw, nframes, data)

    if sw == 2:
        from struct import unpack_from
        for fi in range(nframes):
            base = fi * bytes_per_frame
            for c in range(nch):
                (v,) = unpack_from("<h", raw, base + c * 2)
                data[c].append(v / 32768.0)
        return _result(sr, nch, sw, nframes, data)

    if sw == 3:
        for fi in range(nframes):
            base = fi * bytes_per_frame
            for c in range(nch):
                off = base + c * 3
                x = raw[off] | (raw[off + 1] << 8) | (raw[off + 2] << 16)
                if x & 0x800000:
                    x -= 1 << 24
                data[c].append(x / 8388608.0)
        return _result(sr, nch, sw, nframes, data)

    # sw == 4
    from struct import unpack_from
    for fi in range(nframes):
        base = fi * bytes_per_frame
        for c in range(nch):
            (v,) = unpack_from("<i", raw, base + c * 4)
            data[c].append(v / 2147483648.0)
    return _result(sr, nch, sw, nframes, data)


def _result(sr, nch, sw, nframes, data):
    return {
        "sample_rate": sr,
        "channels": nch,
        "sample_width": sw,
        "frames": nframes,
        "data": data,
    }


def _clamp(v):
    if v > 1.0:
        return 1.0
    if v < -1.0:
        return -1.0
    return v


def write_wav(path, sample_rate, channels, sample_width, data):
    """把 float 声道数据量化写回 PCM WAV，参数与 read_wav 对称。"""
    if sample_width not in _SUPPORTED_WIDTHS:
        raise WavFormatError("不支持的采样位深: %d 字节" % sample_width)
    nframes = len(data[0])
    for ch in data:
        if len(ch) != nframes:
            raise WavFormatError("各声道长度不一致")

    frames = bytearray()
    if sample_width == 1:
        for n in range(nframes):
            for c in range(channels):
                v = int(round(_clamp(data[c][n]) * 128.0)) + 128
                frames.append(v & 0xFF)
    elif sample_width == 2:
        from struct import pack_into
        buf = bytearray(channels * 2 * nframes)
        for n in range(nframes):
            for c in range(channels):
                v = int(round(_clamp(data[c][n]) * 32767.0))
                pack_into("<h", buf, (n * channels + c) * 2, v)
        frames = buf
    elif sample_width == 3:
        for n in range(nframes):
            for c in range(channels):
                v = int(round(_clamp(data[c][n]) * 8388607.0)) & 0xFFFFFF
                frames.append(v & 0xFF)
                frames.append((v >> 8) & 0xFF)
                frames.append((v >> 16) & 0xFF)
    else:
        from struct import pack_into
        buf = bytearray(channels * 4 * nframes)
        for n in range(nframes):
            for c in range(channels):
                v = int(round(_clamp(data[c][n]) * 2147483647.0))
                pack_into("<i", buf, (n * channels + c) * 4, v)
        frames = buf

    with wave.open(path, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(sample_width)
        wf.setframerate(sample_rate)
        wf.writeframes(bytes(frames))
    return nframes
