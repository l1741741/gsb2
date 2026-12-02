"""Manifest loading and schema validation.

The manifest is plain JSON (YAML is deliberately not supported so the tool
stays dependency-free).  Relative paths are resolved against the manifest's
own directory, which keeps a delivery folder self-contained.

Output tracks
-------------
An output track is identified by *language and purpose*.  Most deliveries have
one narration track per language, but the schema allows e.g. a ``zh-CN``
``narration`` and a ``zh-CN`` ``description`` track in the same file.  Each
track needs a unique ``id``; when an id is omitted it defaults to the language
tag, which is only allowed while that language appears once.
"""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass, field
from fractions import Fraction
from typing import Any

from .errors import ManifestError
from .languages import Language, normalize_language, output_tag
from .timecode import parse_rate, parse_seconds

SUPPORTED_VERSION = 1
SUPPORTED_CONTAINERS = {"mp4", "mkv"}
AUDIO_CODECS_BY_CONTAINER = {
    "mp4": {"aac", "alac", "flac"},
    "mkv": {"aac", "flac", "pcm_s16le", "libopus"},
}
MISSING_POLICIES = {"silence", "stop"}
_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


@dataclass
class VideoSettings:
    width: int
    height: int
    fps: Fraction
    codec: str = "h264"
    preset: str = "medium"
    crf: int = 20


@dataclass
class AudioSettings:
    codec: str
    sample_rate: int
    channels: int
    bitrate: str | None = None


@dataclass
class OutputTrack:
    key: str
    language: Language
    tag: str
    system_tag: str
    title: str
    purpose: str
    is_default: bool
    missing_policy: str


@dataclass
class ClipSelection:
    stream: int | None = None
    title_contains: str | None = None
    silence: bool = False
    allow_unlabelled: bool = False
    allow_mismatch: bool = False


@dataclass
class ClipSpec:
    clip_id: str
    path: str
    order: int
    frames: int | None = None
    duration: Fraction | None = None
    selections: dict[str, ClipSelection] = field(default_factory=dict)
    missing_overrides: dict[str, str] = field(default_factory=dict)


@dataclass
class Manifest:
    path: str
    base_dir: str
    output_container: str
    output_path: str | None
    output_title: str | None
    video: VideoSettings
    audio: AudioSettings
    tracks: list[OutputTrack]
    clips: list[ClipSpec]
    missing_policy: str

    def track_by_key(self, key: str) -> OutputTrack | None:
        for track in self.tracks:
            if track.key == key:
                return track
        return None

    @property
    def default_track(self) -> OutputTrack:
        return next(track for track in self.tracks if track.is_default)

    def keys_for_language(self, tag: str) -> list[str]:
        return [track.key for track in self.tracks if track.tag == tag]


def _require_mapping(value: Any, field_name: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ManifestError(f"{field_name} must be an object")
    return value


def _require_int(value: Any, field_name: str, *, minimum: int = 1) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ManifestError(f"{field_name} must be an integer")
    if value < minimum:
        raise ManifestError(f"{field_name} must be >= {minimum}, got {value}")
    return value


def _optional_str(value: Any, field_name: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ManifestError(f"{field_name} must be a string")
    return value


def _parse_tracks(raw: Any, default_policy: str) -> list[OutputTrack]:
    if not isinstance(raw, list) or not raw:
        raise ManifestError("tracks (or languages) must be a non-empty list")

    @dataclass
    class _Pending:
        entry: dict[str, Any]
        index: int
        language: Language
        tag: str
        explicit_id: str | None
        purpose: str
        is_default: bool
        policy: str
        title: str

    pending: list[_Pending] = []
    for index, entry in enumerate(raw):
        entry = _require_mapping(entry, f"tracks[{index}]")
        raw_tag = entry.get("tag")
        if not isinstance(raw_tag, str) or not raw_tag.strip():
            raise ManifestError(f"tracks[{index}].tag is required")
        language = normalize_language(raw_tag)
        if language is None:
            raise ManifestError(
                f"tracks[{index}].tag {raw_tag!r} is not a recognisable language"
            )
        tag = output_tag(language)
        is_default = entry.get("default", False)
        if not isinstance(is_default, bool):
            raise ManifestError(f"tracks[{index}].default must be a boolean")
        policy = entry.get("missing", default_policy)
        if policy not in MISSING_POLICIES:
            raise ManifestError(
                f"tracks[{index}].missing must be one of {sorted(MISSING_POLICIES)}, "
                f"got {policy!r}"
            )
        title = _optional_str(entry.get("title"), f"tracks[{index}].title") or raw_tag
        purpose = _optional_str(entry.get("purpose"), f"tracks[{index}].purpose") \
            or "narration"
        explicit_id = _optional_str(entry.get("id"), f"tracks[{index}].id")
        if explicit_id is not None and not _ID_RE.match(explicit_id):
            raise ManifestError(
                f"tracks[{index}].id {explicit_id!r} must contain only letters, "
                "digits, '.', '_' or '-'"
            )
        pending.append(_Pending(entry, index, language, tag, explicit_id, purpose,
                                is_default, policy, title))

    language_counts: dict[str, int] = {}
    for item in pending:
        language_counts[item.tag] = language_counts.get(item.tag, 0) + 1

    result: list[OutputTrack] = []
    seen: set[str] = set()
    for item in pending:
        key = item.explicit_id
        if key is None:
            if language_counts[item.tag] > 1:
                raise ManifestError(
                    f"tracks[{item.index}]: language {item.tag!r} appears "
                    f"{language_counts[item.tag]} times; give each track a "
                    "unique \"id\""
                )
            key = item.tag
        if key in seen:
            raise ManifestError(f"duplicate track id {key!r}")
        seen.add(key)
        result.append(OutputTrack(
            key=key,
            language=item.language,
            tag=item.tag,
            system_tag=item.language.tag_t,
            title=item.title,
            purpose=item.purpose,
            is_default=item.is_default,
            missing_policy=item.policy,
        ))

    defaults = [track for track in result if track.is_default]
    if len(defaults) != 1:
        raise ManifestError(
            "exactly one output track must be marked \"default\": true; "
            f"found {len(defaults)}"
        )
    return result


def _resolve_track_key(key: object, manifest_tracks: list[OutputTrack],
                       where: str) -> str:
    """Map a manifest key (id, or language tag when unambiguous) to a track key."""
    if not isinstance(key, str):
        raise ManifestError(f"{where}: track key must be a string")
    for track in manifest_tracks:
        if track.key == key:
            return track.key
    language = normalize_language(key)
    if language is not None:
        tag = output_tag(language)
        candidates = [track.key for track in manifest_tracks if track.tag == tag]
        if len(candidates) == 1:
            return candidates[0]
        if len(candidates) > 1:
            raise ManifestError(
                f"{where}: {key!r} matches {len(candidates)} tracks "
                f"{candidates}; use a track id"
            )
    raise ManifestError(
        f"{where}: {key!r} does not match any output track "
        f"{[track.key for track in manifest_tracks]}"
    )


def _parse_selection(raw: Any, where: str) -> ClipSelection:
    if isinstance(raw, int) and not isinstance(raw, bool):
        if raw < 0:
            raise ManifestError(f"{where}: stream index must be non-negative")
        return ClipSelection(stream=raw)
    if isinstance(raw, str):
        text = raw.strip()
        if text.startswith("a:"):
            text = text[2:]
        if text.isdigit():
            return ClipSelection(stream=int(text))
        raise ManifestError(f"{where}: unsupported selection {raw!r}")
    mapping = _require_mapping(raw, where)
    known = {"stream", "title_contains", "silence", "allow_unlabelled",
             "allow_mismatch"}
    unknown = set(mapping) - known
    if unknown:
        raise ManifestError(f"{where}: unknown keys {sorted(unknown)}")
    stream = mapping.get("stream")
    if isinstance(stream, str):
        text = stream[2:] if stream.startswith("a:") else stream
        if text.isdigit():
            stream = int(text)
    if stream is not None:
        if isinstance(stream, bool) or not isinstance(stream, int):
            raise ManifestError(f"{where}.stream must be an integer stream index")
        if stream < 0:
            raise ManifestError(f"{where}.stream must be non-negative")
    title_contains = _optional_str(mapping.get("title_contains"),
                                    f"{where}.title_contains")
    silence = mapping.get("silence", False)
    allow_unlabelled = mapping.get("allow_unlabelled", False)
    allow_mismatch = mapping.get("allow_mismatch", False)
    for name, value in (("silence", silence),
                        ("allow_unlabelled", allow_unlabelled),
                        ("allow_mismatch", allow_mismatch)):
        if not isinstance(value, bool):
            raise ManifestError(f"{where}.{name} must be a boolean")
    if silence and (stream is not None or title_contains is not None):
        raise ManifestError(
            f"{where}: silence cannot be combined with a stream selection"
        )
    if not silence and stream is None and title_contains is None:
        raise ManifestError(
            f"{where}: provide stream, title_contains, or silence: true"
        )
    return ClipSelection(stream=stream, title_contains=title_contains,
                         silence=silence, allow_unlabelled=allow_unlabelled,
                         allow_mismatch=allow_mismatch)


def _parse_clips(raw: Any, base_dir: str, tracks: list[OutputTrack]) -> list[ClipSpec]:
    if not isinstance(raw, list) or not raw:
        raise ManifestError("clips must be a non-empty list")
    ids: set[str] = set()
    result: list[ClipSpec] = []
    for index, entry in enumerate(raw):
        entry = _require_mapping(entry, f"clips[{index}]")
        clip_id = entry.get("id")
        if not isinstance(clip_id, str) or not clip_id.strip():
            raise ManifestError(f"clips[{index}].id is required")
        if clip_id in ids:
            raise ManifestError(f"duplicate clip id {clip_id!r}")
        ids.add(clip_id)
        raw_path = entry.get("path")
        if not isinstance(raw_path, str) or not raw_path.strip():
            raise ManifestError(f"clips[{index}].path is required")
        path = raw_path if os.path.isabs(raw_path) else os.path.join(base_dir, raw_path)
        path = os.path.normpath(path)
        if not os.path.isfile(path):
            raise ManifestError(
                f"clips[{index}] ({clip_id}): file not found: {path}",
                details={"clip": clip_id, "path": path},
            )
        frames = entry.get("frames")
        duration = entry.get("duration")
        if frames is not None:
            frames = _require_int(frames, f"clips[{index}].frames")
        if duration is not None:
            try:
                duration = parse_seconds(duration, field=f"clips[{index}].duration")
            except ValueError as exc:
                raise ManifestError(str(exc)) from exc
            if duration <= 0:
                raise ManifestError(f"clips[{index}].duration must be positive")
        if frames is not None and duration is not None:
            raise ManifestError(
                f"clips[{index}]: provide either frames or duration, not both"
            )

        selections: dict[str, ClipSelection] = {}
        tracks_map = _require_mapping(entry.get("tracks", {}) or {},
                                      f"clips[{index}].tracks")
        for key, value in tracks_map.items():
            track_key = _resolve_track_key(key, tracks, f"clips[{index}].tracks")
            if track_key in selections:
                raise ManifestError(
                    f"clips[{index}].tracks lists {track_key!r} more than once"
                )
            selections[track_key] = _parse_selection(
                value, f"clips[{index}].tracks[{key!r}]"
            )

        overrides: dict[str, str] = {}
        missing = _require_mapping(entry.get("missing", {}) or {},
                                   f"clips[{index}].missing")
        for key, value in missing.items():
            track_key = _resolve_track_key(key, tracks, f"clips[{index}].missing")
            if value not in MISSING_POLICIES:
                raise ManifestError(
                    f"clips[{index}].missing[{key!r}] must be one of "
                    f"{sorted(MISSING_POLICIES)}"
                )
            overrides[track_key] = value

        result.append(ClipSpec(clip_id=clip_id, path=path, order=index,
                               frames=frames, duration=duration,
                               selections=selections, missing_overrides=overrides))
    return result


def load_manifest(path: str) -> Manifest:
    """Read, validate and normalise a manifest file."""
    if not os.path.isfile(path):
        raise ManifestError(f"manifest not found: {path}", details={"path": path})
    try:
        with open(path, "r", encoding="utf-8") as handle:
            payload = json.load(handle)
    except json.JSONDecodeError as exc:
        raise ManifestError(
            f"manifest is not valid JSON: {exc}", details={"path": path}
        ) from exc
    except OSError as exc:
        raise ManifestError(f"could not read manifest: {exc}") from exc

    payload = _require_mapping(payload, "manifest")
    version = payload.get("version", SUPPORTED_VERSION)
    if version != SUPPORTED_VERSION:
        raise ManifestError(
            f"unsupported manifest version {version!r}; expected {SUPPORTED_VERSION}"
        )
    base_dir = os.path.dirname(os.path.abspath(path))
    missing_policy = payload.get("missing_policy", "silence")
    if missing_policy not in MISSING_POLICIES:
        raise ManifestError(
            f"missing_policy must be one of {sorted(MISSING_POLICIES)}, "
            f"got {missing_policy!r}"
        )
    raw_tracks = payload.get("tracks", payload.get("languages"))
    tracks = _parse_tracks(raw_tracks, missing_policy)

    output = _require_mapping(payload.get("output", {}) or {}, "output")
    container = output.get("container", "mp4")
    if container not in SUPPORTED_CONTAINERS:
        raise ManifestError(
            f"output.container must be one of {sorted(SUPPORTED_CONTAINERS)}, "
            f"got {container!r}"
        )
    output_path = _optional_str(output.get("path"), "output.path")
    output_title = _optional_str(output.get("title"), "output.title")

    video = _require_mapping(output.get("video", {}) or {}, "output.video")
    width = _require_int(video.get("width", 1280), "output.video.width", minimum=2)
    height = _require_int(video.get("height", 720), "output.video.height", minimum=2)
    if width % 2 or height % 2:
        raise ManifestError("output.video.width and height must be even for yuv420p")
    try:
        fps = parse_rate(video.get("fps", "25"), field="output.video.fps")
    except ValueError as exc:
        raise ManifestError(str(exc)) from exc
    vcodec = video.get("codec", "h264")
    if vcodec != "h264":
        raise ManifestError("output.video.codec currently supports only 'h264'")
    preset = video.get("preset", "medium")
    if not isinstance(preset, str):
        raise ManifestError("output.video.preset must be a string")
    crf = video.get("crf", 20)
    if isinstance(crf, bool) or not isinstance(crf, int) or not 0 <= crf <= 51:
        raise ManifestError("output.video.crf must be an integer between 0 and 51")

    audio = _require_mapping(payload.get("audio", {}) or {}, "audio")
    acodec = audio.get("codec", "aac")
    if acodec not in AUDIO_CODECS_BY_CONTAINER[container]:
        raise ManifestError(
            f"audio.codec {acodec!r} is not supported in {container}; choose "
            f"from {sorted(AUDIO_CODECS_BY_CONTAINER[container])}"
        )
    sample_rate = _require_int(audio.get("sample_rate", 48000), "audio.sample_rate")
    if not 8000 <= sample_rate <= 192000:
        raise ManifestError("audio.sample_rate must be between 8000 and 192000")
    channels = _require_int(audio.get("channels", 2), "audio.channels")
    if channels not in (1, 2):
        raise ManifestError("audio.channels must be 1 or 2")
    bitrate = audio.get("bitrate", "192k")
    if not isinstance(bitrate, str) or not bitrate:
        raise ManifestError("audio.bitrate must be a string such as '192k'")

    clips = _parse_clips(payload.get("clips"), base_dir, tracks)

    return Manifest(
        path=os.path.abspath(path),
        base_dir=base_dir,
        output_container=container,
        output_path=output_path,
        output_title=output_title,
        video=VideoSettings(width=width, height=height, fps=fps, codec=vcodec,
                            preset=preset, crf=crf),
        audio=AudioSettings(codec=acodec, sample_rate=sample_rate,
                            channels=channels, bitrate=bitrate),
        tracks=tracks,
        clips=clips,
        missing_policy=missing_policy,
    )
