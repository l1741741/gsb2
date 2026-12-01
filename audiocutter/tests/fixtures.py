"""Deterministic test media: sample-accurate pulses muxed into short videos.

Everything is synthesized with the standard library and ffmpeg only:

* a low-level continuous 440 Hz bed so source vs. silence is measurable;
* a fixed-point pulse at every whole second (1 kHz, 50 ms, known frames);
* an optional 6-channel (5.1) variant where every channel carries its own
  distinct sine frequency, to prove down-mix channel compatibility;
* lossless PCM-in-MOV so decoded frames line up sample-for-sample.
"""

from __future__ import annotations

import math
import shutil
import subprocess
import wave
from array import array
from pathlib import Path

SAMPLE_RATE = 48000
PULSE_FREQ = 1000.0
PULSE_GAIN_DB = -12.0
BED_FREQ = 440.0
BED_GAIN_DB = -30.0
CUE_FREQ = 2000.0  # distinct from the source's own 1 kHz pulses

# One unique sine per 5.1 channel (FL, FR, FC, LFE, BL, BR).
SURROUND_FREQS = (220.0, 277.0, 330.0, 392.0, 440.0, 494.0)


def _db(value_db: float) -> float:
    return 10.0 ** (value_db / 20.0)


def synth_pcm(
    duration_s: float,
    channels: int = 2,
    pulse_period_s: float = 1.0,
    pulse_duration_s: float = 0.05,
) -> array:
    """Interleaved float32 PCM with per-second fixed-point pulses."""
    total_frames = int(round(duration_s * SAMPLE_RATE))
    pulse_len = int(round(pulse_duration_s * SAMPLE_RATE))
    period_frames = int(round(pulse_period_s * SAMPLE_RATE))
    pulse_frames = set(range(0, total_frames, period_frames))
    bed = _db(BED_GAIN_DB)
    pulse_amp = _db(PULSE_GAIN_DB)
    out = array("f", [0.0]) * (total_frames * channels)
    two_pi = 2.0 * math.pi
    for frame in range(total_frames):
        angle = two_pi * BED_FREQ * frame / SAMPLE_RATE
        base_value = bed * math.sin(angle)
        if frame in pulse_frames:
            env = min(1.0, (total_frames - frame) / pulse_len)
            pulse_value = pulse_amp * env * math.sin(
                two_pi * PULSE_FREQ * frame / SAMPLE_RATE
            )
        else:
            pulse_value = 0.0
        base = frame * channels
        if channels == 6:
            for ch, freq in enumerate(SURROUND_FREQS):
                ch_angle = two_pi * freq * frame / SAMPLE_RATE
                out[base + ch] = bed * math.sin(ch_angle) + (
                    pulse_value if ch != 3 else pulse_value * 0.5
                )
        else:
            for ch in range(channels):
                out[base + ch] = base_value + pulse_value
    return out


def write_wav(path: Path, samples: array, channels: int, sample_rate: int) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    scale = 2**15
    ints = array("h", (max(-scale, min(scale - 1, int(round(x * scale)))) for x in samples))
    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(channels)
        wav.setsampwidth(2)
        wav.setframerate(sample_rate)
        wav.writeframes(ints.tobytes())
    return path


def mux_mov(path: Path, samples: array, channels: int, sample_rate: int) -> Path:
    """Wrap raw float32 PCM in a tiny H.264+PCM MOV via ffmpeg."""
    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg required")
    path.parent.mkdir(parents=True, exist_ok=True)
    duration = len(samples) / channels / sample_rate
    cmd = [
        "ffmpeg",
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "f32le",
        "-ar",
        str(sample_rate),
        "-ac",
        str(channels),
        "-i",
        "pipe:0",
        "-f",
        "lavfi",
        "-i",
        f"color=c=black:s=64x48:r=24:d={duration}",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "pcm_s16le",
        "-shortest",
        str(path),
    ]
    result = subprocess.run(cmd, input=samples.tobytes(), capture_output=True)
    if result.returncode != 0:
        raise RuntimeError(
            f"ffmpeg mux failed: {result.stderr.decode('utf-8', 'replace').strip()}"
        )
    return path


def make_stereo_media(root: Path, duration_s: float = 6.0) -> tuple[Path, Path]:
    samples = synth_pcm(duration_s, channels=2)
    wav = write_wav(root / "src" / "lesson.wav", samples, 2, SAMPLE_RATE)
    mov = mux_mov(root / "src" / "lesson.mov", samples, 2, SAMPLE_RATE)
    return wav, mov


def make_surround_media(root: Path, duration_s: float = 4.0) -> Path:
    samples = synth_pcm(duration_s, channels=6)
    return mux_mov(root / "src" / "lesson-51.mov", samples, 6, SAMPLE_RATE)
