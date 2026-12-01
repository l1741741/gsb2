"""Data structures shared across planning, rendering and reporting."""

from __future__ import annotations

from dataclasses import dataclass, field, asdict
from typing import Any


@dataclass
class Cue:
    """A single prompt tone.

    ``time`` is the cue position on the full source timeline (seconds).
    Local positions are derived during planning.
    """

    id: str
    time: float
    frequency: float = 1000.0
    duration: float = 0.05
    gain_db: float = -6.0
    channels: str = "all"  # "all" or zero-based channel indices, e.g. "0,1"

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class CueTask:
    """One row of the teaching team's cue sheet."""

    id: str
    start: float                 # practice interval start, full-timeline seconds
    end: float                   # practice interval end
    pre_pad: float = 0.0         # requested head margin
    post_pad: float = 0.0        # requested tail margin
    cues: list[Cue] = field(default_factory=list)


@dataclass
class Segment:
    """A contiguous run of real source frames inside a rendered track."""

    kind: str                    # always "source"
    local_start_frame: int
    local_end_frame: int         # exclusive
    source_start_frame: int
    source_end_frame: int       # exclusive

    def to_dict(self, sample_rate: int) -> dict[str, Any]:
        from .timecode import frames_to_seconds, frames_to_timecode

        return {
            "kind": self.kind,
            "local_start_frame": self.local_start_frame,
            "local_end_frame": self.local_end_frame,
            "local_start": frames_to_seconds(self.local_start_frame, sample_rate),
            "local_end": frames_to_seconds(self.local_end_frame, sample_rate),
            "local_start_tc": frames_to_timecode(self.local_start_frame, sample_rate),
            "local_end_tc": frames_to_timecode(self.local_end_frame, sample_rate),
            "source_start_frame": self.source_start_frame,
            "source_end_frame": self.source_end_frame,
            "source_start": frames_to_seconds(self.source_start_frame, sample_rate),
            "source_end": frames_to_seconds(self.source_end_frame, sample_rate),
            "source_start_tc": frames_to_timecode(self.source_start_frame, sample_rate),
            "source_end_tc": frames_to_timecode(self.source_end_frame, sample_rate),
        }


@dataclass
class Silence:
    """A padding run that contains no source audio."""

    kind: str                    # always "silence"
    reason: str                  # "head_pad" | "tail_pad" | "boundary_trim"
    local_start_frame: int
    local_end_frame: int         # exclusive

    def to_dict(self, sample_rate: int) -> dict[str, Any]:
        from .timecode import frames_to_seconds, frames_to_timecode

        return {
            "kind": self.kind,
            "reason": self.reason,
            "local_start_frame": self.local_start_frame,
            "local_end_frame": self.local_end_frame,
            "local_start": frames_to_seconds(self.local_start_frame, sample_rate),
            "local_start_tc": frames_to_timecode(self.local_start_frame, sample_rate),
            "local_end": frames_to_seconds(self.local_end_frame, sample_rate),
            "local_end_tc": frames_to_timecode(self.local_end_frame, sample_rate),
        }


@dataclass
class PlannedCue:
    """A cue with its resolved local + global frame positions."""

    id: str
    global_frame: int
    local_frame: int
    frequency: float
    duration_frames: int
    gain_db: float
    channels: str
    inside_source: bool
    warnings: list[str] = field(default_factory=list)

    def to_dict(self, sample_rate: int) -> dict[str, Any]:
        from .timecode import frames_to_seconds, frames_to_timecode

        return {
            "id": self.id,
            "global_frame": self.global_frame,
            "global_time": frames_to_seconds(self.global_frame, sample_rate),
            "global_time_tc": frames_to_timecode(self.global_frame, sample_rate),
            "local_frame": self.local_frame,
            "local_time": frames_to_seconds(self.local_frame, sample_rate),
            "local_time_tc": frames_to_timecode(self.local_frame, sample_rate),
            "frequency_hz": self.frequency,
            "duration_frames": self.duration_frames,
            "gain_db": self.gain_db,
            "channels": self.channels,
            "inside_source": self.inside_source,
            "warnings": list(self.warnings),
        }


@dataclass
class PlannedTask:
    """Fully frame-resolved plan for one output track."""

    task: CueTask
    output_frame_count: int
    global_start_frame: int      # full-timeline frame represented by local frame 0
    parts: list[Any]             # Segment | Silence, in local order
    cues: list[PlannedCue]
    warnings: list[str] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.errors
