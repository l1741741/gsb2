"""Block-streaming offline sampler engine (pure Python, no numpy).

Concurrency model
-----------------
Each note-on creates a :class:`Voice` carrying its own event id. Overlapping
note-ons of the same pitch are therefore independent: a note-off only ever
releases the voice whose id matches, while the overlapping voice keeps playing.
Release (key-up) samples, when present, are triggered exactly once by that
note-off -- the engine dispatches events per block rather than re-reading a
stream, so a release can never re-trigger.

Voice limiting
--------------
A voice holds a polyphony slot while its press body is alive. When
``max_voices`` is set and no slot is free at note-on, the oldest still-active
voice (earliest note-on time, insertion order as tie breaker) is evicted: its
press body receives the configured release fade and it is marked ``stolen``.
A stolen voice's later note-off is ignored and can no longer spawn a release
sample, so no orphan key-up sound survives an evicted voice.
"""

from __future__ import annotations

import math
import os
from dataclasses import dataclass, field

from .manifest import Manifest, NoteEvent
from .resolution import Resolution, resolve
from .wavio import read_wav


# --------------------------------------------------------------------------- #
# Sample bank
# --------------------------------------------------------------------------- #


class SampleBank:
    """Loads and caches decoded WAV samples, verifying the shared rate."""

    def __init__(self, manifest: Manifest):
        self.manifest = manifest
        self._cache: dict[str, dict] = {}

    def get(self, relative_path: str) -> dict:
        full = os.path.join(self.manifest.base_dir, relative_path)
        if full not in self._cache:
            wav = read_wav(full)
            if wav["sample_rate"] != self.manifest.sample_rate:
                raise ValueError(
                    f"sample {relative_path!r} rate {wav['sample_rate']} != "
                    f"manifest rate {self.manifest.sample_rate}"
                )
            self._cache[full] = wav
        return self._cache[full]


# --------------------------------------------------------------------------- #
# Resampled, fade-aware sample reader
# --------------------------------------------------------------------------- #


@dataclass
class SampleReader:
    """Plays one WAV with fixed-ratio resampling and deterministic fades."""

    data: list[list[float]]  # source channels
    ratio: float  # playback speed; 2**(pitch shift / 12)
    end_fade: int  # frames of natural-end fade
    source_channels: int
    start_frame: int  # first output frame this reader may sound at
    position: float = 0.0  # position in source frames
    alive: bool = True
    # Gain bookkeeping so fades never introduce a discontinuity. The gain at
    # any frame is derived from the fade's start frame and initial gain, which
    # keeps the result independent of the processing block size.
    gain: float = 1.0
    fade_target: float = 1.0
    fade_start_frame: int = -1
    fade_length: int = 0
    fade_from_gain: float = 1.0
    end_fade_started: bool = False
    end_fade_at_frame: int = -1  # output frame where the natural fade starts
    natural_end_frame: int = -1  # first frame strictly past the source data
    last_frame: int = -1  # last output frame this reader wrote into

    def __post_init__(self) -> None:
        # Precomputed from the output timeline so the result is identical for
        # every block size: the last ``end_fade`` output frames fade to zero.
        src_len = len(self.data[0])
        if self.ratio > 0.0:
            # First output frame whose source position is at or past the end.
            self.natural_end_frame = self.start_frame + int(
                math.floor((src_len - 1) / self.ratio) + 1
            )
        else:
            self.natural_end_frame = self.start_frame
        fade_len = min(
            self.end_fade,
            max(self.natural_end_frame - self.start_frame, 1),
        )
        self.end_fade_at_frame = self.natural_end_frame - fade_len

    def _start_fade(self, target: float, length: int, at_frame: int) -> None:
        if length <= 0:
            self.gain = target
            self.fade_length = 0
            self.fade_target = target
            return
        self.fade_target = target
        self.fade_from_gain = self.gain
        self.fade_start_frame = at_frame
        self.fade_length = length

    def _gain_at(self, frame_pos: int) -> float:
        if self.fade_length == 0:
            return self.gain
        if frame_pos < self.fade_start_frame:
            return self.fade_from_gain
        progress = (frame_pos - self.fade_start_frame) / self.fade_length
        if progress >= 1.0:
            return self.fade_target
        return self.fade_from_gain + (
            self.fade_target - self.fade_from_gain
        ) * progress

    def release(self, fade_frames: int, at_frame: int) -> None:
        """Note-off / voice-steal fade toward silence.

        An explicit note-off supersedes the automatic natural-end fade: the
        key-up transition is the musically relevant one.
        """
        if self.alive:
            self.end_fade_started = True  # stop the natural fade from (re)arming
            self._start_fade(0.0, fade_frames, at_frame)

    def _interp(self, channel: list[float], index: int) -> float:
        if index >= len(channel) - 1:
            return channel[-1]
        frac = self.position - index
        return channel[index] * (1.0 - frac) + channel[index + 1] * frac

    def render_into(self, out: list[list[float]], start: int, length: int) -> None:
        """Add ``length`` output frames of this reader into ``out`` at start."""
        if not self.alive:
            return

        for offset in range(length):
            frame_pos = start + offset
            if frame_pos < self.start_frame:
                # The trigger lies inside this block but later in it: neither
                # the read head nor the gain timeline may advance yet.
                continue

            # Natural-end fade is pinned to the output timeline, so block size
            # cannot change which frame it begins on or its slope.
            if not self.end_fade_started and frame_pos >= self.end_fade_at_frame:
                self.end_fade_started = True
                self._start_fade(0.0, self.end_fade, self.end_fade_at_frame)

            gain = self._gain_at(frame_pos)
            fade_done = (
                self.fade_length > 0
                and frame_pos >= self.fade_start_frame + self.fade_length
            )
            if fade_done:
                # Emit exactly one closing zero frame (the fade's endpoint),
                # then retire; later blocks must not extend the output.
                gain = 0.0
                self.gain = 0.0
                self.alive = False
                self.last_frame = frame_pos
                return
            self.gain = gain

            # Past the source data there is no signal left. A fade still in
            # progress continues to its endpoint; the fade_done branch above
            # has already handled the frame where the two boundaries coincide.
            if frame_pos >= self.natural_end_frame and not fade_done:
                self.alive = False
                return

            index = int(self.position)
            for ch in range(len(out)):
                if self.source_channels == 1:
                    value = self._interp(self.data[0], index)
                else:
                    src_ch = min(ch, 1)
                    value = self._interp(self.data[src_ch], index)
                out[ch][frame_pos] += value * gain
            self.last_frame = frame_pos
            self.position += self.ratio


# --------------------------------------------------------------------------- #
# Voices
# --------------------------------------------------------------------------- #


@dataclass
class Voice:
    event_id: str
    pitch: int
    velocity: int
    start_frame: int
    sequence: int
    press: SampleReader | None = None
    release_reader: SampleReader | None = None
    state: str = "active"  # active | released | stolen
    release_frame: int | None = None
    steal_frame: int | None = None
    release_resolution: Resolution | None = None
    release_note: str | None = None

    @property
    def holds_slot(self) -> bool:
        # A stolen voice keeps its fading press body for a few frames but no
        # longer occupies a polyphony slot.
        return self.state == "active" and self.press is not None and self.press.alive

    @property
    def finished(self) -> bool:
        # An active voice is kept even after its press body ends naturally: a
        # note-off (and its release sample) may arrive later. Only released or
        # stolen voices can be retired once both readers are done.
        if self.state == "active":
            return False
        press_done = self.press is None or not self.press.alive
        release_done = self.release_reader is None or not self.release_reader.alive
        return press_done and release_done


# --------------------------------------------------------------------------- #
# Engine
# --------------------------------------------------------------------------- #


@dataclass
class _EventReport:
    event: NoteEvent
    status: str
    warnings: list[str] = field(default_factory=list)
    press_resolution: dict | None = None
    release_resolution: dict | None = None
    voice_sequence: int | None = None
    detail: str = ""


class RenderEngine:
    def __init__(self, manifest: Manifest, events: list[NoteEvent], block_size: int = 512):
        self.manifest = manifest
        self.events = events
        self.block_size = block_size
        self.bank = SampleBank(manifest)
        self.voices: list[Voice] = []
        self.finished_voices: list[Voice] = []
        self._by_id: dict[str, Voice] = {}
        self._sequence = 0
        self.event_reports: list[_EventReport] = []
        self.global_warnings: list[str] = []
        self.steals: list[dict] = []
        self.max_observed_voices = 0
        self.channels = manifest.output_channels or 1
        self.peak = 0.0
        self.overflow_frames = 0

    # ------------------------------------------------------------------ #
    # Event dispatch
    # ------------------------------------------------------------------ #

    def _make_reader(self, resolution: Resolution, start_frame: int) -> SampleReader:
        wav = self.bank.get(resolution.layer.path)
        # Without an explicit output layout a stereo sample widens the mix;
        # with one, the finalize step downmixes/upmixes instead.
        if self.manifest.output_channels is None and wav["channels"] == 2:
            self.channels = 2
        return SampleReader(
            data=wav["data"],
            ratio=resolution.playback_ratio,
            end_fade=self.manifest.end_fade,
            source_channels=wav["channels"],
            start_frame=start_frame,
        )

    def _evict_oldest(self, frame: int) -> Voice | None:
        holders = [v for v in self.voices if v.holds_slot]
        if not holders:
            return None
        victim = min(holders, key=lambda v: (v.start_frame, v.sequence))
        victim.press.release(self.manifest.release_fade, frame)
        victim.state = "stolen"
        victim.steal_frame = frame
        # The tombstone stays in _by_id so its later note-off cannot trigger.
        self.steals.append(
            {
                "event_id": victim.event_id,
                "pitch": victim.pitch,
                "note_on_frame": victim.start_frame,
                "stolen_at_frame": frame,
                "fade_frames": self.manifest.release_fade,
            }
        )
        return victim

    def _on_note_on(self, event: NoteEvent) -> _EventReport:
        report = _EventReport(event, status="rendered")
        if event.event_id in self._by_id:
            report.status = "ignored"
            report.warnings.append("duplicate_note_on_id")
            report.detail = (
                f"event id {event.event_id!r} already used at line "
                f"{self._by_id[event.event_id].start_frame}; duplicate ignored"
            )
            return report

        resolution = resolve(
            self.manifest, "press", event.pitch, event.velocity
        )
        report.press_resolution = resolution.as_report()
        if resolution.pitch_status != "ok" or resolution.layer is None:
            report.status = "rejected"
            report.warnings.append(resolution.pitch_status)
            report.detail = resolution.note
            return report
        if resolution.velocity_match == "out_of_range_fallback":
            report.warnings.append("velocity_out_of_range_fallback")

        limit = self.manifest.max_voices
        if limit:
            active_count = sum(1 for v in self.voices if v.holds_slot)
            if active_count >= limit:
                victim = self._evict_oldest(event.time)
                if victim is not None:
                    report.warnings.append("voice_stolen_to_make_room")
                    report.detail = (
                        f"evicted voice {victim.event_id!r} (note-on frame "
                        f"{victim.start_frame}) to honor max_voices={limit}"
                    )
                    active_count -= 1
            self.max_observed_voices = max(
                self.max_observed_voices, active_count + 1
            )

        voice = Voice(
            event_id=event.event_id,
            pitch=event.pitch,
            velocity=event.velocity,
            start_frame=event.time,
            sequence=self._sequence,
            press=self._make_reader(resolution, event.time),
        )
        self._sequence += 1
        self.voices.append(voice)
        self._by_id[event.event_id] = voice
        report.voice_sequence = voice.sequence
        if not report.detail:
            report.detail = resolution.note
        return report

    def _on_note_off(self, event: NoteEvent) -> _EventReport:
        report = _EventReport(event, status="rendered")
        voice = self._by_id.get(event.event_id)

        if voice is None:
            report.status = "ignored"
            report.warnings.append("note_off_without_note_on")
            report.detail = (
                f"note-off id {event.event_id!r} matches no known note-on"
            )
            return report

        if voice.state == "stolen":
            report.status = "ignored"
            report.warnings.append("note_off_for_stolen_voice")
            report.detail = (
                f"voice {event.event_id!r} was evicted at frame "
                f"{voice.steal_frame}; its note-off cannot trigger a release"
            )
            return report

        if voice.state == "released":
            report.status = "ignored"
            report.warnings.append("duplicate_note_off")
            report.detail = f"voice {event.event_id!r} was already released"
            return report

        velocity = event.velocity if event.velocity is not None else voice.velocity
        voice.state = "released"
        voice.release_frame = event.time

        # The press only receives a key-off fade when the note-off precedes
        # its natural end. Events in this block are dispatched before rendering,
        # so a reader can still look alive here while being due to end earlier
        # inside the block; compare against its precomputed end frame instead.
        press = voice.press
        if (
            press is not None
            and press.alive
            and event.time < press.natural_end_frame
        ):
            press.release(self.manifest.release_fade, event.time)
            report.detail = "press body faded out on note-off"
        else:
            report.detail = "press body had already ended before note-off"

        resolution = resolve(
            self.manifest, "release", event.pitch, velocity
        )
        report.release_resolution = resolution.as_report()
        voice.release_resolution = resolution

        if resolution.pitch_status != "ok" or resolution.layer is None:
            report.warnings.append(f"release_unplayed:{resolution.pitch_status}")
            voice.release_note = resolution.note
            return report
        if resolution.velocity_match == "out_of_range_fallback":
            report.warnings.append("release_velocity_out_of_range_fallback")

        # One release trigger per note-off; readers are created here, never
        # re-read from a stream, so continuous block processing cannot repeat it.
        voice.release_reader = self._make_reader(resolution, event.time)
        voice.release_note = resolution.note
        return report

    # ------------------------------------------------------------------ #
    # Rendering
    # ------------------------------------------------------------------ #

    def _resolve_channel_count(self) -> int:
        """Determine the output channel count before allocating the mix."""
        if self.manifest.output_channels is not None:
            return self.manifest.output_channels
        count = 1
        for layer in self.manifest.layers:
            wav = self.bank.get(layer.path)
            count = max(count, wav["channels"])
        return count

    def render(self) -> dict:
        total = self._total_frames()
        self.channels = self._resolve_channel_count()
        mix = [[0.0] * total for _ in range(self.channels)]
        block = self.block_size
        event_index = 0
        written = 0

        for block_start in range(0, total, block):
            block_end = min(block_start + block, total)

            while event_index < len(self.events):
                event = self.events[event_index]
                if event.time >= block_end:
                    break
                if event.kind == "note_on":
                    self.event_reports.append(self._on_note_on(event))
                else:
                    self.event_reports.append(self._on_note_off(event))
                event_index += 1

            length = block_end - block_start
            for voice in self.voices:
                if voice.press is not None and voice.press.alive:
                    voice.press.render_into(mix, block_start, length)
                if voice.release_reader is not None and voice.release_reader.alive:
                    voice.release_reader.render_into(mix, block_start, length)
                if voice.press is not None:
                    written = max(written, voice.press.last_frame + 1)
                if voice.release_reader is not None:
                    written = max(written, voice.release_reader.last_frame + 1)

            holders = sum(1 for v in self.voices if v.holds_slot)
            self.max_observed_voices = max(self.max_observed_voices, holders)

            # Only frames reached by a reader can hold signal; the allocation
            # beyond the current high-water mark is still untouched zeros.
            scan_end = min(block_end, written)
            for frame in range(block_start, scan_end):
                value = max(abs(mix[ch][frame]) for ch in range(self.channels))
                if value > self.peak:
                    self.peak = value
                if value > self.manifest.peak_limit:
                    self.overflow_frames += 1

            for voice in self.voices:
                if voice.finished:
                    self.finished_voices.append(voice)
            self.voices = [v for v in self.voices if not v.finished]

        # Trim to the last frame any reader actually wrote; everything beyond
        # is guaranteed silence rather than a small-but-nonzero fade tail.
        for ch in range(self.channels):
            del mix[ch][written:]

        return self._finalize(mix, total, written)

    def _total_frames(self) -> int:
        last_event = self.events[-1].time
        # Upper bound: the longest sample (resampled) plus fades after the end.
        longest = 0
        for layer in self.manifest.layers:
            wav = self.bank.get(layer.path)
            longest = max(longest, len(wav["data"][0]))
        return last_event + longest + self.manifest.release_fade + self.manifest.end_fade + 1

    def _downmix_or_duplicate(self, mix: list[list[float]]) -> list[list[float]]:
        if self.manifest.output_channels == 1 and len(mix) == 2:
            mono = [
                0.5 * (mix[0][i] + mix[1][i]) for i in range(len(mix[0]))
            ]
            return [mono]
        return mix

    def _finalize(self, mix: list[list[float]], allocated: int, written: int) -> dict:
        mix = self._downmix_or_duplicate(mix)
        # The report must describe the final output layout, which a forced
        # output_channels setting may have changed.
        self.channels = len(mix)
        peak_info = {
            "peak_amplitude": self.peak,
            "peak_limit": self.manifest.peak_limit,
            "overflow_frames": self.overflow_frames,
            "mode": self.manifest.peak_mode,
            "scale_factor": 1.0,
        }

        if self.overflow_frames:
            mode = self.manifest.peak_mode
            if mode == "clip":
                self.global_warnings.append(
                    f"{self.overflow_frames} frame(s) exceeded peak limit and were clipped"
                )
            elif mode == "scale":
                factor = self.manifest.peak_limit / self.peak
                for channel in mix:
                    for i, value in enumerate(channel):
                        channel[i] = value * factor
                peak_info["scale_factor"] = factor
                peak_info["peak_amplitude_after"] = self.peak * factor
                self.global_warnings.append(
                    f"mix scaled by {factor:.6f} to fit peak limit"
                )
            elif mode == "error":
                self.global_warnings.append(
                    f"{self.overflow_frames} frame(s) exceeded peak limit; "
                    "on_peak_overflow=error, WAV not written"
                )
            # "ignore": values pass through untouched (still hard-clamped at
            # int16 conversion time, which the report makes explicit).

        return {
            "mix": mix,
            "sample_rate": self.manifest.sample_rate,
            "channels": len(mix),
            "frames": written,
            "allocated_frames": allocated,
            "peak": peak_info,
            "report": self.build_report(peak_info, written),
        }

    def build_report(self, peak_info: dict, written_frames: int) -> dict:
        voice_records = []
        for report in self.event_reports:
            event = report.event
            if event.kind != "note_on":
                continue
            voice = self._by_id.get(event.event_id)
            record = {
                "event_id": event.event_id,
                "csv_line": event.line,
                "pitch": event.pitch,
                "velocity": event.velocity,
                "note_on_frame": event.time,
                "status": report.status,
                "warnings": report.warnings,
                "press": report.press_resolution,
            }
            if voice is not None:
                record.update(
                    {
                        "voice_state": voice.state,
                        "release_frame": voice.release_frame,
                        "stolen_frame": voice.steal_frame,
                        "release": (
                            voice.release_resolution.as_report()
                            if voice.release_resolution is not None
                            else None
                        ),
                        "release_note": voice.release_note,
                    }
                )
            voice_records.append(record)

        return {
            "sample_rate": self.manifest.sample_rate,
            "output_channels": self.channels,
            "output_frames": written_frames,
            "duration_seconds": written_frames / self.manifest.sample_rate,
            "peak": peak_info,
            "global_warnings": self.global_warnings,
            "voice_steals": self.steals,
            "max_observed_voices": self.max_observed_voices,
            "events": [
                {
                    "csv_line": item.event.line,
                    "time_frame": item.event.time,
                    "type": item.event.kind,
                    "id": item.event.event_id,
                    "pitch": item.event.pitch,
                    "velocity": item.event.velocity,
                    "status": item.status,
                    "warnings": item.warnings,
                    "detail": item.detail,
                    "press_resolution": item.press_resolution,
                    "release_resolution": item.release_resolution,
                }
                for item in self.event_reports
            ],
            "voices": voice_records,
        }
