#!/usr/bin/env python3
"""生成验证流程用的测试素材：阶跃、单侧尖峰、静音、平稳片段。

仅用标准库直接写 48kHz/16bit 立体声 WAV，不依赖第三方包。
"""

import math
import struct
import sys
import wave
from pathlib import Path

SR = 48000


def write_wav(path: Path, frames: list[tuple[float, float]]) -> None:
    with wave.open(str(path), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(b"".join(
            struct.pack("<hh",
                        max(-32768, min(32767, round(l * 32767))),
                        max(-32768, min(32767, round(r * 32767))))
            for l, r in frames
        ))


def sine(amp: float, freq: float, n: int, phase: float = 0.0):
    for i in range(n):
        yield amp * math.sin(2 * math.pi * freq * i / SR + phase)


def make_step(path: Path) -> None:
    """前 4s 安静、后 4s 大 18 dB：t=4.0s 处有一次明显阶跃。"""
    frames = []
    for v in sine(0.02, 440, 4 * SR):
        frames.append((v, v))
    for v in sine(0.16, 440, 4 * SR):
        frames.append((v, v))
    write_wav(path, frames)


def make_spike(path: Path) -> None:
    """6s 平稳底噪，t=3.0s 处左声道单独一个 30ms 近满幅尖峰（一侧先削波）。"""
    frames = []
    for i, v in enumerate(sine(0.05, 330, 6 * SR)):
        t = i / SR
        if 3.0 <= t < 3.03:
            frames.append((0.999 * math.sin(2 * math.pi * 3000 * t), v))
        else:
            frames.append((v, v))
    write_wav(path, frames)


def make_silence(path: Path) -> None:
    """3s 数字静音。"""
    write_wav(path, [(0.0, 0.0)] * (3 * SR))


def make_steady(path: Path) -> None:
    """6s 平稳正弦，作为可正常达标的对照。"""
    frames = [(v, v) for v in sine(0.1, 440, 6 * SR)]
    write_wav(path, frames)


def main() -> None:
    out_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("fixtures")
    out_dir.mkdir(parents=True, exist_ok=True)
    make_step(out_dir / "step.wav")
    make_spike(out_dir / "spike.wav")
    make_silence(out_dir / "silence.wav")
    make_steady(out_dir / "steady.wav")
    print(f"已生成测试素材: {out_dir}")


if __name__ == "__main__":
    main()
