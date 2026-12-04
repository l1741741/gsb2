"""Streaming true-peak metering and over-limit interval accumulation."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable, Sequence

from .dsp import design_polyphase, frame_peak, linear_to_db


class ChannelMeter:
    """Streaming true-peak estimator for a single channel.

    Samples are fed in order; ``feed`` returns ``(frame, sample_peak,
    true_peak)`` records for frames that became complete.  The estimator is
    causal and independent of block boundaries: the same sample stream
    produces exactly the same records no matter how it is chunked.  Samples
    beyond either end of the file are treated as silence.
    """

    def __init__(
        self,
        total_frames: int,
        oversample: int,
        half_width: int = 16,
    ) -> None:
        if total_frames < 0:
            raise ValueError("total_frames must be >= 0")
        self.total_frames = total_frames
        self.half_width = half_width
        self.phases = design_polyphase(oversample, half_width)
        self._buffer: list[float] = [0.0] * (2 * half_width)
        self._position = -1  # index of the newest sample seen

    def _records_for(self, window, n: int) -> tuple[int, float, float]:
        sample_abs = abs(window[self.half_width - 1])
        return (n, sample_abs, frame_peak(window, self.phases, self.half_width - 1))

    def feed(self, samples: Sequence[float]) -> list[tuple[int, float, float]]:
        records: list[tuple[int, float, float]] = []
        buf = self._buffer
        half = self.half_width
        total = self.total_frames
        t = self._position
        for value in samples:
            t += 1
            buf.append(value)
            if len(buf) > 2 * half:
                del buf[0]
            n = t - half
            if 0 <= n < total:
                records.append(self._records_for(buf, n))
        self._position = t
        return records

    def finish(self) -> list[tuple[int, float, float]]:
        """Emit the final frames using zero-padded windows.

        Feeding ``k`` additional zeros emits frames up to
        ``position + k - half_width``; choosing ``k`` makes the last emitted
        frame ``total_frames - 1``.  This is a pure function of the number of
        samples already fed, so block boundaries do not affect it.
        """
        remaining = max(
            0, self.total_frames - 1 - self._position + self.half_width
        )
        if remaining == 0:
            return []
        return self.feed([0.0] * remaining)


@dataclass
class Interval:
    start_frame: int
    end_frame: int  # exclusive
    peak_db: float
    peak_frame: int
    max_sample_db: float
    over_frames: int
    sample_only_frames: int = 0
    reconstructed_only_frames: int = 0
    gap_frames: int = 0

    @property
    def kind(self) -> str:
        if self.sample_only_frames and self.reconstructed_only_frames:
            return "mixed"
        if self.sample_only_frames:
            return "sample"
        return "reconstructed"

    def to_dict(self, sample_rate: int) -> dict:
        return {
            "start_frame": self.start_frame,
            "end_frame": self.end_frame,
            "start_seconds": round(self.start_frame / sample_rate, 6),
            "end_seconds": round(self.end_frame / sample_rate, 6),
            "duration_seconds": round(
                (self.end_frame - self.start_frame) / sample_rate, 6
            ),
            "kind": self.kind,
            "peak_dbtp": round(self.peak_db, 4),
            "peak_at_seconds": round(self.peak_frame / sample_rate, 6),
            "max_sample_peak_dbfs": round(self.max_sample_db, 4),
            "over_limit_frames": self.over_frames,
            "sample_over_limit_frames": self.sample_only_frames,
            "reconstructed_over_limit_frames": self.reconstructed_only_frames,
            "merged_gap_frames": self.gap_frames,
        }


class PeakAccumulator:
    """Accumulates peak statistics and over-limit intervals for one signal."""

    def __init__(self, sample_rate: int, limit_db: float, merge_gap_frames: int = 0):
        self.sample_rate = sample_rate
        self.limit_linear = 10.0 ** (limit_db / 20.0)
        self.limit_db = limit_db
        self.merge_gap_frames = max(0, int(merge_gap_frames))
        self.sample_peak = 0.0
        self.sample_peak_frame = -1
        self.true_peak = 0.0
        self.true_peak_frame = -1
        self.sample_over_frames = 0
        self.true_over_frames = 0
        self._open: Interval | None = None
        self._intervals: list[Interval] = []

    def feed(self, frame: int, sample_abs: float, true_abs: float) -> None:
        if sample_abs > self.sample_peak:
            self.sample_peak = sample_abs
            self.sample_peak_frame = frame
        if true_abs > self.true_peak:
            self.true_peak = true_abs
            self.true_peak_frame = frame

        sample_over = sample_abs > self.limit_linear
        true_over = true_abs > self.limit_linear
        if sample_over:
            self.sample_over_frames += 1
        if true_over:
            self.true_over_frames += 1

        cur = self._open
        if true_over:
            if cur is None:
                cur = Interval(
                    start_frame=frame,
                    end_frame=frame + 1,
                    peak_db=linear_to_db(true_abs),
                    peak_frame=frame,
                    max_sample_db=linear_to_db(sample_abs),
                    over_frames=1,
                )
                self._open = cur
            else:
                peak_db = linear_to_db(true_abs)
                if peak_db > cur.peak_db:
                    cur.peak_db = peak_db
                    cur.peak_frame = frame
                sample_db = linear_to_db(sample_abs)
                if sample_db > cur.max_sample_db:
                    cur.max_sample_db = sample_db
                cur.end_frame = frame + 1
                cur.over_frames += 1
            if sample_over:
                cur.sample_only_frames += 1
            else:
                cur.reconstructed_only_frames += 1
        elif cur is not None:
            self._close(frame)

    def _close(self, frame: int) -> None:
        # ``frame`` is the first frame at or after the interval that is back
        # under the limit; the interval itself already ends just before it.
        interval = self._open
        assert interval is not None
        self._open = None
        previous = self._intervals[-1] if self._intervals else None
        if (
            previous is not None
            and self.merge_gap_frames > 0
            and interval.start_frame - previous.end_frame <= self.merge_gap_frames
        ):
            gap = interval.start_frame - previous.end_frame
            previous.end_frame = interval.end_frame
            previous.over_frames += interval.over_frames
            previous.gap_frames += gap
            previous.sample_only_frames += interval.sample_only_frames
            previous.reconstructed_only_frames += interval.reconstructed_only_frames
            if interval.peak_db > previous.peak_db:
                previous.peak_db = interval.peak_db
                previous.peak_frame = interval.peak_frame
            previous.max_sample_db = max(
                previous.max_sample_db, interval.max_sample_db
            )
        else:
            self._intervals.append(interval)

    def finish(self, total_frames: int) -> None:
        if self._open is not None:
            interval = self._open
            self._open = None
            interval.end_frame = min(total_frames, interval.end_frame)
            self._intervals.append(interval)

    @property
    def intervals(self) -> list[Interval]:
        return list(self._intervals)

    def summary(self) -> dict:
        sample_exceeds = self.sample_peak > self.limit_linear
        true_exceeds = self.true_peak > self.limit_linear
        return {
            "limit_dbfs": round(self.limit_db, 4),
            "max_sample_peak_dbfs": round(linear_to_db(self.sample_peak), 4),
            "max_true_peak_dbtp": round(linear_to_db(self.true_peak), 4),
            "max_sample_peak_frame": self.sample_peak_frame,
            "max_true_peak_frame": self.true_peak_frame,
            "sample_peak_exceeded": sample_exceeds,
            "true_peak_exceeded": true_exceeds,
            # Stored samples all pass, yet the reconstructed waveform clips.
            "intersample_only_exceeded": true_exceeds and not sample_exceeds,
            "frames_sample_over_limit": self.sample_over_frames,
            "frames_true_peak_over_limit": self.true_over_frames,
            "over_limit_interval_count": len(self._intervals),
        }

    def to_dict(self) -> dict:
        return {
            **self.summary(),
            "intervals": [i.to_dict(self.sample_rate) for i in self._intervals],
        }


class MeterSet:
    """Meters every channel plus one linked-group envelope per group."""

    def __init__(
        self,
        total_frames: int,
        sample_rate: int,
        channel_count: int,
        groups: Sequence[Sequence[int]],
        limit_db: float,
        oversample: int,
        half_width: int,
        merge_gap_frames: int = 0,
    ) -> None:
        self.total_frames = total_frames
        self.channel_count = channel_count
        self.groups = [tuple(g) for g in groups]
        self.channel_meters = [
            ChannelMeter(total_frames, oversample, half_width)
            for _ in range(channel_count)
        ]
        self.channel_accs = [
            PeakAccumulator(sample_rate, limit_db, merge_gap_frames)
            for _ in range(channel_count)
        ]
        self.group_accs = [
            PeakAccumulator(sample_rate, limit_db, merge_gap_frames)
            for _ in self.groups
        ]
        self._tail: list[list[tuple[int, float, float]]] | None = None

    def feed(
        self, start: int, channels_data: Sequence[Sequence[float]]
    ) -> list[list[tuple[int, float, float]]]:
        # ``start`` is accepted for symmetry with the block iterator; the
        # meters track absolute frame indices themselves so block boundaries
        # cannot affect the result.
        records = [
            meter.feed(channels_data[c])
            for c, meter in enumerate(self.channel_meters)
        ]
        self._consume(records)
        return records

    def _consume(self, records: list[list[tuple[int, float, float]]]) -> None:
        count = len(records[0]) if records else 0
        for i in range(count):
            frame = records[0][i][0]
            sample_peaks = [records[c][i][1] for c in range(self.channel_count)]
            true_peaks = [records[c][i][2] for c in range(self.channel_count)]
            for c in range(self.channel_count):
                self.channel_accs[c].feed(frame, sample_peaks[c], true_peaks[c])
            for gi, members in enumerate(self.groups):
                self.group_accs[gi].feed(
                    frame,
                    max(sample_peaks[c] for c in members),
                    max(true_peaks[c] for c in members),
                )

    def flush_tail(self) -> list[list[tuple[int, float, float]]]:
        """Meter the final frames once; return the tail records.

        Callers that also need the tail peaks (the limiter does) must use this
        method and drive their gain controllers from the returned records.
        Calling ``finish`` afterwards is idempotent.
        """
        if self._tail is None:
            self._tail = [meter.finish() for meter in self.channel_meters]
            self._consume(self._tail)
            for acc in self.channel_accs:
                acc.finish(self.total_frames)
            for acc in self.group_accs:
                acc.finish(self.total_frames)
        return self._tail

    def finish(self) -> None:
        self.flush_tail()


def analyse_blocks(
    blocks: Iterable[tuple[int, Sequence[Sequence[float]]]],
    total_frames: int,
    sample_rate: int,
    channel_count: int,
    groups: Sequence[Sequence[int]],
    limit_db: float,
    oversample: int = 8,
    half_width: int = 16,
    merge_gap_frames: int = 0,
) -> MeterSet:
    """Meter a whole block stream, returning channel and group accumulators."""
    meter_set = MeterSet(
        total_frames,
        sample_rate,
        channel_count,
        groups,
        limit_db,
        oversample,
        half_width,
        merge_gap_frames,
    )
    for start, channels_data in blocks:
        meter_set.feed(start, channels_data)
    meter_set.finish()
    return meter_set
