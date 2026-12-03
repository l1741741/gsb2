"""Deterministic, explainable layer and pitch-substitution resolution.

Velocity matching rule (applied among the layers recorded at the chosen pitch):

1. Layers whose closed range ``vel_min..vel_max`` covers the event velocity are
   candidates. When several cover it (overlapping layers), the one with the
   highest ``vel_min`` wins; manifest order breaks remaining ties. This makes
   the narrow top layer win on boundary velocities such as 64/65.
2. If no layer covers the velocity, the layer whose nearest range endpoint is
   closest to the velocity is used and the result is flagged
   ``out_of_range_fallback``. On an exact distance tie the lower-velocity layer
   is preferred, then manifest order.

Pitch substitution rule:

* Among all layers of the requested purpose, the nearest recorded pitch is
  used (lower pitch wins a distance tie). The resampling ratio is
  ``2 ** (shift / 12)`` with ``shift = event_pitch - recorded_pitch``.
* When ``|shift|`` exceeds the manifest's ``max_pitch_shift_semitones`` the
  event is flagged ``pitch_shift_exceeded`` and no sample is played.
"""

from __future__ import annotations

from dataclasses import dataclass

from .manifest import Manifest, SampleLayer


@dataclass
class Resolution:
    """The full decision trail for one note-on or release trigger."""

    purpose: str
    event_pitch: int
    event_velocity: int
    layer: SampleLayer | None
    recorded_pitch: int | None
    velocity_match: str  # exact | out_of_range_fallback | no_layer
    velocity_distance: int | None
    pitch_shift_semitones: float | None
    playback_ratio: float | None
    pitch_status: str  # ok | pitch_shift_exceeded | no_layer
    note: str

    def as_report(self) -> dict:
        return {
            "purpose": self.purpose,
            "event_pitch": self.event_pitch,
            "event_velocity": self.event_velocity,
            "recorded_pitch": self.recorded_pitch,
            "sample_path": self.layer.path if self.layer else None,
            "manifest_index": self.layer.index if self.layer else None,
            "velocity_range": (
                [self.layer.vel_min, self.layer.vel_max] if self.layer else None
            ),
            "velocity_match": self.velocity_match,
            "velocity_distance": self.velocity_distance,
            "pitch_shift_semitones": self.pitch_shift_semitones,
            "playback_ratio": self.playback_ratio,
            "pitch_status": self.pitch_status,
            "note": self.note,
        }


def _choose_velocity_layer(
    layers: list[SampleLayer], velocity: int
) -> tuple[SampleLayer | None, str, int | None, str]:
    """Return (layer, match kind, distance to range, human-readable note)."""
    covering = [layer for layer in layers if layer.covers_velocity(velocity)]
    if covering:
        # Highest vel_min (narrowest top layer) wins; manifest order ties.
        chosen = max(covering, key=lambda layer: (layer.vel_min, -layer.index))
        note = (
            f"velocity {velocity} covered by "
            f"{len(covering)} layer(s); chose manifest item {chosen.index} "
            f"({chosen.vel_min}..{chosen.vel_max}, highest vel_min)"
        )
        return chosen, "exact", 0, note

    if not layers:
        return None, "no_layer", None, "no sample layer exists for this purpose"

    def distance(layer: SampleLayer) -> int:
        if velocity < layer.vel_min:
            return layer.vel_min - velocity
        return velocity - layer.vel_max

    # Nearest endpoint; on a tie prefer the lower-velocity layer, then order.
    chosen = min(
        layers,
        key=lambda layer: (
            distance(layer),
            0 if velocity < layer.vel_min else 1,
            layer.index,
        ),
    )
    dist = distance(chosen)
    note = (
        f"velocity {velocity} is outside every layer; nearest is manifest item "
        f"{chosen.index} ({chosen.vel_min}..{chosen.vel_max}), distance {dist}"
    )
    return chosen, "out_of_range_fallback", dist, note


def resolve(
    manifest: Manifest, purpose: str, pitch: int, velocity: int
) -> Resolution:
    """Resolve a trigger to a concrete sample, ratio, or an explained failure."""
    candidates = [layer for layer in manifest.layers if layer.purpose == purpose]
    if not candidates:
        return Resolution(
            purpose, pitch, velocity, None, None, "no_layer", None,
            None, None, "no_layer", f"no {purpose} samples in manifest",
        )

    recorded_pitches = sorted({layer.pitch for layer in candidates})
    # Nearest recorded pitch; lower pitch wins a distance tie.
    recorded_pitch = min(
        recorded_pitches, key=lambda value: (abs(value - pitch), value)
    )
    shift = float(pitch - recorded_pitch)

    at_pitch = [layer for layer in candidates if layer.pitch == recorded_pitch]
    layer, match_kind, distance_value, note = _choose_velocity_layer(
        at_pitch, velocity
    )

    if abs(shift) > manifest.max_pitch_shift + 1e-9:
        limit = manifest.max_pitch_shift
        pitch_note = (
            f"nearest recorded pitch {recorded_pitch} needs a {shift:+.0f} "
            f"semitone shift, exceeding the configured limit of +/-{limit}"
        )
        return Resolution(
            purpose, pitch, velocity, layer, recorded_pitch, match_kind,
            distance_value, shift, None, "pitch_shift_exceeded",
            f"{note}; {pitch_note}",
        )

    ratio = 2.0 ** (shift / 12.0)
    if shift != 0.0:
        note += f"; pitch substituted from {recorded_pitch} (shift {shift:+.0f} st)"
    return Resolution(
        purpose, pitch, velocity, layer, recorded_pitch, match_kind,
        distance_value, shift, ratio, "ok", note,
    )
