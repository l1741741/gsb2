#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
make_samples.py — 生成可复现的有声测试样本（纯标准库）

用法：
  python3 make_samples.py <输出目录>
生成：
  meeting_stereo_16bit.wav  2 秒 16-bit 立体声 48kHz（左右声道频率不同，便于独立验证）
  meeting_mono_24bit.wav    1 秒 24-bit 单声道 44.1kHz
"""

import math
import os
import struct
import sys
import wave


def _write_wav(path, nchannels, sampwidth, framerate, frames: bytes):
    with wave.open(path, "wb") as wf:
        wf.setnchannels(nchannels)
        wf.setsampwidth(sampwidth)
        wf.setframerate(framerate)
        wf.writeframes(frames)


def _tone(frame, framerate, freq, amp=0.6):
    return max(-32768, min(32767, int(round(math.sin(2 * math.pi * freq * frame / framerate) * amp * 32767))))


def make_stereo_16bit(path, duration_s=2.0, framerate=48000):
    n = int(duration_s * framerate)
    buf = bytearray()
    for f in range(n):
        left = _tone(f, framerate, 440.0)       # 左声道 440Hz
        right = _tone(f, framerate, 660.0)      # 右声道 660Hz
        buf += struct.pack("<hh", left, right)
    _write_wav(path, 2, 2, framerate, bytes(buf))
    return path, n


def make_mono_24bit(path, duration_s=1.0, framerate=44100):
    n = int(duration_s * framerate)
    peak = (1 << 23) - 1
    buf = bytearray()
    for f in range(n):
        v = int(round(math.sin(2 * math.pi * 330.0 * f / framerate) * 0.5 * peak))
        buf += v.to_bytes(3, "little", signed=True)
    _write_wav(path, 1, 3, framerate, bytes(buf))
    return path, n


def main(argv=None):
    argv = argv if argv is not None else sys.argv[1:]
    out_dir = argv[0] if argv else os.path.join(os.path.dirname(__file__), "..", "sample_data")
    os.makedirs(out_dir, exist_ok=True)
    p1, n1 = make_stereo_16bit(os.path.join(out_dir, "meeting_stereo_16bit.wav"))
    p2, n2 = make_mono_24bit(os.path.join(out_dir, "meeting_mono_24bit.wav"))
    print("已生成：%s（%d 帧）" % (p1, n1))
    print("已生成：%s（%d 帧）" % (p2, n2))


if __name__ == "__main__":
    main()
