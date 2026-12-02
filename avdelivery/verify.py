"""Read-back verification of a rendered deliverable.

The checks are deliberately independent of the render path: they re-probe the
output with ffprobe and confirm that the track order, language tags, titles,
default/optional flags and durations match the operator's manifest choices.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from fractions import Fraction
from typing import Any

from .errors import VerificationError
from .languages import normalize_language
from .manifest import Manifest
from .media import Tools, probe_media

# Lossy codecs carry encoder priming/padding; allow a couple of frames.
DURATION_TOLERANCE_SECONDS = Fraction(1, 20)   # 50 ms
START_TOLERANCE_SECONDS = Fraction(1, 20)


@dataclass
class Check:
    name: str
    ok: bool
    detail: str

    def as_dict(self) -> dict[str, Any]:
        return {"check": self.name, "ok": self.ok, "detail": self.detail}


@dataclass
class VerificationReport:
    path: str
    checks: list[Check] = field(default_factory=list)
    observed: dict[str, Any] = field(default_factory=dict)

    @property
    def ok(self) -> bool:
        return all(check.ok for check in self.checks)

    def failures(self) -> list[Check]:
        return [check for check in self.checks if not check.ok]

    def as_dict(self) -> dict[str, Any]:
        return {
            "path": self.path,
            "ok": self.ok,
            "checks": [check.as_dict() for check in self.checks],
            "observed": self.observed,
        }


def _format_fraction(value: Fraction) -> str:
    return f"{float(value):.6f}"


def verify_output(manifest: Manifest, tools: Tools, path: str) -> VerificationReport:
    """Compare a rendered file against the manifest's track selections."""
    media = probe_media(tools, path)
    report = VerificationReport(path=path)
    video_streams = media.video
    audio_streams = media.audio

    report.checks.append(Check(
        "video_stream_count", len(video_streams) == 1,
        f"expected 1 video stream, found {len(video_streams)}",
    ))
    expected_audio = len(manifest.tracks)
    report.checks.append(Check(
        "audio_stream_count", len(audio_streams) == expected_audio,
        f"expected {expected_audio} audio streams, found {len(audio_streams)}",
    ))

    observed_tracks: list[dict[str, Any]] = []
    default_indices: list[int] = []
    for position, track in enumerate(manifest.tracks):
        if position >= len(audio_streams):
            report.checks.append(Check(
                f"track_{position}_present", False,
                f"{track.tag} track missing (only {len(audio_streams)} audio streams)",
            ))
            continue
        stream = audio_streams[position]
        observed_language = normalize_language(stream.language_tag)
        observed_tag = (observed_language.tag_t.lower()
                        if observed_language else None)
        title = stream.title
        observed_tracks.append({
            "position": position,
            "stream_index": stream.index,
            "expected_language": track.tag,
            "observed_language": stream.language_tag,
            "normalised_language": observed_tag,
            "expected_title": track.title,
            "observed_title": title,
            "expected_default": track.is_default,
            "observed_default": stream.is_default,
            "sample_rate": stream.sample_rate,
            "channels": stream.channels,
            "start_seconds": str(stream.start_seconds),
            "duration_seconds": (str(stream.duration_seconds)
                                 if stream.duration_seconds is not None else None),
        })
        if stream.is_default:
            default_indices.append(position)

        report.checks.append(Check(
            f"track_{position}_language",
            observed_tag == track.tag,
            f"{track.tag}: observed {stream.language_tag!r}",
        ))
        report.checks.append(Check(
            f"track_{position}_title",
            (title or "") == track.title,
            f"{track.tag}: expected title {track.title!r}, "
            f"observed {title!r}",
        ))
        report.checks.append(Check(
            f"track_{position}_default_flag",
            stream.is_default == track.is_default,
            f"{track.tag}: expected default={track.is_default}, "
            f"observed default={stream.is_default}",
        ))
        if stream.sample_rate is not None:
            report.checks.append(Check(
                f"track_{position}_sample_rate",
                stream.sample_rate == manifest.audio.sample_rate,
                f"{track.tag}: expected {manifest.audio.sample_rate}, "
                f"observed {stream.sample_rate}",
            ))
        if stream.channels is not None:
            report.checks.append(Check(
                f"track_{position}_channels",
                stream.channels == manifest.audio.channels,
                f"{track.tag}: expected {manifest.audio.channels}, "
                f"observed {stream.channels}",
            ))

    expected_default = next(
        (index for index, track in enumerate(manifest.tracks)
         if track.is_default), None
    )
    report.checks.append(Check(
        "single_default_track",
        len(default_indices) == 1,
        f"expected exactly one default audio track, found {len(default_indices)} "
        f"at positions {default_indices}",
    ))
    report.checks.append(Check(
        "default_track_matches_choice",
        default_indices == ([expected_default] if expected_default is not None else []),
        f"expected default at position {expected_default}, "
        f"observed {default_indices}",
    ))

    if video_streams:
        video = video_streams[0]
        if video.duration_seconds is not None:
            for position, stream in enumerate(audio_streams[:expected_audio]):
                if stream.duration_seconds is None:
                    continue
                difference = abs(stream.duration_seconds - video.duration_seconds)
                report.checks.append(Check(
                    f"track_{position}_duration_matches_video",
                    difference <= DURATION_TOLERANCE_SECONDS,
                    f"audio {_format_fraction(stream.duration_seconds)}s vs "
                    f"video {_format_fraction(video.duration_seconds)}s "
                    f"(tolerance {float(DURATION_TOLERANCE_SECONDS):.3f}s)",
                ))
        for position, stream in enumerate(audio_streams[:expected_audio]):
            difference = abs(stream.start_seconds - video.start_seconds)
            report.checks.append(Check(
                f"track_{position}_start_aligned",
                difference <= START_TOLERANCE_SECONDS,
                f"audio start {_format_fraction(stream.start_seconds)}s vs "
                f"video start {_format_fraction(video.start_seconds)}s "
                f"(tolerance {float(START_TOLERANCE_SECONDS):.3f}s)",
            ))

    report.observed = {
        "format_start": str(media.format_start_seconds),
        "format_duration": (str(media.format_duration_seconds)
                            if media.format_duration_seconds is not None else None),
        "video_streams": [
            {"index": s.index, "start": str(s.start_seconds),
             "duration": str(s.duration_seconds) if s.duration_seconds else None}
            for s in video_streams
        ],
        "audio_tracks": observed_tracks,
    }
    return report


def require_ok(report: VerificationReport) -> VerificationReport:
    if not report.ok:
        details = "; ".join(
            f"{check.name}: {check.detail}" for check in report.failures()
        )
        raise VerificationError(
            f"deliverable verification failed: {details}",
            details=report.as_dict(),
        )
    return report
