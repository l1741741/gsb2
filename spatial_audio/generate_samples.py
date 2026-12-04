"""生成可复现的试听样例（纯标准库，确定性信号）。

四路单声道素材各有辨识度：两路不同位置的脉冲、一路持续正弦、
一路短扫频。另生成一份场景 JSON（含跨越 ±180° 边界的头部朝向表）。
"""

import json
import math
import os
import wave

SAMPLE_RATE = 48000
AMPLITUDE = 0.5  # 给多路叠加预留余量，单路本身不削顶


def _write_mono_wav(path, samples, sample_rate):
    frames = bytearray()
    for sample in samples:
        integer = int(round(max(-1.0, min(1.0, sample)) * 32767.0))
        frames.extend(integer.to_bytes(2, "little", signed=True))
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(bytes(frames))


def make_impulse(sample_rate, seconds=0.5, peaks=(0.05, 0.25), amplitude=AMPLITUDE):
    """等幅窄脉冲序列，位置在样本间保持固定，便于核对延迟与左右。"""
    samples = [0.0] * int(round(seconds * sample_rate))
    for time_second in peaks:
        samples[int(round(time_second * sample_rate))] = amplitude
    return samples


def make_sine(sample_rate, seconds, frequency, amplitude=AMPLITUDE):
    """持续正弦音。"""
    count = int(round(seconds * sample_rate))
    return [
        amplitude * math.sin(2.0 * math.pi * frequency * n / sample_rate)
        for n in range(count)
    ]


def make_chirp(sample_rate, seconds, f0=300.0, f1=2400.0, amplitude=AMPLITUDE):
    """指数扫频（短素材），在长输出里可清楚听到首尾静音。"""
    count = int(round(seconds * sample_rate))
    phase = 0.0
    ratio = f1 / f0
    duration = max(count - 1, 1)
    out = []
    for n in range(count):
        # 每步按瞬时频率推进相位，得到指数扫频。
        instant_freq = f0 * ratio ** (n / duration)
        phase += 2.0 * math.pi * instant_freq / sample_rate
        envelope = min(1.0, n / 200.0, (count - 1 - n) / 200.0)
        out.append(amplitude * max(0.0, envelope) * math.sin(phase))
    return out


def generate_sample_pack(output_dir):
    """在 output_dir 下生成四路 WAV 与 scene.json，返回场景文件路径。"""
    os.makedirs(output_dir, exist_ok=True)
    sr = SAMPLE_RATE

    pack = {
        "impulse_left.wav": make_impulse(sr, 0.5, (0.05, 0.25)),
        "impulse_right.wav": make_impulse(sr, 0.5, (0.10, 0.30)),
        "tone_440.wav": make_sine(sr, 3.5, 440.0),
        "chirp_short.wav": make_chirp(sr, 0.4),
    }
    for filename, samples in pack.items():
        _write_mono_wav(os.path.join(output_dir, filename), samples, sr)

    scene = {
        "sample_rate": sr,
        "output_seconds": 4.0,
        "master_gain_db": 0.0,
        "normalize": False,
        "max_itd_seconds": 0.00065,
        # 四路全部可听，分别承担不同检查点：
        # - 左/右脉冲：左右对换，且脉冲在素材内位置不同，便于核对延迟；
        # - 持续音：素材越过输出结尾，尾部被截；头部转动时声像连续变化；
        # - 短扫频：0.4s 短素材放在 1.0s 处，长输出里首尾都是静音，
        #   方位 450° ≡ 90°，验证角度超过一圈。
        "sources": [
            {
                "name": "left_impulse",
                "wav": "impulse_left.wav",
                "azimuth_deg": -90.0,
                "distance_m": 1.0,
                "gain_db": 0.0,
                "offset_seconds": 0.2,
            },
            {
                "name": "right_impulse",
                "wav": "impulse_right.wav",
                "azimuth_deg": 90.0,
                "distance_m": 1.0,
                "gain_db": 0.0,
                "offset_seconds": 1.2,
            },
            {
                "name": "front_tone",
                "wav": "tone_440.wav",
                "azimuth_deg": 0.0,
                "distance_m": 2.0,
                "gain_db": -3.0,
                "offset_seconds": 0.5,
            },
            {
                "name": "rear_chirp",
                "wav": "chirp_short.wav",
                "azimuth_deg": 450.0,  # 450° ≡ 90°，验证超过一圈
                "distance_m": 1.5,
                "gain_db": 0.0,
                "offset_seconds": 1.0,
            },
        ],
        # 头部转动：先保持，再从 +170° 扫到 -170°（短弧跨 ±180°），
        # 之后保持端点朝向。
        "headings": [
            {"time_seconds": 0.0, "azimuth_deg": 0.0},
            {"time_seconds": 0.5, "azimuth_deg": 0.0},
            {"time_seconds": 2.0, "azimuth_deg": 170.0},
            {"time_seconds": 3.0, "azimuth_deg": -170.0},
            {"time_seconds": 4.0, "azimuth_deg": -170.0},
        ],
    }
    scene_path = os.path.join(output_dir, "scene.json")
    with open(scene_path, "w", encoding="utf-8") as handle:
        json.dump(scene, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    return scene_path
