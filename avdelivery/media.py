"""Subprocess-only wrappers around ``ffprobe`` and ``ffmpeg``.

Only the standard library is used; no ffmpeg Python bindings are required.
Every command is run with an argument list (never a shell string) so file
names containing spaces or quotes are safe.
"""

from __future__ import annotations

import array
import json
import math
import os
import re
import shutil
import subprocess
import sys
from decimal import Decimal
from dataclasses import dataclass, field
from fractions import Fraction
from typing import Any, Iterable, Sequence

from .errors import ProbeError, RenderError

SILENCE_THRESHOLD = 1e-4
LOUD_THRESHOLD = 0.02


def _resolve_binary(name: str, override: str | None) -> str:
    if override:
        if os.path.sep not in override:
            found = shutil.which(override)
            if found:
                return found
        if os.path.isfile(override) and os.access(override, os.X_OK):
            return override
        raise ProbeError(
            f"cannot find {name} at {override!r}",
            details={"binary": name, "requested": override},
        )
    path = shutil.which(name)
    if not path:
        raise ProbeError(
            f"{name} was not found on PATH; install ffmpeg or pass "
            f"--{'ffmpeg' if name == 'ffmpeg' else 'ffprobe'}-bin",
            details={"binary": name},
        )
    return path


@dataclass(frozen=True)
class Tools:
    ffmpeg: str
    ffprobe: str

    @classmethod
    def discover(cls, ffmpeg_bin: str | None = None,
                 ffprobe_bin: str | None = None) -> "Tools":
        return cls(ffmpeg=_resolve_binary("ffmpeg", ffmpeg_bin),
                   ffprobe=_resolve_binary("ffprobe", ffprobe_bin))


@dataclass
class StreamInfo:
    index: int
    codec_type: str
    codec_name: str | None
    start_seconds: Fraction
    duration_seconds: Fraction | None
    language_tag: str | None
    title: str | None
    is_default: bool
    sample_rate: int | None = None
    channels: int | None = None
    channel_layout: str | None = None
    avg_frame_rate: Fraction | None = None
    initial_padding: int | None = None
    tags: dict[str, str] = field(default_factory=dict)

    @property
    def label(self) -> str:
        return f"{self.codec_type} stream {self.index}"


@dataclass
class MediaInfo:
    path: str
    streams: list[StreamInfo]
    format_start_seconds: Fraction
    format_duration_seconds: Fraction | None
    format_tags: dict[str, str] = field(default_factory=dict)

    def of_type(self, codec_type: str) -> list[StreamInfo]:
        return [stream for stream in self.streams
                if stream.codec_type == codec_type]

    @property
    def video(self) -> list[StreamInfo]:
        return self.of_type("video")

    @property
    def audio(self) -> list[StreamInfo]:
        return self.of_type("audio")


def _fraction_or_none(value: object) -> Fraction | None:
    if value in (None, "", "N/A"):
        return None
    try:
        return Fraction(str(value))
    except (ValueError, ZeroDivisionError):
        return None


def _int_or_none(value: object) -> int | None:
    if value in (None, "", "N/A"):
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _parse_tag(tags: dict[str, Any], *names: str) -> str | None:
    lowered = {str(key).lower(): value for key, value in tags.items()}
    for name in names:
        value = lowered.get(name.lower())
        if value not in (None, ""):
            return str(value)
    return None


def _parse_duration_tag(value: str | None) -> Fraction | None:
    """Parse an MKV ``DURATION`` tag (``HH:MM:SS.nnnnnnnnn``) into seconds.

    ``Fraction(str)`` cannot read the colon-separated form, so MKV stream
    durations must be parsed explicitly or the read-back duration check would
    be skipped.
    """
    if not value:
        return None
    match = re.match(
        r"^\s*(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)\s*$", value
    )
    if not match:
        return None
    hours, minutes, seconds = match.groups()
    return (Fraction(int(hours) * 3600 + int(minutes) * 60)
            + Fraction(Decimal(seconds)))


def run_capture(args: Sequence[str], *, description: str) -> str:
    """Run a command and return decoded stdout, or raise :class:`ProbeError`."""
    try:
        completed = subprocess.run(
            list(args), stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False
        )
    except OSError as exc:
        raise ProbeError(
            f"could not start {description}: {exc.strerror or exc}",
            details={"command": list(args)},
        ) from exc
    if completed.returncode != 0:
        stderr = completed.stderr.decode("utf-8", "replace").strip()
        raise ProbeError(
            f"{description} failed (exit {completed.returncode}): {stderr[-1500:]}",
            details={"command": list(args), "exit_code": completed.returncode},
        )
    return completed.stdout.decode("utf-8", "replace")


def probe_media(tools: Tools, path: str) -> MediaInfo:
    """Probe one media file into a normalised :class:`MediaInfo`."""
    if not os.path.isfile(path):
        raise ProbeError(f"input file does not exist: {path}", details={"path": path})
    stdout = run_capture(
        [tools.ffprobe, "-v", "error", "-show_streams", "-show_format",
         "-of", "json", path],
        description=f"ffprobe {os.path.basename(path)}",
    )
    try:
        payload = json.loads(stdout)
    except json.JSONDecodeError as exc:
        raise ProbeError(
            f"ffprobe returned invalid JSON for {path}: {exc}", details={"path": path}
        ) from exc

    streams: list[StreamInfo] = []
    for raw in payload.get("streams", []):
        tags = raw.get("tags") or {}
        disposition = raw.get("disposition") or {}
        duration = _fraction_or_none(raw.get("duration"))
        if duration is None:
            duration = _parse_duration_tag(_parse_tag(tags, "DURATION"))
        avg = _fraction_or_none(raw.get("avg_frame_rate"))
        if avg is None or avg == 0:
            avg = _fraction_or_none(raw.get("r_frame_rate"))
        streams.append(
            StreamInfo(
                index=int(raw.get("index", -1)),
                codec_type=str(raw.get("codec_type", "")),
                codec_name=raw.get("codec_name"),
                start_seconds=_fraction_or_none(raw.get("start_time")) or Fraction(0),
                duration_seconds=duration,
                language_tag=_parse_tag(tags, "language"),
                title=_parse_tag(tags, "title", "name"),
                is_default=bool(disposition.get("default", 0)),
                sample_rate=_int_or_none(raw.get("sample_rate")),
                channels=_int_or_none(raw.get("channels")),
                channel_layout=raw.get("channel_layout"),
                avg_frame_rate=avg,
                initial_padding=_int_or_none(raw.get("initial_padding")),
                tags={str(key): str(value) for key, value in tags.items()},
            )
        )

    fmt = payload.get("format") or {}
    return MediaInfo(
        path=path,
        streams=streams,
        format_start_seconds=_fraction_or_none(fmt.get("start_time")) or Fraction(0),
        format_duration_seconds=_fraction_or_none(fmt.get("duration")),
        format_tags={str(k): str(v) for k, v in (fmt.get("tags") or {}).items()},
    )


def video_frame_count(tools: Tools, path: str, stream_index: int,
                      fps: Fraction) -> int:
    """Count decodable video frames after conforming to ``fps``."""
    rate_text = f"{fps.numerator}/{fps.denominator}"
    args = [
        tools.ffmpeg, "-nostdin", "-hide_banner", "-v", "error",
        "-i", path,
        "-map", f"0:{stream_index}",
        "-vf", f"setpts=PTS-STARTPTS,fps={rate_text}",
        "-f", "null", "-",
        "-progress", "pipe:1", "-nostats",
    ]
    try:
        completed = subprocess.run(args, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, check=False)
    except OSError as exc:
        raise ProbeError(f"could not run ffmpeg to count frames: {exc}") from exc
    if completed.returncode != 0:
        stderr = completed.stderr.decode("utf-8", "replace").strip()
        raise ProbeError(
            f"could not decode video stream {stream_index} of {path}: {stderr[-1000:]}",
            details={"path": path},
        )
    last: int | None = None
    for line in completed.stdout.decode("utf-8", "replace").splitlines():
        if line.startswith("frame="):
            try:
                last = int(line.split("=", 1)[1])
            except ValueError:
                continue
    if last is None:
        raise ProbeError(
            f"ffmpeg reported no frame count for {path} stream {stream_index}",
            details={"path": path},
        )
    return last


def _decode_float(tools: Tools, args: list[str], *, path: str, channels: int,
                  description: str) -> tuple[array.array, int]:
    try:
        completed = subprocess.run(args, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, check=False)
    except OSError as exc:
        raise ProbeError(f"could not run ffmpeg to decode audio: {exc}") from exc
    if completed.returncode != 0:
        stderr = completed.stderr.decode("utf-8", "replace").strip()
        raise ProbeError(
            f"{description} failed for {path}: {stderr[-1200:]}",
            details={"path": path},
        )
    data = array.array("f")
    data.frombytes(completed.stdout)
    if sys.byteorder == "big":
        data.byteswap()
    return data, len(data) // channels


def summarise_samples(data: array.array, frames: int, channels: int,
                      *, loud_threshold: float = LOUD_THRESHOLD) -> dict[str, Any]:
    """Peak/RMS/onset statistics for interleaved float samples."""
    peak = 0.0
    sum_squares = 0.0
    first_loud: int | None = None
    for frame in range(frames):
        value = data[frame * channels]
        magnitude = abs(value)
        if magnitude > peak:
            peak = magnitude
        sum_squares += value * value
        if first_loud is None and magnitude > loud_threshold:
            first_loud = frame
    rms = math.sqrt(sum_squares / frames) if frames else 0.0
    return {"sample_count": frames, "peak": peak, "rms": rms,
            "first_loud_sample": first_loud,
            "silent": peak < SILENCE_THRESHOLD}


def decode_audio_file(tools: Tools, path: str, *, stream_index: int = 0,
                      sample_rate: int, channels: int) -> dict[str, Any]:
    """Decode a whole audio stream to float and summarise it.

    ``asetpts=PTS-STARTPTS`` anchors the audio to its own first sample; any
    container-level start offset is the caller's concern.
    """
    layout = "mono" if channels == 1 else "stereo"
    args = [
        tools.ffmpeg, "-nostdin", "-hide_banner", "-v", "error",
        "-i", path,
        "-map", f"0:{stream_index}",
        "-af", (f"asetpts=PTS-STARTPTS,"
                f"aresample={sample_rate},"
                f"aformat=sample_fmts=fltp:channel_layouts={layout}"),
        "-f", "f32le", "-acodec", "pcm_f32le",
        "-ac", str(channels), "-ar", str(sample_rate), "-",
    ]
    data, frames = _decode_float(tools, args, path=path, channels=channels,
                                 description="audio decode")
    summary = summarise_samples(data, frames, channels)
    summary["duration_seconds"] = Fraction(frames, sample_rate)
    return summary


def decode_sample_slice(tools: Tools, path: str, *, stream_index: int = 0,
                        sample_rate: int, channels: int,
                        start_sample: int, end_sample: int,
                        container_start_anchored: bool = False) -> dict[str, Any]:
    """Decode ``[start_sample, end_sample)`` of a file's audio stream."""
    prefix = "" if container_start_anchored else "asetpts=PTS-STARTPTS,"
    args = [
        tools.ffmpeg, "-nostdin", "-hide_banner", "-v", "error",
        "-i", path,
        "-map", f"0:{stream_index}",
        "-af", (f"{prefix}"
                f"atrim=start_sample={start_sample}:end_sample={end_sample},"
                f"asetpts=PTS-STARTPTS"),
        "-f", "f32le", "-acodec", "pcm_f32le",
        "-ac", str(channels), "-ar", str(sample_rate), "-",
    ]
    data, frames = _decode_float(tools, args, path=path, channels=channels,
                                 description="audio slice decode")
    return summarise_samples(data, frames, channels)


def goertzel_peak(tools: Tools, path: str, *, stream_index: int = 0,
                  sample_rate: int, start_sample: int, window_samples: int,
                  candidates: Sequence[float]) -> tuple[float, float]:
    """Return ``(frequency, relative_power)`` for the strongest candidate tone.

    The candidate set is supplied by the marker generator, so no full FFT is
    needed.  The source may be a normalised WAV or any media file; the caller
    supplies sample indices relative to the decoded start.
    """
    args = [
        tools.ffmpeg, "-nostdin", "-hide_banner", "-v", "error",
        "-i", path,
        "-map", f"0:{stream_index}",
        "-af", (f"asetpts=PTS-STARTPTS,"
                f"atrim=start_sample={start_sample}:"
                f"end_sample={start_sample + window_samples},"
                f"asetpts=PTS-STARTPTS"),
        "-f", "f32le", "-acodec", "pcm_f32le",
        "-ac", "1", "-ar", str(sample_rate), "-",
    ]
    data, frames = _decode_float(tools, args, path=path, channels=1,
                                 description="tone analysis")
    if frames < window_samples // 2:
        return 0.0, 0.0
    samples = list(data)
    energy = sum(value * value for value in samples) or 1e-12

    def power(freq: float) -> float:
        omega = 2.0 * math.pi * freq / sample_rate
        coeff = 2.0 * math.cos(omega)
        s_prev = 0.0
        s_prev2 = 0.0
        for value in samples:
            current = value + coeff * s_prev - s_prev2
            s_prev2 = s_prev
            s_prev = current
        return s_prev2 * s_prev2 + s_prev * s_prev - coeff * s_prev * s_prev2

    best_freq = 0.0
    best_power = -1.0
    for freq in candidates:
        value = power(freq)
        if value > best_power:
            best_power, best_freq = value, float(freq)
    normalised = min(1.0, max(0.0, best_power / (energy * len(samples))))
    return best_freq, normalised


def run_ffmpeg(tools: Tools, args: Iterable[str], *, description: str,
               log_path: str | None = None) -> None:
    """Run ffmpeg; raise :class:`RenderError` with captured stderr on failure."""
    command = [tools.ffmpeg, "-nostdin", "-hide_banner", "-v", "error", *args]
    try:
        completed = subprocess.run(command, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, check=False)
    except OSError as exc:
        raise RenderError(f"could not start ffmpeg: {exc}") from exc
    stderr = completed.stderr.decode("utf-8", "replace")
    if log_path:
        with open(log_path, "a", encoding="utf-8") as handle:
            handle.write("$ " + " ".join(command) + "\n")
            if stderr.strip():
                handle.write(stderr.strip() + "\n")
            handle.write(f"[exit {completed.returncode}]\n")
    if completed.returncode != 0:
        raise RenderError(
            f"{description} failed (exit {completed.returncode}): {stderr[-3000:]}",
            details={"command": command, "exit_code": completed.returncode},
        )
