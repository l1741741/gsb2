"""Render planned tracks to WAV, verify them, and maintain the manifest."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

from .models import PlannedTask, Segment, Silence
from .pcm import (
    PCMBuffer,
    mix_and_write_wav,
    make_tone,
    read_wav,
    rms_db,
    tone_energy_ratio,
)
from .sheet import Config

STATUS_PENDING = "pending"
STATUS_SUCCESS = "success"
STATUS_FAILED = "failed"
STATUS_SKIPPED = "skipped"


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _assemble_base(pcm: PCMBuffer, plan: PlannedTask):
    """Build the cue-free float32 track from source slices + silence."""
    from array import array

    base = array("f")
    for part in plan.parts:
        part_frames = part.local_end_frame - part.local_start_frame
        if isinstance(part, Silence):
            base.extend(array("f", [0.0]) * (part_frames * pcm.channels))
        elif isinstance(part, Segment):
            base.extend(pcm.slice_frames(part.source_start_frame, part.source_end_frame))
        else:  # pragma: no cover - defensive
            raise TypeError(f"unknown plan part: {part!r}")
    if len(base) != plan.output_frame_count * pcm.channels:
        raise RuntimeError(
            f"assembled {len(base) // pcm.channels} frames but plan says "
            f"{plan.output_frame_count}"
        )
    return base


def render_task(config: Config, pcm: PCMBuffer, plan: PlannedTask) -> Path:
    """Render one track. Raises on error; the caller records failure."""
    wav_name = f"{plan.task.id}.wav"
    wav_path = config.output_dir / "wav" / wav_name
    base = _assemble_base(pcm, plan)

    cue_tones = []
    for cue in plan.cues:
        if cue.local_frame < 0 or cue.local_frame >= plan.output_frame_count:
            raise ValueError(
                f"cue {cue.id} outside track bounds; refusing partial render"
            )
        tone = make_tone(
            sample_rate=config.sample_rate,
            frame_offset=cue.local_frame,
            duration_frames=cue.duration_frames,
            frequency_hz=cue.frequency,
            gain_db=cue.gain_db,
            target_channels=config.channels,
            channel_selection=cue.channels,
        )
        cue_tones.append((cue.local_frame * config.channels, tone))

    mix_and_write_wav(
        wav_path,
        base,
        cue_tones,
        config.sample_rate,
        config.channels,
        config.bit_depth,
    )
    return wav_path


def verify_task(config: Config, plan: PlannedTask, wav_path: Path) -> dict:
    """Read the WAV back and run structural + acoustic checks."""
    checks: dict[str, object] = {}
    samples, sr, channels, frames = read_wav(wav_path)
    checks["format"] = {
        "sample_rate_ok": sr == config.sample_rate,
        "channels_ok": channels == config.channels,
        "frames_ok": frames == plan.output_frame_count,
        "actual_frames": frames,
        "expected_frames": plan.output_frame_count,
    }

    region_report = []
    for part in plan.parts:
        local = samples[
            part.local_start_frame * channels : part.local_end_frame * channels
        ]
        entry = {
            "kind": part.kind,
            "local_start_frame": part.local_start_frame,
            "local_end_frame": part.local_end_frame,
            "rms_db": round(rms_db(local), 3),
        }
        if isinstance(part, Silence):
            entry["is_silent"] = all(abs(v) == 0.0 for v in local)
        else:
            entry["source_start_frame"] = part.source_start_frame
            entry["source_end_frame"] = part.source_end_frame
        region_report.append(entry)
    checks["regions"] = region_report

    cue_report = []
    for cue in plan.cues:
        start = cue.local_frame
        end = min(start + cue.duration_frames, frames)
        window = samples[start * channels : end * channels]
        ratio = tone_energy_ratio(
            window, channels, cue.frequency, config.sample_rate
        )
        before = samples[max(0, start - cue.duration_frames) * channels : start * channels]
        cue_report.append(
            {
                "id": cue.id,
                "local_frame": cue.local_frame,
                "global_frame": cue.global_frame,
                "tone_energy_ratio": round(ratio, 4),
                "pre_window_rms_db": round(rms_db(before), 3),
                # Unrelated content measures ~1e-6; cue+bed stays well above.
                "detected": ratio > 0.3,
            }
        )
    checks["cues"] = cue_report

    checks["passed"] = (
        all(checks["format"].values())
        and all(
            r.get("is_silent", True) for r in region_report if r["kind"] == "silence"
        )
        and all(c["detected"] for c in cue_report)
    )
    return checks


def manifest_path(config: Config) -> Path:
    return config.output_dir / "manifest.json"


def load_manifest(config: Config) -> dict:
    path = manifest_path(config)
    if path.exists():
        return json.loads(path.read_text(encoding="utf-8"))
    return {"version": 1, "results": {}}


def save_manifest(config: Config, manifest: dict) -> None:
    path = manifest_path(config)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True),
        encoding="utf-8",
    )
    tmp.replace(path)
