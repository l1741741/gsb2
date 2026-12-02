"""Layer 2: turn a validated manifest plus probed media into an exact plan.

Resolution rules
----------------
1. An explicit ``stream`` / ``title_contains`` / ``silence`` selection wins.
2. Otherwise, a track whose normalised language is an exact or compatible
   match is selected automatically — and only if exactly one such track
   exists.
3. Two or more same-language tracks, or only unlabelled / region-conflicting
   candidates, are ambiguous.  Planning stops and lists the candidates; the
   operator must select one explicitly (and acknowledge an unlabelled or
   region-mismatched choice).
4. A language that has no candidate at all follows the clip/language
   ``missing`` policy.  ``silence`` inserts digital silence for that segment;
   ``stop`` aborts the run.  Audio from another language is never substituted.

Timeline rule
-------------
Segment lengths are summed as exact rational seconds and converted to
*cumulative* frame boundaries once.  Sample boundaries are derived from those
frame boundaries, so segment k starts at
``round(frames_before_k * sample_rate / fps)`` rather than at the sum of
individually rounded segment lengths.  Cut points therefore cannot drift over
a long programme.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from fractions import Fraction
from typing import Any

from .errors import PlanError
from .languages import Language, match_scope, normalize_language
from .manifest import ClipSpec, Manifest, OutputTrack
from .media import MediaInfo, StreamInfo, Tools, probe_media, video_frame_count
from .timecode import rational_text, round_half_up, sample_boundaries


@dataclass
class ClipPlan:
    clip_id: str
    path: str
    order: int
    video_stream: StreamInfo
    video_start: Fraction
    declared: str
    timeline_frames: int
    start_frame: int
    end_frame: int
    start_sample: int
    end_sample: int
    length_seconds: Fraction
    note: str | None = None


@dataclass
class SegmentResolution:
    clip_id: str
    track_key: str
    language_tag: str
    language: Language
    source_path: str | None
    stream_index: int | None
    source_language: Language | None
    source_title: str | None
    origin: str                 # explicit | auto | silence
    missing: bool
    missing_policy: str | None
    offset_samples: int = 0     # signed: audio start - video start
    delay_samples: int = 0      # leading silence inserted
    trim_samples: int = 0       # leading audio samples discarded
    start_sample: int = 0
    end_sample: int = 0
    note: str | None = None

    @property
    def length_samples(self) -> int:
        return self.end_sample - self.start_sample


@dataclass
class Plan:
    manifest: Manifest
    clips: list[ClipPlan]
    resolutions: dict[str, list[SegmentResolution]]
    warnings: list[str] = field(default_factory=list)
    decisions: list[dict[str, Any]] = field(default_factory=list)
    total_frames: int = 0
    total_samples: int = 0

    @property
    def sample_rate(self) -> int:
        return self.manifest.audio.sample_rate

    @property
    def fps(self) -> Fraction:
        return self.manifest.video.fps

    def missing_segments(self) -> list[SegmentResolution]:
        return [item for items in self.resolutions.values()
                for item in items if item.missing]

    def resolution_for(self, track_key: str) -> list[SegmentResolution]:
        return self.resolutions[track_key]


class _ClipCache:
    def __init__(self, tools: Tools, fps: Fraction) -> None:
        self.tools = tools
        self.fps = fps
        self._probes: dict[str, MediaInfo] = {}
        self._counts: dict[tuple[str, int], int] = {}

    def probe(self, path: str) -> MediaInfo:
        if path not in self._probes:
            self._probes[path] = probe_media(self.tools, path)
        return self._probes[path]

    def frame_count(self, path: str, stream_index: int) -> int:
        key = (path, stream_index)
        if key not in self._counts:
            self._counts[key] = video_frame_count(
                self.tools, path, stream_index, self.fps
            )
        return self._counts[key]


def _describe(stream: StreamInfo) -> dict[str, Any]:
    return {
        "stream": stream.index,
        "language": stream.language_tag,
        "title": stream.title,
        "default": stream.is_default,
        "sample_rate": stream.sample_rate,
        "channels": stream.channels,
    }


def _choose_video(media: MediaInfo, clip: ClipSpec, warnings: list[str]) -> StreamInfo:
    if not media.video:
        raise PlanError(
            f"clip {clip.clip_id!r} has no video stream: {clip.path}",
            code="no_video",
            details={"clip": clip.clip_id, "path": clip.path},
        )
    if len(media.video) > 1:
        warnings.append(
            f"clip {clip.clip_id!r}: {len(media.video)} video streams found; "
            f"using the first (stream {media.video[0].index})"
        )
    return media.video[0]


def _matches(selection, stream: StreamInfo) -> bool:
    if selection.stream is not None and stream.index != selection.stream:
        return False
    if selection.title_contains is not None:
        if selection.title_contains.lower() not in (stream.title or "").lower():
            return False
    return True


def _explicit_stream(media: MediaInfo, clip: ClipSpec, selection,
                     track: OutputTrack) -> StreamInfo:
    matches = [stream for stream in media.audio if _matches(selection, stream)]
    if not matches:
        raise PlanError(
            f"clip {clip.clip_id!r}: the explicit selection for {track.key} "
            "matches no audio stream",
            code="selection_not_found",
            details={"clip": clip.clip_id, "language": track.key,
                     "requested": {"stream": selection.stream,
                                   "title_contains": selection.title_contains},
                     "available": [_describe(s) for s in media.audio]},
        )
    if len(matches) > 1:
        raise PlanError(
            f"clip {clip.clip_id!r}: the explicit selection for {track.key} "
            f"matches {len(matches)} audio streams; make it more specific",
            code="selection_ambiguous",
            details={"clip": clip.clip_id, "language": track.key,
                     "candidates": [_describe(s) for s in matches]},
        )
    stream = matches[0]
    source_language = normalize_language(stream.language_tag)
    if source_language is None:
        if not selection.allow_unlabelled:
            raise PlanError(
                f"clip {clip.clip_id!r}: stream {stream.index} chosen for "
                f"{track.key} has no language tag; add "
                "allow_unlabelled: true if that is intentional",
                code="explicit_unlabelled",
                details={"clip": clip.clip_id, "language": track.key,
                         "stream": _describe(stream)},
            )
    else:
        scope = match_scope(track.language, source_language)
        if scope in {"other", "region_conflict"} and not selection.allow_mismatch:
            problem = ("a different language" if scope == "other"
                       else "a different regional variant")
            raise PlanError(
                f"clip {clip.clip_id!r}: stream {stream.index} is tagged "
                f"{source_language.raw!r}, which is {problem} than "
                f"{track.key}; add allow_mismatch: true only if deliberate",
                code="language_mismatch",
                details={"clip": clip.clip_id, "language": track.key,
                         "stream": _describe(stream), "scope": scope},
            )
    return stream


def _resolve_segment(media: MediaInfo, clip: ClipSpec, track: OutputTrack,
                     policy: str, warnings: list[str],
                     decisions: list[dict[str, Any]]) -> SegmentResolution:
    target = track.language
    selection = clip.selections.get(track.key)
    identity = dict(clip_id=clip.clip_id, track_key=track.key,
                    language_tag=track.tag, language=target)

    if selection is not None and selection.silence:
        decisions.append({"clip": clip.clip_id, "language": track.key,
                          "action": "silence", "reason": "explicit silence"})
        return SegmentResolution(
            **identity, source_path=None, stream_index=None,
            source_language=None, source_title=None, origin="silence",
            missing=False, missing_policy=None,
            note="explicit silence selection",
        )

    explicit = selection is not None and (selection.stream is not None
                                          or selection.title_contains is not None)
    if explicit:
        stream = _explicit_stream(media, clip, selection, track)
        decisions.append({"clip": clip.clip_id, "language": track.key,
                          "action": "select", "stream": stream.index,
                          "reason": ("explicit stream" if selection.stream is not None
                                     else "explicit title match")})
        return SegmentResolution(
            **identity, source_path=clip.path, stream_index=stream.index,
            source_language=normalize_language(stream.language_tag),
            source_title=stream.title, origin="explicit", missing=False,
            missing_policy=None,
        )

    buckets: dict[str, list[StreamInfo]] = {}
    for stream in media.audio:
        source_language = normalize_language(stream.language_tag)
        if source_language is None:
            buckets.setdefault("unlabelled", []).append(stream)
            continue
        buckets.setdefault(match_scope(target, source_language), []).append(stream)

    matching = buckets.get("exact", []) + buckets.get("compatible", [])
    conflicts = buckets.get("region_conflict", [])
    unlabelled = buckets.get("unlabelled", [])

    if len(matching) > 1:
        raise PlanError(
            f"clip {clip.clip_id!r}: {track.key} has {len(matching)} matching "
            "audio tracks; an explicit choice is required",
            code="same_language_tie",
            details={"clip": clip.clip_id, "language": track.key,
                     "candidates": [_describe(s) for s in matching]},
        )
    if len(matching) == 1:
        stream = matching[0]
        if unlabelled:
            warnings.append(
                f"clip {clip.clip_id!r}: ignored {len(unlabelled)} unlabelled "
                f"audio stream(s) {[s.index for s in unlabelled]} while matching "
                f"{track.key}"
            )
        if buckets.get("compatible"):
            warnings.append(
                f"clip {clip.clip_id!r}: matched {track.key} to a track tagged "
                f"{stream.language_tag!r} with no region"
            )
        if conflicts:
            warnings.append(
                f"clip {clip.clip_id!r}: ignored same-base region variant(s) "
                f"{[s.index for s in conflicts]} for {track.key}"
            )
        return SegmentResolution(
            **identity, source_path=clip.path, stream_index=stream.index,
            source_language=normalize_language(stream.language_tag),
            source_title=stream.title, origin="auto", missing=False,
            missing_policy=None,
            note="compatible tag" if buckets.get("compatible") else None,
        )

    ambiguous = [{**_describe(s), "why": "different region variant"}
                 for s in conflicts]
    ambiguous += [{**_describe(s), "why": "unlabelled track"} for s in unlabelled]
    if ambiguous:
        raise PlanError(
            f"clip {clip.clip_id!r}: no unambiguous {track.key} track; "
            f"{len(ambiguous)} candidate(s) need an explicit choice",
            code="ambiguous_language",
            details={"clip": clip.clip_id, "language": track.key,
                     "candidates": ambiguous},
        )

    if policy == "stop":
        raise PlanError(
            f"clip {clip.clip_id!r} has no {track.key} track and the "
            "manifest says missing: stop",
            code="missing_track_stop",
            details={"clip": clip.clip_id, "language": track.key,
                     "policy": "stop",
                     "available": [_describe(s) for s in media.audio]},
        )
    return SegmentResolution(
        **identity, source_path=None, stream_index=None,
        source_language=None, source_title=None, origin="silence",
        missing=True, missing_policy="silence",
        note="track missing; silence inserted",
    )


def build_plan(manifest: Manifest, tools: Tools) -> Plan:
    """Probe every clip and produce a fully resolved, exact plan."""
    fps = manifest.video.fps
    sample_rate = manifest.audio.sample_rate
    cache = _ClipCache(tools, fps)
    warnings: list[str] = []
    decisions: list[dict[str, Any]] = []

    clips_by_id = {clip.clip_id: clip for clip in manifest.clips}
    ordered = sorted(manifest.clips, key=lambda item: item.order)

    # --- 1. Video lengths, cumulative frame and sample boundaries. ---
    staged: list[dict[str, Any]] = []
    total_seconds = Fraction(0)
    frame_bounds: list[int] = [0]
    for clip in ordered:
        media = cache.probe(clip.path)
        video = _choose_video(media, clip, warnings)
        if video.avg_frame_rate and video.avg_frame_rate != fps:
            warnings.append(
                f"clip {clip.clip_id!r}: source is "
                f"{rational_text(video.avg_frame_rate)} fps, output is "
                f"{rational_text(fps)} fps; frames are conformed"
            )
        inspected = cache.frame_count(clip.path, video.index)
        note = None
        if clip.frames is not None:
            if inspected < clip.frames:
                raise PlanError(
                    f"clip {clip.clip_id!r}: manifest declares {clip.frames} "
                    f"frames but only {inspected} decode at "
                    f"{rational_text(fps)} fps",
                    code="declared_frames_unavailable",
                    details={"clip": clip.clip_id, "declared": clip.frames,
                             "available": inspected},
                )
            if inspected > clip.frames:
                note = (f"source decodes {inspected} frames; trimmed to the "
                        f"declared {clip.frames}")
                decisions.append({"clip": clip.clip_id, "action": "trim_frames",
                                  "declared": clip.frames, "available": inspected})
            length_seconds = Fraction(clip.frames, 1) / fps
            declared = f"frames:{clip.frames}"
        elif clip.duration is not None:
            length_seconds = clip.duration
            declared = f"duration:{clip.duration}"
            source_seconds = Fraction(inspected, 1) / fps
            if length_seconds > source_seconds + Fraction(1, 2) / fps:
                raise PlanError(
                    f"clip {clip.clip_id!r}: manifest declares "
                    f"{float(length_seconds):.6f}s but only "
                    f"{float(source_seconds):.6f}s of video decode; shorten the "
                    "declared duration or the tail would freeze on the last frame",
                    code="declared_duration_unavailable",
                    details={"clip": clip.clip_id,
                             "declared_seconds": float(length_seconds),
                             "available_seconds": float(source_seconds)},
                )
        else:
            length_seconds = Fraction(inspected, 1) / fps
            declared = "source"
        total_seconds += length_seconds
        frame_bounds.append(round_half_up(total_seconds * fps))
        staged.append({"clip": clip, "media": media, "video": video,
                       "length_seconds": length_seconds, "declared": declared,
                       "note": note})

    for index, item in enumerate(staged):
        frames = frame_bounds[index + 1] - frame_bounds[index]
        if frames <= 0:
            raise PlanError(
                f"clip {item['clip'].clip_id!r} rounds to zero frames on the "
                "delivery timeline",
                code="zero_length_segment",
                details={"clip": item["clip"].clip_id},
            )
        # A declared-frames clip cannot shift the boundary: with an integer
        # frame count j, round(x + j) == round(x) + j, so the clip always
        # contributes exactly j frames regardless of what precedes it.

    sample_bounds = sample_boundaries(frame_bounds, sample_rate, fps)
    clip_plans: list[ClipPlan] = []
    for index, item in enumerate(staged):
        clip_plans.append(
            ClipPlan(
                clip_id=item["clip"].clip_id,
                path=item["clip"].path,
                order=item["clip"].order,
                video_stream=item["video"],
                video_start=item["video"].start_seconds,
                declared=item["declared"],
                timeline_frames=frame_bounds[index + 1] - frame_bounds[index],
                start_frame=frame_bounds[index],
                end_frame=frame_bounds[index + 1],
                start_sample=sample_bounds[index],
                end_sample=sample_bounds[index + 1],
                length_seconds=item["length_seconds"],
                note=item["note"],
            )
        )

    # --- 2. Audio resolution per output track and clip. ---
    resolutions: dict[str, list[SegmentResolution]] = {
        track.key: [] for track in manifest.tracks
    }
    for track in manifest.tracks:
        for clip_plan in clip_plans:
            clip = clips_by_id[clip_plan.clip_id]
            media = cache.probe(clip.path)
            policy = clip.missing_overrides.get(
                track.key, track.missing_policy or manifest.missing_policy
            )
            resolved = _resolve_segment(media, clip, track, policy,
                                        warnings, decisions)
            resolved.start_sample = clip_plan.start_sample
            resolved.end_sample = clip_plan.end_sample
            length = clip_plan.end_sample - clip_plan.start_sample

            if resolved.stream_index is not None:
                stream = next(s for s in media.streams
                              if s.index == resolved.stream_index)
                offset = stream.start_seconds - clip_plan.video_start
                offset_samples = round_half_up(offset * sample_rate)
                resolved.offset_samples = offset_samples
                if offset_samples > 0:
                    resolved.delay_samples = offset_samples
                    resolved.note = (f"source audio starts {offset_samples} "
                                     "samples after the video; leading silence added")
                elif offset_samples < 0:
                    resolved.trim_samples = -offset_samples
                    resolved.note = (f"source audio starts {-offset_samples} "
                                     "samples before the video; leading audio trimmed")
                if resolved.trim_samples >= length:
                    raise PlanError(
                        f"clip {clip_plan.clip_id!r}: the {track.key} track "
                        f"starts {resolved.trim_samples} samples before the "
                        f"video, but the segment is only {length} samples long",
                        code="offset_exceeds_segment",
                        details={"clip": clip_plan.clip_id,
                                 "language": track.key,
                                 "trim_samples": resolved.trim_samples,
                                 "length_samples": length},
                    )
            resolutions[track.key].append(resolved)

    total_frames = frame_bounds[-1]
    total_samples = sample_bounds[-1]
    if total_frames <= 0 or total_samples <= 0:
        raise PlanError("the clip list produces an empty delivery")

    return Plan(manifest=manifest, clips=clip_plans, resolutions=resolutions,
                warnings=warnings, decisions=decisions,
                total_frames=total_frames, total_samples=total_samples)
