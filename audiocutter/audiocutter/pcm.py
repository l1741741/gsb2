"""ffmpeg/ffprobe wrapper and sample-accurate PCM/WAV I/O.

Source media is decoded once into a raw little-endian float32 PCM cache
resampled to the configured sample rate and channel layout. All cutting,
padding and cue mixing afterwards is pure integer-frame arithmetic, so
output positions match the decoded source frame-for-frame.

The module intentionally uses only the Python standard library (``array``
holds PCM, ``struct``/``wave`` do integer packing) so the tool runs on a
stock interpreter with ffmpeg installed and nothing pip-installed.
"""

from __future__ import annotations

import hashlib
import json
import math
import shutil
import struct
import subprocess
import sys
import wave
from array import array
from dataclasses import dataclass
from pathlib import Path

_LITTLE = sys.byteorder == "little"
_PACK_CHUNK = 16384
# Bump when decode/down-mix semantics change so stale caches are rebuilt.
_CACHE_VERSION = "v2"


class FFmpegError(RuntimeError):
    pass


def _require(binary: str) -> str:
    path = shutil.which(binary)
    if not path:
        raise FFmpegError(f"required binary not found on PATH: {binary}")
    return path


@dataclass
class StreamInfo:
    sample_rate: int
    channels: int
    channel_layout: str
    duration_s: float


def probe(source: Path) -> StreamInfo:
    ffprobe = _require("ffprobe")
    cmd = [
        ffprobe,
        "-v",
        "error",
        "-select_streams",
        "a:0",
        "-show_entries",
        "stream=sample_rate,channels,channel_layout:format=duration",
        "-of",
        "json",
        str(source),
    ]
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        raise FFmpegError(f"ffprobe failed for {source}: {result.stderr.strip()}")
    data = json.loads(result.stdout)
    stream = (data.get("streams") or [None])[0]
    if stream is None:
        raise FFmpegError(f"no audio stream found in {source}")
    duration = float((data.get("format") or {}).get("duration") or 0.0)
    return StreamInfo(
        sample_rate=int(stream["sample_rate"]),
        channels=int(stream["channels"]),
        channel_layout=stream.get("channel_layout", "unknown"),
        duration_s=duration,
    )


def _pan_filter(target_channels: int) -> str:
    """Explicit down/up-mix rules for layouts that actually change width."""
    if target_channels == 1:
        return "pan=mono|c0=0.5*c0+0.5*c1"
    if target_channels == 2:
        # ITU-R BS.775 style 5.1 -> stereo. Unlike a pure cinema down-mix the
        # LFE (c3) is folded into both channels at half gain so reference-only
        # low-frequency content stays audible to the dubbing engineer.
        return (
            "pan=stereo|"
            "c0=0.3254*c2+0.4445*c0+0.2544*c1+0.2544*c4-0.2301*c5+0.5*c3|"
            "c1=0.3254*c2+0.2544*c0+0.4445*c1+0.2544*c4+0.2301*c5+0.5*c3"
        )
    rules = "|".join(f"c{i}=c{min(i, 0)}" for i in range(target_channels))
    return f"pan=custom:{rules}"


def _audio_filters(source_channels: int, sample_rate: int, target_channels: int) -> list[str]:
    filters = [f"aresample={sample_rate}"]
    if target_channels != source_channels:
        filters.append(_pan_filter(target_channels))
    return filters


def _cache_key(source: Path, sample_rate: int, channels: int) -> str:
    stat = source.stat()
    digest = hashlib.sha1()
    digest.update(str(source.resolve()).encode("utf-8"))
    digest.update(str(stat.st_size).encode())
    digest.update(str(int(stat.st_mtime)).encode())
    digest.update(f"{_CACHE_VERSION}:{sample_rate}:{channels}".encode())
    return digest.hexdigest()[:16]


def _f32_array() -> array:
    return array("f")


def _to_le_bytes(arr: array) -> bytes:
    if _LITTLE:
        return arr.tobytes()
    clone = array(arr.typecode, arr)
    clone.byteswap()
    return clone.tobytes()


def _f32_from_le(raw: bytes) -> array:
    arr = array("f")
    arr.frombytes(raw)
    if not _LITTLE:
        arr.byteswap()
    return arr


class PCMBuffer:
    """Interleaved little-endian float32 PCM with frame-level access."""

    def __init__(self, samples: array, channels: int, sample_rate: int):
        if len(samples) % channels != 0:
            raise ValueError("sample count is not a multiple of channel count")
        self.samples = samples
        self.channels = channels
        self.sample_rate = sample_rate

    @property
    def frame_count(self) -> int:
        return len(self.samples) // self.channels

    def slice_frames(self, start: int, end: int) -> array:
        return self.samples[start * self.channels : end * self.channels]

    def empty_like(self, frames: int) -> array:
        return array("f", [0.0]) * (frames * self.channels)


def decode_source(
    source: Path,
    cache_dir: Path,
    sample_rate: int,
    channels: int,
) -> PCMBuffer:
    """Decode ``source`` into cached float32 PCM (rebuilt only on change)."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    key = _cache_key(source, sample_rate, channels)
    pcm_path = cache_dir / f"src-{key}.f32le"
    meta_path = cache_dir / f"src-{key}.json"

    if pcm_path.exists() and meta_path.exists():
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        raw = _f32_from_le(pcm_path.read_bytes())
        return PCMBuffer(raw, meta["channels"], meta["sample_rate"])

    ffmpeg = _require("ffmpeg")
    info = probe(source)
    filters = _audio_filters(info.channels, sample_rate, channels)
    cmd = [
        ffmpeg,
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(source),
        "-vn",
        "-af",
        ",".join(filters),
        "-f",
        "f32le",
        "-acodec",
        "pcm_f32le",
        "pipe:1",
    ]
    result = subprocess.run(cmd, capture_output=True)
    if result.returncode != 0:
        raise FFmpegError(
            f"ffmpeg decode failed for {source}: "
            f"{result.stderr.decode('utf-8', 'replace').strip()}"
        )
    raw = _f32_from_le(result.stdout)
    if len(raw) == 0:
        raise FFmpegError(f"decoded audio is empty: {source}")
    if len(raw) % channels != 0:
        raise FFmpegError("decoded sample count is not aligned to channel count")
    pcm_path.write_bytes(_to_le_bytes(raw))
    meta_path.write_text(
        json.dumps(
            {
                "source": str(source),
                "sample_rate": sample_rate,
                "channels": channels,
                "frames": len(raw) // channels,
            }
        ),
        encoding="utf-8",
    )
    return PCMBuffer(raw, channels, sample_rate)


def make_tone(
    sample_rate: int,
    frame_offset: int,
    duration_frames: int,
    frequency_hz: float,
    gain_db: float,
    target_channels: int,
    channel_selection: str = "all",
) -> array:
    """Synthesize a sine cue (with short fade) as interleaved float32.

    ``frame_offset`` keeps sine phase continuous relative to frame 0 of the
    output track; only samples inside [0, duration_frames) are nonzero.
    """
    amplitude = 10.0 ** (gain_db / 20.0)
    if channel_selection == "all":
        active = list(range(target_channels))
    else:
        active = sorted({int(x) for x in channel_selection.split(",") if x.strip()})
        bad = [c for c in active if c < 0 or c >= target_channels]
        if bad:
            raise ValueError(
                f"cue channel index out of range for {target_channels}ch: {bad}"
            )

    total = duration_frames * target_channels
    out = array("f", [0.0]) * total
    if duration_frames <= 0:
        return out
    fade = min(64, max(1, duration_frames // 8))
    two_pi_f = 2.0 * math.pi * frequency_hz / sample_rate
    for frame in range(duration_frames):
        if frame < fade:
            env = frame / fade
        elif frame >= duration_frames - fade:
            env = (duration_frames - frame) / fade
        else:
            env = 1.0
        value = amplitude * env * math.sin(two_pi_f * (frame_offset + frame))
        base = frame * target_channels
        for ch in active:
            out[base + ch] = value
    return out


def _clamp_bounds(bit_depth: int) -> tuple[int, int]:
    if bit_depth == 16:
        return -(2**15), 2**15 - 1
    if bit_depth == 24:
        return -(2**23), 2**23 - 1
    raise ValueError(f"unsupported bit depth: {bit_depth}")


def _quantize_scale(bit_depth: int) -> float:
    return float(2 ** (bit_depth - 1))


def mix_and_write_wav(
    path: Path,
    base_samples: array,
    cue_tones: list[tuple[int, array]],
    sample_rate: int,
    channels: int,
    bit_depth: int,
) -> None:
    """Mix generated cue tones onto base PCM and write an integer WAV.

    Each layer is quantized to the WAV's integer scale first and summed in
    64-bit accumulators, then clamped — deterministic and bit-reproducible
    regardless of host float behavior.
    """
    if len(base_samples) % channels:
        raise ValueError("base sample count not aligned to channel count")
    scale = _quantize_scale(bit_depth)
    lo, hi = _clamp_bounds(bit_depth)

    accum = array("q")
    # Chunked float -> integer quantization.
    for start in range(0, len(base_samples), _PACK_CHUNK):
        chunk = base_samples[start : start + _PACK_CHUNK]
        accum.extend(int(round(x * scale)) for x in chunk)

    for offset, tone in cue_tones:
        end = offset + len(tone)
        if offset < 0 or end > len(accum):
            raise ValueError(
                f"cue tone out of track bounds: offset={offset} end={end} "
                f"samples={len(accum)}"
            )
        for i, value in enumerate(tone):
            accum[offset + i] += int(round(value * scale))

    # Clamp, then narrow to the target width (array('h') rejects overflow).
    path.parent.mkdir(parents=True, exist_ok=True)
    if bit_depth == 16:
        narrowed = array("h", (lo if v < lo else hi if v > hi else v for v in accum))
        sampwidth = 2
        payload = narrowed.tobytes() if _LITTLE else _byteswap(narrowed).tobytes()
    else:
        narrowed = array("i", (lo if v < lo else hi if v > hi else v for v in accum))
        sampwidth = 3
        raw4 = narrowed.tobytes() if _LITTLE else _byteswap(narrowed).tobytes()
        packed = bytearray()
        for i in range(0, len(raw4), 4):
            packed.extend(raw4[i : i + 3])
        payload = bytes(packed)

    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(channels)
        wav.setsampwidth(sampwidth)
        wav.setframerate(sample_rate)
        wav.writeframes(payload)


def _byteswap(arr: array) -> array:
    clone = array(arr.typecode, arr)
    clone.byteswap()
    return clone


def read_wav(path: Path) -> tuple[array, int, int, int]:
    """Read a WAV into interleaved float32 plus format metadata."""
    with wave.open(str(path), "rb") as wav:
        channels = wav.getnchannels()
        sampwidth = wav.getsampwidth()
        sample_rate = wav.getframerate()
        frames = wav.getnframes()
        raw = wav.readframes(frames)
    if sampwidth == 2:
        ints = array("h")
        ints.frombytes(raw)
        if not _LITTLE:
            ints.byteswap()
        floats = array("f", (x / 2**15 for x in ints))
    elif sampwidth == 3:
        padded = bytearray()
        for i in range(0, len(raw), 3):
            triplet = raw[i : i + 3]
            padded.extend(triplet)
            # Sign-extend the 24-bit little-endian sample into 32 bits.
            padded.append(0xFF if triplet[2] & 0x80 else 0x00)
        ints = array("i")
        ints.frombytes(bytes(padded))
        if not _LITTLE:
            ints.byteswap()
        floats = array("f", (x / 2**23 for x in ints))
    else:
        raise ValueError(f"unsupported WAV sample width: {sampwidth}")
    return floats, sample_rate, channels, frames


def rms_db(samples: array) -> float:
    if len(samples) == 0:
        return -math.inf
    total = 0.0
    for value in samples:
        total += value * value
    rms = math.sqrt(total / len(samples))
    if rms <= 0:
        return -math.inf
    return 20.0 * math.log10(rms)


def tone_energy_ratio(
    samples: array, channels: int, frequency_hz: float, sample_rate: int
) -> float:
    """Correlation-based fraction of energy at ``frequency_hz``.

    For each channel the signal is projected onto the sine and cosine of the
    target frequency; the result is the mean of
    ``(projection magnitude)^2 / (total energy * frames)``. A pure sine at the
    target frequency returns ~1.0, unrelated content returns near 0. Unlike a
    single-DFT-bin test this stays stable for short analysis windows, which
    matters because cue tones are only tens of milliseconds long.
    """
    frames = len(samples) // channels
    if frames == 0:
        return 0.0
    two_pi_f_over_sr = 2.0 * math.pi * frequency_hz / sample_rate
    ratios = []
    for ch in range(channels):
        channel_samples = samples[ch :: channels]
        total = 0.0
        corr_sin = 0.0
        corr_cos = 0.0
        for n, value in enumerate(channel_samples):
            total += value * value
            phase = two_pi_f_over_sr * n
            corr_sin += value * math.sin(phase)
            corr_cos += value * math.cos(phase)
        if total <= 0:
            continue
        projection_energy = 2.0 * (corr_sin * corr_sin + corr_cos * corr_cos) / frames
        ratios.append(projection_energy / total)
    return sum(ratios) / len(ratios) if ratios else 0.0
