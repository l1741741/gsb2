"""Streaming true-peak limiter with linked channel groups.

The limiter works block by block and never resamples or delays the file:
every output frame ``n`` is ``input[n] * gain[n]``.  Gain envelopes are
computed from each group's true-peak estimate with a fixed look-ahead, so the
same sample stream produces the same gains regardless of how it was split
into blocks.  Each group has its own envelope; groups never influence one
another.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Sequence

from .config import LimiterConfig
from .dsp import db_to_linear
from .meter import MeterSet
from .wavio import WavInfo, WavWriter, iter_blocks


class GroupGainController:
    """Per-group target/gain envelope with attack look-ahead and release.

    ``d[n] = min(1, safe_limit / peak[n])`` is the gain frame ``n`` needs on
    its own.  The applied target is

        t[n] = min(1, min_{n <= k <= n+L} (d[k] + (k - n) / L))

    so the gain reaches ``d[n]`` exactly at the frame that needs it and may
    fall by at most ``1/L`` per frame.  Two peaks closer than ``L`` frames
    therefore never let the gain pop back up between them.  Release adds a
    slope limit of ``1/R`` per frame on the way back to unity.

    One gain is emitted per frame, in order; the controller is driven by one
    peak value per frame.
    """

    def __init__(self, lookahead: int, release: int, safe_limit: float) -> None:
        if safe_limit <= 0.0:
            raise ValueError("safe_limit must be positive")
        if lookahead < 0 or release < 0:
            raise ValueError("lookahead and release must be >= 0")
        self.lookahead = int(lookahead)
        self.release = int(release)
        self.safe_limit = safe_limit
        self._step = 1.0 / self.lookahead if self.lookahead else 1.0
        self._release_step = 1.0 / self.release if self.release else None
        self._frame = 0  # number of peaks pushed
        self._last_emitted = -1
        self._previous_gain = 1.0
        self._window: list[tuple[float, int]] = []  # monotonic deque of (u, index)
        self._window_head = 0
        self._minimum_gain = 1.0

    def _desired(self, peak: float) -> float:
        if peak <= 0.0:
            return 1.0
        return min(1.0, self.safe_limit / peak)

    def _push(self, desired: float) -> None:
        index = self._frame
        u = desired + index * self._step
        window = self._window
        while len(window) > self._window_head and window[-1][0] >= u:
            window.pop()
        window.append((u, index))
        self._frame += 1

    def _emit_until(self, limit_frame: int) -> list[float]:
        """Emit gains for frames ``last_emitted + 1 .. limit_frame - 1``."""
        gains: list[float] = []
        window = self._window
        head = self._window_head
        while self._last_emitted + 1 < limit_frame:
            n = self._last_emitted + 1
            while head < len(window) and window[head][1] < n:
                head += 1
            if head >= len(window):  # pragma: no cover - defensive
                raise RuntimeError("look-ahead window ran empty")
            target = window[head][0] - n * self._step
            if target > 1.0:
                target = 1.0
            gain = target
            if self._release_step is not None:
                # Release is a slope limit, not an instant recovery: two
                # peaks within the look-ahead cannot make the gain jump back
                # up between them faster than 1/R per frame.
                rise = target - self._previous_gain
                if rise > self._release_step:
                    gain = self._previous_gain + self._release_step
            if gain > 1.0:
                gain = 1.0
            elif gain < 0.0:
                gain = 0.0
            self._previous_gain = gain
            self._last_emitted = n
            if gain < self._minimum_gain:
                self._minimum_gain = gain
            gains.append(gain)
        self._window_head = head
        if head > 4096 and head * 2 > len(window):
            del window[:head]
            self._window_head = 0
        return gains

    def feed(self, peak: float) -> list[float]:
        """Push the peak for the next frame and return any newly fixed gains."""
        self._push(self._desired(peak))
        # A gain for frame n is final once peaks up to n + lookahead are known.
        ready_until = max(0, self._frame - self.lookahead)
        return self._emit_until(ready_until)

    def finish(self, total_frames: int) -> list[float]:
        """Pad the look-ahead with unity growth, then emit the remaining gains."""
        missing = total_frames + self.lookahead - self._frame
        for _ in range(max(0, missing)):
            self._push(1.0)
        return self._emit_until(total_frames)

    @property
    def minimum_gain(self) -> float:
        return self._minimum_gain


@dataclass
class LimiterStats:
    meter_set: MeterSet
    group_min_gain: list[float]
    frames_written: int
    block_frames: int


def process_file(
    info: WavInfo,
    source_path: str,
    dest_path: str,
    config: LimiterConfig,
    groups: Sequence[Sequence[int]],
    block_frames: int,
) -> LimiterStats:
    """Limit ``source_path`` into ``dest_path`` in a single streaming pass.

    ``groups`` is a list of channel-index sequences (zero-based), each channel
    appearing exactly once.  Metering and limiting consume the same blocks,
    which is what makes block size irrelevant to the result.
    """
    if os.path.abspath(source_path) == os.path.abspath(dest_path):
        raise ValueError("input and output must be different files")
    member_of: dict[int, int] = {}
    for gi, members in enumerate(groups):
        for ch in members:
            member_of[ch] = gi

    safe_limit = db_to_linear(config.limit_db - config.guard_db)
    lookahead = max(0, int(round(config.lookahead_ms * info.sample_rate / 1000.0)))
    release = max(0, int(round(config.release_ms * info.sample_rate / 1000.0)))
    controllers = [
        GroupGainController(lookahead, release, safe_limit) for _ in groups
    ]
    meter_set = MeterSet(
        info.total_frames,
        info.sample_rate,
        info.channels,
        groups,
        config.limit_db,
        config.oversample,
        config.half_width,
        int(round(config.merge_gap_ms * info.sample_rate / 1000.0)),
    )

    input_buffers: list[list[float]] = [[] for _ in range(info.channels)]
    gain_buffers: list[list[float]] = [[] for _ in range(len(groups))]
    frames_written = 0

    def drive(records: list[list[tuple[int, float, float]]]) -> None:
        count = min((len(r) for r in records), default=0)
        for i in range(count):
            for gi, members in enumerate(groups):
                peak = max(records[c][i][2] for c in members)
                gain_buffers[gi].extend(controllers[gi].feed(peak))

    def flush(writer: WavWriter, force: bool = False) -> None:
        nonlocal frames_written
        count = min((len(g) for g in gain_buffers), default=0)
        if force:
            # On the final call every gain has been emitted; write whatever
            # remains even if a buffer somehow lags behind.
            count = len(input_buffers[0]) if input_buffers else 0
            if count and any(len(g) < count for g in gain_buffers):
                raise RuntimeError(
                    "a group's gain stream ended before the input stream"
                )
        if count == 0:
            return
        for ch in range(info.channels):
            buffer = input_buffers[ch]
            if len(buffer) < count:  # pragma: no cover - defensive
                raise RuntimeError("input and gain streams fell out of sync")
            gains = gain_buffers[member_of[ch]]
            buffer[:count] = [buffer[i] * gains[i] for i in range(count)]
        out = [input_buffers[ch][:count] for ch in range(info.channels)]
        for ch in range(info.channels):
            del input_buffers[ch][:count]
        for g in range(len(groups)):
            del gain_buffers[g][:count]
        writer.write(out)
        frames_written += count

    writer = WavWriter(dest_path, info)
    try:
        for _start, channels_data in iter_blocks(source_path, block_frames):
            records = meter_set.feed(_start, channels_data)
            for ch in range(info.channels):
                input_buffers[ch].extend(channels_data[ch])
            drive(records)
            flush(writer)

        drive(meter_set.flush_tail())
        for gi in range(len(groups)):
            gain_buffers[gi].extend(controllers[gi].finish(info.total_frames))
        flush(writer, force=True)
    except BaseException:
        writer.abort()
        raise
    writer.close()

    if frames_written != info.total_frames:
        raise RuntimeError(
            "wrote %d frames but the source has %d" % (frames_written, info.total_frames)
        )
    return LimiterStats(
        meter_set=meter_set,
        group_min_gain=[c.minimum_gain for c in controllers],
        frames_written=frames_written,
        block_frames=block_frames,
    )
