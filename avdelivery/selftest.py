"""Generative self-test with distinct marker tones.

Tone assignment
---------------
Every language gets its own frequency band, and every clip within a scenario
gets its own base frequency in that band, so a swapped or mis-ordered track is
detectable by frequency alone:

    language order in the manifest -> 400/1600, 800/2000, ... bands
    clip index                      -> +0, +20, +40 ... within the band

Each segment also carries a *tail marker* at ``base + 10 Hz`` near its end.
Checking both the head and tail marker positions proves that a segment's audio
was neither truncated nor allowed to bleed into the next clip.

Scenarios
---------
``order``    same two languages with their streams in different orders.
``cut``      odd frame counts and mixed source sample rates; exact boundaries.
``missing``  one clip lacks the optional language -> silence, reported.
``offset``   source audio starts after the video -> delay compensation.
``conflict`` must be rejected: two same-language tracks, unlabelled-only, and
             ``missing: stop``.

Only the standard library and the system ffmpeg are used.
"""

from __future__ import annotations

import json
import math
import os
import struct
import wave
from dataclasses import dataclass, field
from fractions import Fraction
from typing import Any, Sequence

from .errors import PlanError
from .languages import normalize_language
from .manifest import load_manifest
from .media import (Tools, decode_audio_file, goertzel_peak, probe_media,
                    run_ffmpeg)
from .planner import build_plan
from .render import render
from .timecode import rational_text, round_half_up

FPS = Fraction(30000, 1001)
SAMPLE_RATE = 48000
WIDTH, HEIGHT = 160, 90

# language position -> band base frequency
BAND_BASE = {0: 400.0, 1: 1600.0, 2: 800.0, 3: 2000.0}
CLIP_STEP = 20.0
TAIL_OFFSET = 10.0


@dataclass
class ToneSpec:
    """One language's two markers inside one clip."""

    head_hz: float
    tail_hz: float
    head_fraction: Fraction = Fraction(1, 5)
    tail_lead_fraction: Fraction = Fraction(2, 5)   # start of tail from the end
    length_fraction: Fraction = Fraction(3, 20)
    # The tail marker starts ``tail_lead_fraction`` before the segment ends and
    # lasts ``length_fraction`` of the segment.


@dataclass
class MarkerClip:
    clip_id: str
    frames: int
    source_rate: int = SAMPLE_RATE
    offset_samples: int = 0          # audio starts this many samples after video
    # language tag -> tone spec; a missing key means the track is absent
    tones: dict[str, ToneSpec] = field(default_factory=dict)
    stream_order: list[str] = field(default_factory=list)
    unlabelled: set[str] = field(default_factory=set)
    duplicate_tags: dict[str, int] = field(default_factory=dict)  # tag -> count
    container: str = "mkv"


@dataclass
class Scenario:
    name: str
    clips: list[MarkerClip]
    languages: list[dict[str, Any]]
    missing_policy: str = "silence"
    expect: str = "pass"            # pass | reject
    reject_codes: list[str] = field(default_factory=list)
    description: str = ""


def _log(message: str) -> None:
    print(f"[selftest] {message}", flush=True)


def _tone_for(language_position: int, clip_index: int) -> tuple[float, float]:
    base = BAND_BASE.get(language_position, 400.0 + 400.0 * language_position) \
        + CLIP_STEP * clip_index
    return base, base + TAIL_OFFSET


def _write_tone_wav(path: str, sample_rate: int, segment_seconds: Fraction,
                    spec: ToneSpec, amplitude: float = 0.45) -> int:
    frames = round_half_up(segment_seconds * sample_rate)
    samples = [0.0] * frames
    bursts = [
        (spec.head_hz, spec.head_fraction),
        (spec.tail_hz, Fraction(1) - spec.tail_lead_fraction),
    ]
    length = max(1, round_half_up(spec.length_fraction * frames))
    fade = max(1, sample_rate // 200)
    for frequency, start_fraction in bursts:
        start = round_half_up(start_fraction * frames)
        end = min(frames, start + length)
        for index in range(start, end):
            edge = min(index - start, end - 1 - index)
            gain = min(1.0, edge / fade)
            samples[index] += amplitude * gain * math.sin(
                2 * math.pi * frequency * index / sample_rate
            )
    with wave.open(path, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(sample_rate)
        handle.writeframes(b"".join(
            struct.pack("<h", max(-32767, min(32767, int(value * 32767))))
            for value in samples
        ))
    return frames


def build_marker_clip(tools: Tools, clip: MarkerClip, directory: str) -> str:
    """Write one synthetic source clip with tagged marker-tone tracks."""
    duration_seconds = Fraction(clip.frames, 1) / FPS
    output_path = os.path.join(directory, f"{clip.clip_id}.{clip.container}")
    wav_paths: dict[str, str] = {}
    for tag, spec in clip.tones.items():
        path = os.path.join(directory, f"{clip.clip_id}_{tag}.wav")
        _write_tone_wav(path, clip.source_rate, duration_seconds, spec)
        wav_paths[tag] = path

    order = list(clip.stream_order) or list(clip.tones)
    # Expand duplicated tags (same language twice, to force ambiguity).
    expanded: list[tuple[str, int]] = []
    for tag in order:
        repeat = clip.duplicate_tags.get(tag, 1)
        for _ in range(repeat):
            expanded.append((tag, len(expanded)))

    offset_seconds = Fraction(clip.offset_samples, clip.source_rate)
    args: list[str] = [
        "-f", "lavfi",
        "-i", (f"color=c=0x303030:s=320x180:r={rational_text(FPS)}:"
               f"d={float(duration_seconds):.9f}"),
    ]
    for tag, _ in expanded:
        args += ["-itsoffset", f"{float(offset_seconds):.9f}", "-i", wav_paths[tag]]
    args += ["-map", "0:v"]
    for index in range(len(expanded)):
        args += ["-map", f"{index + 1}:a"]
    args += ["-frames:v", str(clip.frames)]
    args += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "28",
             "-pix_fmt", "yuv420p"]
    args += ["-c:a", "aac", "-b:a", "128k"]
    for index, (tag, _) in enumerate(expanded):
        if tag in clip.unlabelled:
            continue
        args += [f"-metadata:s:a:{index}", f"language={tag}",
                 f"-metadata:s:a:{index}", f"title={tag}-track"]
    args += ["-y", output_path]
    run_ffmpeg(tools, args, description=f"build marker clip {clip.clip_id}")
    return output_path


def _manifest_payload(scenario: Scenario, output_path: str) -> dict[str, Any]:
    clips = []
    for index, clip in enumerate(scenario.clips):
        entry: dict[str, Any] = {
            "id": clip.clip_id,
            "path": f"src/{clip.clip_id}.{clip.container}",
            "frames": clip.frames,
        }
        clips.append(entry)
    return {
        "version": 1,
        "missing_policy": scenario.missing_policy,
        "tracks": scenario.languages,
        "output": {
            "container": "mp4",
            "title": f"selftest-{scenario.name}",
            "video": {"width": WIDTH, "height": HEIGHT,
                      "fps": rational_text(FPS), "preset": "veryfast", "crf": 28},
        },
        "audio": {"codec": "aac", "sample_rate": SAMPLE_RATE,
                  "channels": 1, "bitrate": "128k"},
        "clips": clips,
    }


def _expected_layout(plan, scenario: Scenario) -> dict[str, list[dict[str, Any]]]:
    """Per language tag and clip: expected head/tail marker timeline samples.

    Marker fractions are relative to the source clip's own duration.  A
    source whose audio starts after its video contributes leading silence, so
    the marker moves later by ``delay_samples``; audio that starts early is
    trimmed, moving the marker earlier by ``trim_samples``.
    """
    layout: dict[str, list[dict[str, Any]]] = {}
    for position, language in enumerate(plan.manifest.tracks):
        rows = []
        for index, clip in enumerate(scenario.clips):
            clip_plan = plan.clips[index]
            spec = clip.tones.get(language.tag)
            if spec is None:
                rows.append({"clip": clip.clip_id, "silent": True})
                continue
            resolution = plan.resolution_for(language.tag)[index]
            shift = resolution.delay_samples - resolution.trim_samples
            head, tail = _tone_for(position, index)
            length = clip_plan.end_sample - clip_plan.start_sample
            rows.append({
                "clip": clip.clip_id,
                "silent": False,
                "head_hz": head,
                "tail_hz": tail,
                "head_sample": clip_plan.start_sample + shift
                + round_half_up(spec.head_fraction * length),
                "tail_sample": clip_plan.start_sample + shift
                + round_half_up((Fraction(1) - spec.tail_lead_fraction) * length),
                "window": max(1, round_half_up(spec.length_fraction * length)),
            })
        layout[language.tag] = rows
    return layout


def _verify_rendered(tools: Tools, scenario: Scenario, plan, output_path: str,
                     check: Any) -> None:
    media = probe_media(tools, output_path)
    check("one_video_stream", len(media.video) == 1,
          f"video streams: {len(media.video)}")
    check("audio_stream_count", len(media.audio) == len(plan.manifest.tracks),
          f"audio streams: {len(media.audio)} of {len(plan.manifest.tracks)}")

    # Track identity: language and default flag in the chosen order.
    for position, language in enumerate(plan.manifest.tracks):
        if position >= len(media.audio):
            check(f"track_{position}_present", False, "missing audio stream")
            continue
        stream = media.audio[position]
        observed = normalize_language(stream.language_tag)
        check(f"track_{language.tag}_language",
              observed is not None and observed.tag_t.lower() == language.tag,
              f"position {position}: expected {language.tag}, "
              f"observed {stream.language_tag!r}")
        check(f"track_{language.tag}_default",
              stream.is_default == language.is_default,
              f"expected default={language.is_default}, "
              f"observed {stream.is_default}")

    # Frequency and position of markers inside every timeline segment.
    layout = _expected_layout(plan, scenario)
    all_frequencies = sorted({
        _tone_for(position, index)[offset]
        for position in range(len(plan.manifest.tracks))
        for index in range(len(scenario.clips))
        for offset in (0, 1)
    })
    tolerance = SAMPLE_RATE * 0.04   # 40 ms for AAC priming/resampling
    for position, language in enumerate(plan.manifest.tracks):
        if position >= len(media.audio):
            continue
        stream = media.audio[position]
        for expected in layout[language.tag]:
            clip_id = expected["clip"]
            prefix = f"route_{language.tag}_{clip_id}"
            if expected["silent"]:
                from .media import decode_sample_slice
                clip_plan = next(c for c in plan.clips if c.clip_id == clip_id)
                segment = decode_sample_slice(
                    tools, output_path, stream_index=stream.index,
                    sample_rate=SAMPLE_RATE, channels=1,
                    start_sample=clip_plan.start_sample,
                    end_sample=clip_plan.end_sample,
                    container_start_anchored=True,
                )
                check(prefix + "_silent", segment["silent"],
                      f"expected silence, peak={segment['peak']:.4f}")
                continue
            for label, frequency, sample in (
                ("head", expected["head_hz"], expected["head_sample"]),
                ("tail", expected["tail_hz"], expected["tail_sample"]),
            ):
                start = max(0, sample)
                measured, power = goertzel_peak(
                    tools, output_path, stream_index=stream.index,
                    sample_rate=SAMPLE_RATE, start_sample=start,
                    window_samples=expected["window"],
                    candidates=[frequency] + [value for value in all_frequencies
                                              if abs(value - frequency) > 5],
                )
                check(f"{prefix}_{label}_tone",
                      abs(measured - frequency) < 5.0 and power > 0.01,
                      f"expected {frequency:.0f} Hz at sample {sample}, "
                      f"measured {measured:.0f} Hz (power {power:.3f})")

    # Exact timeline length.
    video = media.video[0] if media.video else None
    if video and video.duration_seconds is not None:
        expected_seconds = Fraction(plan.total_samples, SAMPLE_RATE)
        difference = abs(video.duration_seconds - expected_seconds)
        check("total_duration", difference <= Fraction(1, 50),
              f"video {float(video.duration_seconds):.6f}s vs expected "
              f"{float(expected_seconds):.6f}s")
    expected_samples = plan.total_samples
    for position, language in enumerate(plan.manifest.tracks):
        if position >= len(media.audio):
            continue
        stream = media.audio[position]
        decoded = decode_audio_file(
            tools, output_path, stream_index=stream.index,
            sample_rate=SAMPLE_RATE, channels=1,
        )
        difference = abs(decoded["sample_count"] - expected_samples)
        check(f"track_{language.tag}_length",
              difference <= SAMPLE_RATE // 50,
              f"decoded {decoded['sample_count']} samples, expected "
              f"{expected_samples} (+/- {SAMPLE_RATE // 50})")


def _run_render_scenario(tools: Tools, work_root: str,
                         scenario: Scenario) -> dict[str, Any]:
    name = scenario.name
    work_dir = os.path.join(work_root, name)
    src_dir = os.path.join(work_dir, "src")
    os.makedirs(src_dir, exist_ok=True)
    for clip in scenario.clips:
        build_marker_clip(tools, clip, src_dir)

    output_path = os.path.join(work_dir, f"{name}.mp4")
    manifest_path = os.path.join(work_dir, "manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as handle:
        json.dump(_manifest_payload(scenario, output_path), handle,
                  ensure_ascii=False, indent=2)

    checks: list[dict[str, Any]] = []

    def check(name_: str, ok: bool, detail: str) -> None:
        checks.append({"check": name_, "ok": bool(ok), "detail": detail})

    outcome: dict[str, Any] = {"scenario": name, "checks": checks, "ok": False,
                               "description": scenario.description}
    try:
        manifest = load_manifest(manifest_path)
        plan = build_plan(manifest, tools)
        render(plan, tools, output_path)
        _verify_rendered(tools, scenario, plan, output_path, check)

        if name == "missing":
            missing = plan.missing_segments()
            check("missing_reported",
                  [(m.clip_id, m.language_tag, m.missing_policy)
                   for m in missing] == [("gap-b", "eng", "silence")],
                  f"missing segments: "
                  f"{[(m.clip_id, m.language_tag, m.missing_policy) for m in missing]}")
            # The silent segment must not contain the default language's tone.
            eng_position = next(i for i, lang in enumerate(scenario.languages)
                                if lang["tag"] == "en-US")
            clip_plan = next(c for c in plan.clips if c.clip_id == "gap-b")
            from .media import decode_sample_slice
            stream = probe_media(tools, output_path).audio[eng_position]
            stats = decode_sample_slice(
                tools, output_path, stream_index=stream.index,
                sample_rate=SAMPLE_RATE, channels=1,
                start_sample=clip_plan.start_sample,
                end_sample=clip_plan.end_sample,
                container_start_anchored=True,
            )
            check("missing_segment_has_no_borrowed_audio", stats["silent"],
                  f"peak in silent segment {stats['peak']:.4f}")

        if name == "offset":
            compensated = [
                (resolution.clip_id, resolution.delay_samples,
                 resolution.trim_samples)
                for resolution in plan.resolution_for("zho")
                if resolution.delay_samples or resolution.trim_samples
            ]
            check("offset_compensated",
                  any(clip == "off-b" and delay == 9600 for clip, delay, _ in compensated),
                  f"compensated segments: {compensated}")

        outcome["ok"] = all(item["ok"] for item in checks)
        outcome["output"] = output_path
    except Exception as exc:  # noqa: BLE001 - the self-test reports, never crashes
        outcome["error"] = f"{type(exc).__name__}: {exc}"
        outcome["ok"] = False
    return outcome


def _run_reject_scenario(tools: Tools, work_root: str, scenario: Scenario) -> dict[str, Any]:
    name = scenario.name
    work_dir = os.path.join(work_root, name)
    src_dir = os.path.join(work_dir, "src")
    os.makedirs(src_dir, exist_ok=True)
    for clip in scenario.clips:
        build_marker_clip(tools, clip, src_dir)
    manifest_path = os.path.join(work_dir, "manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as handle:
        json.dump(_manifest_payload(scenario, os.path.join(work_dir, "x.mp4")),
                  handle, ensure_ascii=False, indent=2)

    checks: list[dict[str, Any]] = []
    outcome: dict[str, Any] = {"scenario": name, "checks": checks, "ok": False,
                               "description": scenario.description}
    try:
        manifest = load_manifest(manifest_path)
        build_plan(manifest, tools)
        checks.append({"check": "rejected", "ok": False,
                       "detail": "planning unexpectedly succeeded"})
    except PlanError as exc:
        code = exc.code
        expected = scenario.reject_codes
        checks.append({
            "check": "rejected",
            "ok": (not expected) or code in expected,
            "detail": f"rejected with code {code}: {exc.message}",
        })
        if expected:
            checks.append({
                "check": "reason_lists_candidates",
                "ok": bool(exc.details.get("candidates") or exc.details.get("available")),
                "detail": f"details: {sorted(exc.details)}",
            })
    except Exception as exc:  # noqa: BLE001
        checks.append({"check": "rejected", "ok": False,
                       "detail": f"unexpected {type(exc).__name__}: {exc}"})
    outcome["ok"] = bool(checks) and all(item["ok"] for item in checks)
    return outcome


def default_scenarios() -> list[Scenario]:
    languages = [
        {"tag": "zh-CN", "title": "中文讲解", "purpose": "lecture", "default": True},
        {"tag": "en-US", "title": "English", "purpose": "narration", "default": False},
    ]

    def tones_for(clip_index: int, *, english: bool = True) -> dict[str, ToneSpec]:
        zh_head, zh_tail = _tone_for(0, clip_index)
        en_head, en_tail = _tone_for(1, clip_index)
        result = {"zho": ToneSpec(zh_head, zh_tail)}
        if english:
            result["eng"] = ToneSpec(en_head, en_tail)
        return result

    order_clips = [
        MarkerClip("order-a", 30, SAMPLE_RATE, 0, tones_for(0),
                   ["zho", "eng"]),
        MarkerClip("order-b", 31, SAMPLE_RATE, 0, tones_for(1),
                   ["eng", "zho"]),                      # reversed stream order
        MarkerClip("order-c", 32, 44100, 0, tones_for(2),
                   ["eng", "zho"]),                      # reversed, 44.1 kHz
    ]
    cut_clips = [
        MarkerClip("cut-a", 29, 48000, 0, tones_for(0), ["zho", "eng"]),
        MarkerClip("cut-b", 31, 44100, 0, tones_for(1), ["zho", "eng"]),
        MarkerClip("cut-c", 37, 48000, 0, tones_for(2), ["zho", "eng"]),
        MarkerClip("cut-d", 23, 44100, 0, tones_for(3), ["zho", "eng"]),
    ]
    missing_clips = [
        MarkerClip("gap-a", 30, SAMPLE_RATE, 0, tones_for(0), ["zho", "eng"]),
        MarkerClip("gap-b", 31, SAMPLE_RATE, 0, tones_for(1, english=False),
                   ["zho"]),
        MarkerClip("gap-c", 32, SAMPLE_RATE, 0, tones_for(2), ["zho", "eng"]),
    ]
    offset_clips = [
        MarkerClip("off-a", 30, SAMPLE_RATE, 0, tones_for(0), ["zho", "eng"]),
        MarkerClip("off-b", 31, SAMPLE_RATE, 9_600, tones_for(1), ["zho", "eng"]),
        MarkerClip("off-c", 32, 44100, 4_410, tones_for(2), ["zho", "eng"]),
    ]

    conflict_clips = [
        MarkerClip("tie-a", 30, SAMPLE_RATE, 0, tones_for(0), ["zho", "eng"],
                   duplicate_tags={"zho": 2}),
    ]
    unlabelled_clips = [
        MarkerClip("und-a", 30, SAMPLE_RATE, 0,
                   {"zho": tones_for(0)["zho"]}, ["zho"], unlabelled={"zho"}),
    ]
    stop_clips = [
        MarkerClip("stop-a", 30, SAMPLE_RATE, 0, tones_for(0), ["zho", "eng"]),
        MarkerClip("stop-b", 31, SAMPLE_RATE, 0, tones_for(1, english=False),
                   ["zho"]),
    ]

    return [
        Scenario("order", order_clips, languages,
                 description="same languages, different stream order per clip"),
        Scenario("cut", cut_clips, languages,
                 description="odd frame counts and mixed source sample rates"),
        Scenario("missing", missing_clips, languages,
                 description="optional language missing in one clip"),
        Scenario("offset", offset_clips, languages,
                 description="source audio starts after the video"),
        Scenario("conflict", conflict_clips, languages, expect="reject",
                 reject_codes=["same_language_tie"],
                 description="two tracks in one language must need a choice"),
        Scenario("unlabelled", unlabelled_clips, languages, expect="reject",
                 reject_codes=["ambiguous_language"],
                 description="an unlabelled-only track must not be guessed"),
        Scenario("stop", stop_clips, languages, missing_policy="stop",
                 expect="reject", reject_codes=["missing_track_stop"],
                 description="missing: stop must abort"),
    ]


def run_selftest(tools: Tools, work_root: str,
                 scenarios: Sequence[Scenario] | None = None) -> dict[str, Any]:
    """Run every scenario and return a structured result."""
    os.makedirs(work_root, exist_ok=True)
    scenarios = list(scenarios if scenarios is not None else default_scenarios())
    outcomes: list[dict[str, Any]] = []
    for scenario in scenarios:
        _log(f"scenario {scenario.name} ...")
        if scenario.expect == "reject":
            outcome = _run_reject_scenario(tools, work_root, scenario)
        else:
            outcome = _run_render_scenario(tools, work_root, scenario)
        status = "PASS" if outcome["ok"] else "FAIL"
        _log(f"scenario {scenario.name}: {status}")
        outcomes.append(outcome)
    return {
        "ok": all(outcome["ok"] for outcome in outcomes),
        "work_root": work_root,
        "scenarios": outcomes,
    }
