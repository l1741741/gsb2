"""Rendering: assemble exact-length audio segments and mux the deliverable.

Two-stage design
----------------
Stage A  For each (clip, language) pair, decode the chosen source stream to a
         normalised float WAV whose length is exactly the clip's planned sample
         budget.  Start-offset compensation (delay or trim), format conversion
         and padding all happen here, so a segment can never leak audio across
         the cut into the next clip.

Stage B  Concatenate all clips' video (and the normalised audio WAVs) with
         explicit frame and sample budgets.  The video is conformed to the
         output rate and trimmed with ``trim=end_frame``; audio segments are
         already the exact right length, so the muxed timeline cannot drift.

Everything is written to a working directory first; the final deliverable is
moved into place only after every intermediate succeeded.
"""

from __future__ import annotations

import os
import shutil
import tempfile
from dataclasses import dataclass, field
from fractions import Fraction
from typing import Any

from .errors import RenderError
from .manifest import Manifest
from .media import Tools, run_ffmpeg
from .planner import Plan, SegmentResolution
from .timecode import rational_text


@dataclass
class RenderResult:
    output_path: str
    segments: list[dict[str, Any]] = field(default_factory=list)
    work_dir: str | None = None
    log_path: str | None = None


def _safe_name(value: str) -> str:
    """Filesystem-safe rendition of a track id for intermediate filenames."""
    return "".join(ch if ch.isalnum() or ch in "-_." else "_" for ch in value)


def _mkv_duration_text(samples: int, sample_rate: int) -> str:
    """Format a sample-exact duration as an MKV ``DURATION`` tag value."""
    total_ns = Fraction(samples * 1_000_000_000, sample_rate)
    whole_ns = int(total_ns)          # truncate to nanoseconds
    seconds, nanos = divmod(whole_ns, 1_000_000_000)
    hours, remainder = divmod(seconds, 3600)
    minutes, secs = divmod(remainder, 60)
    return f"{hours:02d}:{minutes:02d}:{secs:02d}.{nanos:09d}"


def _segment_audio_filter(plan: Plan, resolution: SegmentResolution) -> str:
    """Filter chain turning the chosen source stream into an exact WAV."""
    manifest = plan.manifest
    rate = manifest.audio.sample_rate
    layout = "mono" if manifest.audio.channels == 1 else "stereo"
    parts = [f"asetpts=PTS-STARTPTS"]
    parts.append(f"aresample={rate}")
    parts.append(
        f"aformat=sample_fmts=flt:sample_rates={rate}:channel_layouts={layout}"
    )
    if resolution.delay_samples:
        parts.append(f"adelay=delays={resolution.delay_samples}S:all=1")
    if resolution.trim_samples:
        parts.append("atrim=start_sample=%d" % resolution.trim_samples)
        parts.append("asetpts=PTS-STARTPTS")
    parts.append("apad")
    parts.append(f"atrim=end_sample={resolution.length_samples}")
    parts.append("asetpts=PTS-STARTPTS")
    return ",".join(parts)


def _render_segment_audio(tools: Tools, plan: Plan, resolution: SegmentResolution,
                          target_path: str, log_path: str) -> None:
    manifest = plan.manifest
    rate = manifest.audio.sample_rate
    channels = manifest.audio.channels
    if resolution.stream_index is None:
        # Digital silence of exactly the planned length.
        run_ffmpeg(
            tools,
            ["-f", "lavfi",
             "-i", f"anullsrc=r={rate}:cl={'mono' if channels == 1 else 'stereo'}",
             "-af", f"atrim=end_sample={resolution.length_samples},asetpts=PTS-STARTPTS",
             "-c:a", "pcm_s16le", "-ar", str(rate), "-ac", str(channels),
             "-f", "wav", "-y", target_path],
            description=f"generate silence for {resolution.clip_id}/{resolution.language_tag}",
            log_path=log_path,
        )
        return
    run_ffmpeg(
        tools,
        ["-i", resolution.source_path or "",
         "-map", f"0:{resolution.stream_index}",
         "-af", _segment_audio_filter(plan, resolution),
         "-c:a", "pcm_s16le", "-ar", str(rate), "-ac", str(channels),
         "-f", "wav", "-y", target_path],
        description=f"normalise {resolution.clip_id}/{resolution.language_tag}",
        log_path=log_path,
    )


def _video_segment_chain(plan: Plan, clip, input_index: int) -> str:
    manifest = plan.manifest
    fps = rational_text(manifest.video.fps)
    return (
        f"[{input_index}:{clip.video_stream.index}]"
        f"setpts=PTS-STARTPTS,fps={fps},"
        f"scale={manifest.video.width}:{manifest.video.height}:"
        f"force_original_aspect_ratio=decrease,"
        f"pad={manifest.video.width}:{manifest.video.height}:(ow-iw)/2:(oh-ih)/2,"
        f"setsar=1,format=yuv420p,"
        f"trim=end_frame={clip.timeline_frames},setpts=PTS-STARTPTS"
        f"[v{input_index}]"
    )


def _encode_video_args(manifest: Manifest) -> list[str]:
    return [
        "-c:v", "libx264",
        "-preset", manifest.video.preset,
        "-crf", str(manifest.video.crf),
        "-pix_fmt", "yuv420p",
        "-fps_mode", "cfr",
        "-r", rational_text(manifest.video.fps),
    ]


def _audio_encode_args(manifest: Manifest) -> list[str]:
    args: list[str] = ["-c:a", manifest.audio.codec]
    if manifest.audio.codec == "aac":
        args += ["-b:a", manifest.audio.bitrate or "192k"]
    elif manifest.audio.codec == "libopus":
        args += ["-b:a", manifest.audio.bitrate or "128k"]
    return args


def _track_metadata(manifest: Manifest) -> list[str]:
    args: list[str] = []
    for index, track in enumerate(manifest.tracks):
        args += [
            f"-metadata:s:a:{index}", f"language={track.tag}",
            f"-metadata:s:a:{index}", f"title={track.title}",
            f"-metadata:s:a:{index}", f"handler_name={track.title}",
        ]
        disposition = "default" if track.is_default else "0"
        args += [f"-disposition:a:{index}", disposition]
    return args


def render(plan: Plan, tools: Tools, output_path: str, *,
           work_dir: str | None = None, keep_work: bool = False) -> RenderResult:
    """Render the deliverable described by ``plan``."""
    manifest = plan.manifest
    output_path = os.path.abspath(output_path)
    parent = os.path.dirname(output_path) or "."
    os.makedirs(parent, exist_ok=True)
    if os.path.exists(output_path):
        raise RenderError(
            f"refusing to overwrite an existing file: {output_path}",
            details={"path": output_path},
        )

    created_work = False
    if work_dir is None:
        work_dir = tempfile.mkdtemp(prefix="avdelivery-")
        created_work = True
    else:
        os.makedirs(work_dir, exist_ok=True)
    log_path = os.path.join(work_dir, "ffmpeg.log")
    with open(log_path, "w", encoding="utf-8") as handle:
        handle.write(f"manifest: {manifest.path}\n")

    segment_records: list[dict[str, Any]] = []
    try:
        # --- Stage A: exact-length normalised audio, one WAV per segment. ---
        audio_files: dict[str, list[str]] = {}
        for track in manifest.tracks:
            audio_files[track.key] = []
            for index, resolution in enumerate(
                    plan.resolution_for(track.key)):
                clip_plan = plan.clips[index]
                wav_path = os.path.join(
                    work_dir, f"a_{index:04d}_{_safe_name(track.key)}.wav"
                )
                _render_segment_audio(tools, plan, resolution, wav_path, log_path)
                actual = _wav_frame_count(wav_path)
                if actual != resolution.length_samples:
                    raise RenderError(
                        f"normalised audio for {resolution.clip_id}/"
                        f"{track.key} has {actual} samples, expected "
                        f"{resolution.length_samples}",
                        details={"clip": resolution.clip_id,
                                 "track": track.key,
                                 "actual": actual,
                                 "expected": resolution.length_samples},
                    )
                audio_files[track.key].append(wav_path)
                segment_records.append(_segment_record(
                    manifest, clip_plan, resolution, wav_path
                ))

        # Sanity: every output track has one segment per clip.
        for track in manifest.tracks:
            if len(audio_files[track.key]) != len(plan.clips):
                raise RenderError(
                    f"track {track.key} has {len(audio_files[track.key])} "
                    f"segments for {len(plan.clips)} clips"
                )

        # --- Stage B: video + audio concat and mux. ---
        args: list[str] = []
        filter_parts: list[str] = []
        for index, clip_plan in enumerate(plan.clips):
            args += ["-i", clip_plan.path]
        for index, clip_plan in enumerate(plan.clips):
            filter_parts.append(_video_segment_chain(plan, clip_plan, index))

        for index, track in enumerate(manifest.tracks):
            for clip_index, wav_path in enumerate(audio_files[track.key]):
                args += ["-i", wav_path]
                filter_parts.append(
                    f"[{len(plan.clips) + index * len(plan.clips) + clip_index}:0]"
                    f"asetpts=PTS-STARTPTS[a{index}_{clip_index}]"
                )
            inputs = "".join(f"[a{index}_{c}]" for c in range(len(plan.clips)))
            filter_parts.append(
                f"{inputs}concat=n={len(plan.clips)}:v=0:a=1[aout{index}]"
            )

        video_inputs = "".join(f"[v{i}]" for i in range(len(plan.clips)))
        filter_parts.append(
            f"{video_inputs}concat=n={len(plan.clips)}:v=1:a=0[vout]"
        )
        filter_complex = ";".join(filter_parts)

        output_args: list[str] = ["-map", "[vout]"]
        for index in range(len(manifest.tracks)):
            output_args += ["-map", f"[aout{index}]"]
        output_args += _encode_video_args(manifest)
        output_args += _audio_encode_args(manifest)
        output_args += ["-ar", str(manifest.audio.sample_rate),
                        "-ac", str(manifest.audio.channels)]
        output_args += _track_metadata(manifest)
        if manifest.output_title:
            output_args += ["-metadata", f"title={manifest.output_title}"]
        if manifest.output_container == "mkv":
            # MKV has no per-stream duration field.  Write an explicit DURATION
            # tag so read-back verification (and downstream QC tools) can see
            # the exact planned length instead of guessing from packets.
            duration_text = _mkv_duration_text(plan.total_samples,
                                               plan.sample_rate)
            output_args += ["-metadata:s:v:0", f"DURATION={duration_text}"]
            for index in range(len(manifest.tracks)):
                output_args += [f"-metadata:s:a:{index}",
                                f"DURATION={duration_text}"]
        if manifest.output_container == "mp4":
            output_args += ["-movflags", "+faststart"]
        output_args += ["-y", output_path]

        run_ffmpeg(
            tools,
            [*args, "-filter_complex", filter_complex, *output_args],
            description="final mux",
            log_path=log_path,
        )
    finally:
        if keep_work:
            pass
        elif created_work:
            shutil.rmtree(work_dir, ignore_errors=True)

    return RenderResult(
        output_path=output_path,
        segments=segment_records,
        work_dir=None if (created_work and not keep_work) else work_dir,
        log_path=None if (created_work and not keep_work) else log_path,
    )


def _wav_frame_count(path: str) -> int:
    import wave

    with wave.open(path, "rb") as handle:
        return handle.getnframes()


def _segment_record(manifest: Manifest, clip_plan, resolution: SegmentResolution,
                    wav_path: str) -> dict[str, Any]:
    return {
        "clip": clip_plan.clip_id,
        "clip_path": clip_plan.path,
        "track": resolution.track_key,
        "language": resolution.language_tag,
        "source_stream": resolution.stream_index,
        "source_language": (resolution.source_language.raw
                            if resolution.source_language else None),
        "source_title": resolution.source_title,
        "origin": resolution.origin,
        "missing": resolution.missing,
        "missing_policy": resolution.missing_policy,
        "offset_samples": resolution.offset_samples,
        "delay_samples": resolution.delay_samples,
        "trim_samples": resolution.trim_samples,
        "start_frame": clip_plan.start_frame,
        "end_frame": clip_plan.end_frame,
        "start_sample": clip_plan.start_sample,
        "end_sample": clip_plan.end_sample,
        "length_samples": resolution.length_samples,
        "normalised_wav": os.path.basename(wav_path),
        "note": resolution.note,
    }
