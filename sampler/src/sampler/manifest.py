"""Manifest, event and configuration data models plus validation.

File formats (all text, relative paths in the manifest resolve against the
manifest's own directory):

* Manifest JSON: sample bank description. Top-level keys:
  - ``sample_rate``: required, shared sample rate of every sample file.
  - ``max_pitch_shift_semitones``: optional, default 0.0. Pitch substitution
    is allowed while |event pitch - recorded pitch| <= this limit.
  - ``release_fade_ms`` / ``end_fade_ms``: optional, default 5 ms. Short
    equal-power-ish fade used on note-off and at every sample's natural end.
  - ``peak_limit``: optional, default 1.0. Mix values outside +/- this are
    reported as over-peak.
  - ``on_peak_overflow``: optional, one of ``clip`` (default), ``scale``,
    ``error``, ``ignore``.
  - ``max_voices``: optional integer. Omit/0 means unlimited.
  - ``output_channels``: optional, 1 or 2. Default follows the samples.
  - ``samples``: list of layer records, see below.

* Event CSV: one event per line, header required, times in integer samples.
  Columns: ``time``, ``type`` (``note_on``/``note_off``), ``id``, ``pitch``,
  ``velocity`` (1..127); ``velocity`` is optional on note-off (defaults to the
  matching note-on velocity).
"""

from __future__ import annotations

import csv
import json
import os
from dataclasses import dataclass, field

VALID_PURPOSES = ("press", "release")
VALID_PEAK_MODES = ("clip", "scale", "error", "ignore")
VELOCITY_MIN, VELOCITY_MAX = 1, 127


class ConfigError(Exception):
    """Raised for malformed manifests, events or render configuration."""


@dataclass(frozen=True)
class SampleLayer:
    """One recorded sample, selectable by purpose / pitch / velocity range."""

    path: str
    purpose: str
    pitch: int
    vel_min: int
    vel_max: int
    index: int  # manifest order, used as a stable tie breaker

    def covers_velocity(self, velocity: int) -> bool:
        return self.vel_min <= velocity <= self.vel_max


@dataclass
class Manifest:
    sample_rate: int
    layers: list[SampleLayer]
    max_pitch_shift: float
    release_fade: int  # in frames
    end_fade: int  # in frames
    peak_limit: float
    peak_mode: str
    max_voices: int  # 0 == unlimited
    output_channels: int | None
    base_dir: str

    def layers_for(self, purpose: str, pitch: int) -> list[SampleLayer]:
        return [
            layer
            for layer in self.layers
            if layer.purpose == purpose and layer.pitch == pitch
        ]


def _ms_to_frames(ms: float, sample_rate: int, key: str) -> int:
    if ms < 0:
        raise ConfigError(f"{key} must be non-negative")
    return int(round(ms * sample_rate / 1000.0))


def load_manifest(path: str) -> Manifest:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
    except (OSError, json.JSONDecodeError) as exc:
        raise ConfigError(f"cannot load manifest {path!r}: {exc}") from exc

    if not isinstance(raw, dict) or not isinstance(raw.get("samples"), list):
        raise ConfigError("manifest must be an object with a 'samples' list")
    if not raw["samples"]:
        raise ConfigError("manifest contains no samples")

    sample_rate = raw.get("sample_rate")
    if not isinstance(sample_rate, int) or sample_rate <= 0:
        raise ConfigError("manifest 'sample_rate' must be a positive integer")

    peak_mode = raw.get("on_peak_overflow", "clip")
    if peak_mode not in VALID_PEAK_MODES:
        raise ConfigError(
            f"on_peak_overflow must be one of {VALID_PEAK_MODES}, got {peak_mode!r}"
        )

    peak_limit = raw.get("peak_limit", 1.0)
    if not isinstance(peak_limit, (int, float)) or peak_limit <= 0:
        raise ConfigError("peak_limit must be a positive number")

    max_voices = int(raw.get("max_voices", 0) or 0)
    if max_voices < 0:
        raise ConfigError("max_voices must be non-negative (0 = unlimited)")

    output_channels = raw.get("output_channels")
    if output_channels is not None and output_channels not in (1, 2):
        raise ConfigError("output_channels must be 1 or 2 when given")

    layers: list[SampleLayer] = []
    for index, item in enumerate(raw["samples"]):
        try:
            layer_path = str(item["path"])
            purpose = str(item["purpose"])
            pitch = int(item["pitch"])
            vel_min = int(item["vel_min"])
            vel_max = int(item["vel_max"])
        except (KeyError, TypeError, ValueError) as exc:
            raise ConfigError(
                f"sample #{index} needs path/purpose/pitch/vel_min/vel_max: {exc}"
            ) from exc
        if purpose not in VALID_PURPOSES:
            raise ConfigError(
                f"sample #{index} purpose must be one of {VALID_PURPOSES}"
            )
        if not (VELOCITY_MIN <= vel_min <= vel_max <= VELOCITY_MAX):
            raise ConfigError(
                f"sample #{index} velocity range invalid: {vel_min}..{vel_max}"
            )
        layers.append(
            SampleLayer(layer_path, purpose, pitch, vel_min, vel_max, index)
        )

    base_dir = os.path.dirname(os.path.abspath(path))
    return Manifest(
        sample_rate=sample_rate,
        layers=layers,
        max_pitch_shift=float(raw.get("max_pitch_shift_semitones", 0.0)),
        release_fade=_ms_to_frames(
            float(raw.get("release_fade_ms", 5.0)), sample_rate, "release_fade_ms"
        ),
        end_fade=_ms_to_frames(
            float(raw.get("end_fade_ms", 5.0)), sample_rate, "end_fade_ms"
        ),
        peak_limit=float(peak_limit),
        peak_mode=peak_mode,
        max_voices=max_voices,
        output_channels=output_channels,
        base_dir=base_dir,
    )


@dataclass(frozen=True)
class NoteEvent:
    time: int  # frames since the start of the performance
    kind: str  # "note_on" or "note_off"
    event_id: str
    pitch: int
    velocity: int | None  # may be None for note-off
    line: int  # 1-based source line in the CSV (header is line 1)


@dataclass
class EventFile:
    events: list[NoteEvent] = field(default_factory=list)


def load_events(path: str) -> list[NoteEvent]:
    try:
        with open(path, "r", encoding="utf-8", newline="") as fh:
            reader = csv.DictReader(fh)
            if reader.fieldnames is None or "time" not in reader.fieldnames:
                raise ConfigError("event CSV needs a header with at least 'time'")
            required = {"time", "type", "id", "pitch"}
            missing = required - set(reader.fieldnames)
            if missing:
                raise ConfigError(f"event CSV missing columns: {sorted(missing)}")

            events: list[NoteEvent] = []
            last_time = 0
            for row_index, row in enumerate(reader, start=2):
                try:
                    time = int(row["time"])
                    kind = str(row["type"]).strip().lower()
                    event_id = str(row["id"]).strip()
                    pitch = int(row["pitch"])
                    vel_raw = (row.get("velocity") or "").strip()
                    velocity = int(vel_raw) if vel_raw else None
                except (TypeError, ValueError) as exc:
                    raise ConfigError(f"event line {row_index} malformed: {exc}") from exc

                if time < 0:
                    raise ConfigError(f"event line {row_index}: negative time")
                if time < last_time:
                    raise ConfigError(
                        f"event line {row_index}: time {time} is earlier than a "
                        f"previous event ({last_time}); events must be ordered"
                    )
                last_time = time
                if kind not in ("note_on", "note_off"):
                    raise ConfigError(
                        f"event line {row_index}: type must be note_on/note_off"
                    )
                if not event_id:
                    raise ConfigError(f"event line {row_index}: empty event id")
                if velocity is not None and not (
                    VELOCITY_MIN <= velocity <= VELOCITY_MAX
                ):
                    raise ConfigError(
                        f"event line {row_index}: velocity {velocity} outside 1..127"
                    )
                events.append(
                    NoteEvent(time, kind, event_id, pitch, velocity, row_index)
                )
    except OSError as exc:
        raise ConfigError(f"cannot load events {path!r}: {exc}") from exc

    if not events:
        raise ConfigError("event CSV contains no events")
    return events
