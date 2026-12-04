"""Deterministic local validation samples.

Everything here is generated from closed-form signals -- no external assets and
no randomness -- so the same bytes are produced on every run.  ``generate_samples``
writes the WAV files plus a manifest that explains what each file demonstrates.
"""

from __future__ import annotations

import json
import math
import os

from .wavio import write_wav

SAMPLE_RATE = 48000
DURATION = 2.0  # seconds


def _tone(frames: int, freq: float, amplitude: float, phase: float, sample_rate: int):
    return [
        amplitude * math.cos(2.0 * math.pi * freq * n / sample_rate + phase)
        for n in range(frames)
    ]


def intersample_only(
    frames: int,
    sample_rate: int = SAMPLE_RATE,
    amplitude: float = 0.6,
) -> list[float]:
    """A quarter-rate tone whose stored samples stay far below full scale.

    At exactly a quarter of the sample rate and a 45 degree phase, the stored
    samples all land at ``+-A * sqrt(2) / 2`` while the continuous waveform
    still reaches ``+-A`` every half cycle.  With ``A = 0.6`` the sample peak
    is about -7.4 dBFS and the true peak is about -4.4 dBTP, so a -6 dBFS
    limit is crossed only between samples.
    """
    return _tone(frames, sample_rate / 4.0, amplitude, math.pi / 4.0, sample_rate)


def _phase_aligned_tone(frames: int, freq: float, amplitude: float, sample_rate: int):
    """Tone whose sample peaks equal the sweep envelope exactly (phase 0)."""
    return _tone(frames, freq, amplitude, 0.0, sample_rate)


def music_like_bed(frames: int, sample_rate: int, level_linear: float,
                   freq_scale: float = 1.0) -> list[float]:
    """A few summed partials at a low level; no inter-sample overshoot."""
    partials = ((1.0, 1.0), (2.0 / 3.0, 0.6), (1.0 / 3.0, 0.35))
    base = 220.0 * freq_scale
    out = [0.0] * frames
    for ratio, gain in partials:
        out = [
            v + level_linear * gain * math.cos(2.0 * math.pi * base * ratio * n / sample_rate)
            for n, v in enumerate(out)
        ]
    return out


def linked_group_scene(frames: int, sample_rate: int):
    """Eight channels split into five groups with one group needing gain.

    Only the front group (channels 0 and 1) contains an over-limit event: a
    burst at a quarter of the sample rate.  Channel 1 is 12 dB quieter than
    channel 0, yet because the two are linked it must receive exactly the same
    gain.  All other groups are safe beds and must be left untouched.
    """
    event_start = int(round(0.8 * sample_rate))
    burst_frames = int(round(0.06 * sample_rate))
    quiet = 10.0 ** (-34.0 / 20.0)

    channels = [
        music_like_bed(frames, sample_rate, quiet, 1.0),
        music_like_bed(frames, sample_rate, quiet * 0.8, 1.1),
        music_like_bed(frames, sample_rate, quiet * 0.9, 0.7),
        music_like_bed(frames, sample_rate, quiet * 0.7, 2.0),
        music_like_bed(frames, sample_rate, quiet * 0.6, 0.0),
        music_like_bed(frames, sample_rate, quiet * 0.5, 1.4),
        music_like_bed(frames, sample_rate, quiet * 0.6, 2.3),
        music_like_bed(frames, sample_rate, quiet * 0.5, 0.9),
    ]

    # Front group event: inter-sample over-limit burst, stored samples lower.
    burst = intersample_only(burst_frames, sample_rate, amplitude=0.6)
    for i, value in enumerate(burst):
        n = event_start + i
        if n < frames:
            channels[0][n] += value
            channels[1][n] += value * 0.25  # same shape, 12 dB quieter

    return channels, event_start, burst_frames


def clipped_24bit(frames: int, sample_rate: int):
    """Stereo 24-bit material with hard-clipped (sample-level) peaks."""
    left = _tone(frames, 440.0, 1.25, 0.0, sample_rate)
    right = _tone(frames, 660.0, 1.15, 0.8, sample_rate)
    return [
        [max(-1.0, min(1.0, v)) for v in left],
        [max(-1.0, min(1.0, v)) for v in right],
    ]


def generate_samples(outdir: str) -> list[dict]:
    os.makedirs(outdir, exist_ok=True)
    frames48 = int(DURATION * SAMPLE_RATE)
    frames441 = int(DURATION * 44100)
    manifest: list[dict] = []

    def emit(name: str, channels, sample_rate: int, width: int, description: str,
             expectations: dict) -> None:
        path = os.path.join(outdir, name)
        write_wav(path, channels, sample_rate, width)
        manifest.append(
            {
                "file": name,
                "sample_rate": sample_rate,
                "channels": len(channels),
                "bit_depth": width * 8,
                "frames": len(channels[0]),
                "description": description,
                "expectations": expectations,
            }
        )

    isp = intersample_only(frames48)
    emit(
        "intersample_only_48k_16bit.wav",
        [isp],
        SAMPLE_RATE,
        2,
        "Mono 12 kHz quarter-rate tone, amplitude 0.6, phase 45 degrees. "
        "Stored samples peak near -7.4 dBFS while the reconstructed waveform "
        "reaches about -4.4 dBTP: with an -6 dBFS limit the file is over "
        "limit only between samples.",
        {
            "limit_db_recommended": -6.0,
            "sample_peak_below_limit": True,
            "true_peak_above_limit": True,
            "intersample_only": True,
        },
    )

    group_scene, event_start, burst_frames = linked_group_scene(frames48, SAMPLE_RATE)
    emit(
        "linked_groups_48k_16bit.wav",
        group_scene,
        SAMPLE_RATE,
        2,
        "Eight channels. Suggested groups: front=[0,1], rear=[2,3], "
        "center=[4], sub=[5], sides=[6,7]. Around %.3f s only the front "
        "group crosses -6 dBFS (between samples); channel 1 is 12 dB "
        "quieter than channel 0 but is linked, so both get the same gain. "
        "Every other group must be left untouched."
        % (event_start / SAMPLE_RATE),
        {
            "limit_db_recommended": -6.0,
            "event_frame": event_start,
            "event_seconds": round(event_start / SAMPLE_RATE, 4),
            "event_frames": burst_frames,
            "groups_needing_attenuation": ["front"],
            "groups_untouched": ["rear", "center", "sub", "sides"],
            "linked_pair": [0, 1],
        },
    )

    emit(
        "clipped_24bit_44k1.wav",
        clipped_24bit(frames441, 44100),
        44100,
        3,
        "Stereo 44.1 kHz 24-bit with sample-level clipping at 0 dBFS; with a "
        "-1 dBFS limit both channels exceed the limit and must be attenuated.",
        {
            "limit_db_recommended": -1.0,
            "sample_peak_above_limit": True,
            "bit_depth": 24,
            "sample_rate": 44100,
        },
    )

    emit(
        "intersample_only_44k1_24bit.wav",
        [intersample_only(frames441, 44100)],
        44100,
        3,
        "Mono 44.1 kHz 24-bit quarter-rate tone with inter-sample overshoot; "
        "same construction as the 48 kHz version.",
        {
            "limit_db_recommended": -6.0,
            "sample_peak_below_limit": True,
            "true_peak_above_limit": True,
            "intersample_only": True,
        },
    )

    manifest_path = os.path.join(outdir, "manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as handle:
        json.dump(
            {
                "note": "44.1 kHz and 48 kHz, 16-bit and 24-bit variants included",
                "files": manifest,
            },
            handle,
            indent=2,
        )
        handle.write("\n")
    return manifest
