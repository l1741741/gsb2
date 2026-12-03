"""Deterministic fixture generator: short sine and short-noise samples.

The generated bank is deliberately small but exercises every renderer rule:

* two velocity layers per recorded pitch (soft 1..50, hard 65..127) leaving a
  deliberate 51..64 gap so the nearest-layer fallback is exercised, plus the
  hard-layer entry boundary at velocity 65;
* recorded press pitches 60 and 62 only, with a +/-1 semitone substitution
  limit so pitch 61 is reachable by shifting while pitch 64 is rejected;
* stereo release (key-up) noise samples at pitch 60, mono press samples, so
  channel upmixing is exercised;
* an event table covering two velocity layers, same-pitch overlap with
  independent note-offs, a release tail, pitch substitution, a boundary
  velocity, a voice steal, a stale note-off for the stolen voice, an
  out-of-range pitch, and duplicate/unknown ids.
"""

from __future__ import annotations

import csv
import json
import math
import os
import random

from .wavio import write_wav

SAMPLE_RATE = 48000
SEED = 20261203


def midi_freq(pitch: int) -> float:
    return 440.0 * (2.0 ** ((pitch - 69) / 12.0))


def _envelope(index: int, length: int, attack: int, release: int) -> float:
    if index < attack:
        return index / max(attack, 1)
    if index > length - release:
        return max(0.0, (length - index) / max(release, 1))
    return 1.0


def make_press_sample(
    pitch: int, velocity_layer: str, sample_rate: int = SAMPLE_RATE
) -> list[list[float]]:
    """A short sine body with a layer-dependent attack click and level."""
    length = int(sample_rate * (0.35 if velocity_layer == "hard" else 0.28))
    attack = 40 if velocity_layer == "hard" else 220
    release = int(sample_rate * 0.03)
    base_level = 0.55 if velocity_layer == "hard" else 0.25
    freq = midi_freq(pitch)
    rng = random.Random(SEED + pitch * 7 + (1 if velocity_layer == "hard" else 0))

    data = [0.0] * length
    for i in range(length):
        env = _envelope(i, length, attack, release)
        # A hard layer starts with a short noisy attack transient.
        click = 0.0
        if velocity_layer == "hard" and i < 60:
            click = 0.25 * (rng.random() * 2.0 - 1.0) * (1.0 - i / 60.0)
        data[i] = base_level * env * math.sin(2.0 * math.pi * freq * i / sample_rate) + click
    return [data]  # mono


def make_release_sample(sample_rate: int = SAMPLE_RATE) -> list[list[float]]:
    """A short decaying stereo noise burst: the key-up sound."""
    length = int(sample_rate * 0.12)
    attack = 8
    rng = random.Random(SEED ^ 0x5EE)
    left, right = [0.0] * length, [0.0] * length
    for i in range(length):
        env = _envelope(i, length, attack, length - attack)
        # Slightly different decorrelation per channel keeps it stereo.
        left[i] = 0.3 * env * (rng.random() * 2.0 - 1.0)
        right[i] = 0.3 * env * (rng.random() * 2.0 - 1.0)
    return [left, right]


def build_manifest() -> dict:
    samples = []

    def add(path: str, purpose: str, pitch: int, vel_min: int, vel_max: int) -> None:
        samples.append(
            {
                "path": path,
                "purpose": purpose,
                "pitch": pitch,
                "vel_min": vel_min,
                "vel_max": vel_max,
            }
        )

    for pitch in (60, 62):
        # Soft layer ends at 50 (not 64) on purpose: velocity 60 then falls in
        # the gap between layers and exercises the nearest-layer fallback.
        add(f"samples/press_{p0(pitch)}_soft.wav", "press", pitch, 1, 50)
        add(f"samples/press_{p0(pitch)}_hard.wav", "press", pitch, 65, 127)
    add("samples/release_60.wav", "release", 60, 1, 127)

    return {
        "sample_rate": SAMPLE_RATE,
        "max_pitch_shift_semitones": 1,
        "release_fade_ms": 8,
        "end_fade_ms": 5,
        "peak_limit": 0.99,
        "on_peak_overflow": "clip",
        "max_voices": 3,
        "samples": samples,
    }


def p0(pitch: int) -> str:
    return f"{pitch:03d}"


def build_events() -> list[dict]:
    """The check table required by the task (times in sample frames)."""
    sr = SAMPLE_RATE
    return [
        # --- two velocity layers and the 64/65 boundary --------------------
        {"time": 0, "type": "note_on", "id": "soft60", "pitch": 60, "velocity": 40},
        {"time": int(0.20 * sr), "type": "note_off", "id": "soft60", "pitch": 60, "velocity": ""},
        {"time": int(0.30 * sr), "type": "note_on", "id": "boundary65", "pitch": 60, "velocity": 65},
        {"time": int(0.45 * sr), "type": "note_off", "id": "boundary65", "pitch": 60, "velocity": ""},
        # --- velocity 60 sits in the 51..64 gap: nearest-layer fallback ----
        {"time": int(0.55 * sr), "type": "note_on", "id": "gapVelocity60", "pitch": 60, "velocity": 60},
        {"time": int(0.70 * sr), "type": "note_off", "id": "gapVelocity60", "pitch": 60, "velocity": ""},
        # --- hard layer at the top of its range ----------------------------
        {"time": int(0.80 * sr), "type": "note_on", "id": "hard127", "pitch": 60, "velocity": 127},
        {"time": int(0.90 * sr), "type": "note_off", "id": "hard127", "pitch": 60, "velocity": ""},
        # --- same-pitch overlap: releasing one must not stop the other ----
        {"time": int(1.00 * sr), "type": "note_on", "id": "overlapA", "pitch": 60, "velocity": 90},
        {"time": int(1.10 * sr), "type": "note_on", "id": "overlapB", "pitch": 60, "velocity": 90},
        {"time": int(1.25 * sr), "type": "note_off", "id": "overlapA", "pitch": 60, "velocity": ""},
        # release tail is audible here while overlapB keeps sounding
        {"time": int(1.55 * sr), "type": "note_off", "id": "overlapB", "pitch": 60, "velocity": ""},
        # --- pitch substitution: 61 -> nearest recorded 60 (+1 st) --------
        {"time": int(1.75 * sr), "type": "note_on", "id": "shift61", "pitch": 61, "velocity": 70},
        {"time": int(1.95 * sr), "type": "note_off", "id": "shift61", "pitch": 61, "velocity": ""},
        # --- substitution beyond the +/-1 limit: must be reported ---------
        {"time": int(2.05 * sr), "type": "note_on", "id": "tooFar64", "pitch": 64, "velocity": 70},
        {"time": int(2.15 * sr), "type": "note_off", "id": "tooFar64", "pitch": 64, "velocity": ""},
        # --- voice stealing: four overlapping with max_voices=3 -----------
        {"time": int(2.30 * sr), "type": "note_on", "id": "hold1", "pitch": 60, "velocity": 80},
        {"time": int(2.35 * sr), "type": "note_on", "id": "hold2", "pitch": 62, "velocity": 80},
        {"time": int(2.40 * sr), "type": "note_on", "id": "hold3", "pitch": 60, "velocity": 80},
        {"time": int(2.45 * sr), "type": "note_on", "id": "hold4", "pitch": 60, "velocity": 80},
        # hold1 is the oldest active voice and must be evicted for hold4
        {"time": int(2.60 * sr), "type": "note_off", "id": "hold1", "pitch": 60, "velocity": ""},
        {"time": int(2.70 * sr), "type": "note_off", "id": "hold2", "pitch": 62, "velocity": ""},
        {"time": int(2.80 * sr), "type": "note_off", "id": "hold3", "pitch": 60, "velocity": ""},
        {"time": int(2.90 * sr), "type": "note_off", "id": "hold4", "pitch": 60, "velocity": ""},
        # --- duplicate and unknown ids are ignored, not crashed on --------
        {"time": int(3.05 * sr), "type": "note_on", "id": "dup", "pitch": 60, "velocity": 70},
        {"time": int(3.10 * sr), "type": "note_on", "id": "dup", "pitch": 60, "velocity": 70},
        {"time": int(3.20 * sr), "type": "note_off", "id": "ghost", "pitch": 60, "velocity": ""},
        {"time": int(3.30 * sr), "type": "note_off", "id": "dup", "pitch": 60, "velocity": ""},
    ]


def write_fixture(out_dir: str) -> dict:
    """Generate samples + manifest + event CSV under ``out_dir``."""
    samples_dir = os.path.join(out_dir, "samples")
    os.makedirs(samples_dir, exist_ok=True)

    for pitch in (60, 62):
        write_wav(
            os.path.join(samples_dir, f"press_{p0(pitch)}_soft.wav"),
            SAMPLE_RATE,
            make_press_sample(pitch, "soft"),
        )
        write_wav(
            os.path.join(samples_dir, f"press_{p0(pitch)}_hard.wav"),
            SAMPLE_RATE,
            make_press_sample(pitch, "hard"),
        )
    write_wav(os.path.join(samples_dir, "release_60.wav"), SAMPLE_RATE, make_release_sample())

    manifest = build_manifest()
    manifest_path = os.path.join(out_dir, "manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, indent=2, ensure_ascii=False)
        fh.write("\n")

    events_path = os.path.join(out_dir, "events.csv")
    with open(events_path, "w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(
            fh, fieldnames=["time", "type", "id", "pitch", "velocity"]
        )
        writer.writeheader()
        writer.writerows(build_events())

    return {"manifest": manifest_path, "events": events_path, "root": out_dir}
