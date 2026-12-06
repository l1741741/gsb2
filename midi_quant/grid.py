"""摇摆网格与拍速映射。

网格按“每拍 subdivisions 格、成对分格”构造：
- 每个 beat 内的第 0、2、4… 格保持在整数拍位置（锚点，不被摇摆移动）；
- 每一对分格的中间格（奇数格）按 swing_ratio 偏移，
  swing_ratio=0.5 即等分，>0.5 时奇数格向后拖（swing 感）；
- 锚点与中间格之间用线性刻度插值，吸附目标全部落在整数 tick 上。
"""

from __future__ import annotations

from dataclasses import dataclass

from .midi_io import MidiFile, MetaEvent


@dataclass(frozen=True)
class TimeSignature:
    numerator: int
    denominator: int
    tick: int


class TempoMap:
    """汇总全文件的 set_tempo / time_signature 事件，用于秒与小节位置换算。"""

    def __init__(self, midi: MidiFile):
        tempo_events: list[tuple[int, int]] = []   # (tick, 微秒/拍)
        sig_events: list[TimeSignature] = []
        for track in midi.tracks:
            for ev in track.events:
                if not isinstance(ev, MetaEvent):
                    continue
                if ev.meta_type == 0x51 and len(ev.data) >= 3:
                    tempo_events.append(
                        (ev.tick, int.from_bytes(ev.data[:3], "big")))
                elif ev.meta_type == 0x58 and len(ev.data) >= 2:
                    sig_events.append(TimeSignature(
                        ev.data[0], 2 ** ev.data[1], ev.tick))

        tempo_events.sort(key=lambda x: x[0])
        if not tempo_events:
            tempo_events = [(0, 500_000)]  # 默认 120 BPM
        if tempo_events[0][0] != 0:
            tempo_events.insert(0, (0, 500_000))
        self.tempo_events = tempo_events
        self.ppq = midi.division

        sig_events.sort(key=lambda s: s.tick)
        if not sig_events:
            sig_events = [TimeSignature(4, 4, 0)]
        self.signatures = sig_events
        # 每个拍号段：(起点 tick, 每小节 tick 数)
        self._segments: list[tuple[int, int]] = [
            (s.tick, midi.division * 4 * s.numerator // s.denominator)
            for s in sig_events
        ]

    def tick_to_seconds(self, tick: int) -> float:
        """按拍速事件分段线性换算，可由 CSV 的 tick 列独立复算。"""
        seconds = 0.0
        cur_tick, cur_us = self.tempo_events[0]
        for next_tick, next_us in self.tempo_events[1:]:
            if tick <= next_tick:
                break
            seconds += ((next_tick - cur_tick) * cur_us
                        / 1_000_000.0 / self.ppq)
            cur_tick, cur_us = next_tick, next_us
        seconds += ((tick - cur_tick) * cur_us
                    / 1_000_000.0 / self.ppq)
        return seconds

    def bar_beat_cell(self, tick: int, subdivisions: int
                      ) -> tuple[int, int, int]:
        """返回 (小节, 拍, 格)，均从 1 开始；拍号变化即新小节起点。"""
        seg_idx = 0
        for i, (start, _) in enumerate(self._segments):
            if start <= tick:
                seg_idx = i
            else:
                break
        seg_start, ticks_per_bar = self._segments[seg_idx]
        # 小节号：段前各小节按对应段长度累加（段起点本身对齐小节），
        # 再加上当前段内已经走过的整小节数；编号从 1 开始。
        bar_no = 1
        for i in range(seg_idx):
            prev_start, prev_len = self._segments[i]
            next_start = self._segments[i + 1][0]
            bar_no += (next_start - prev_start) // prev_len
        within_seg = tick - seg_start
        bar_no += within_seg // ticks_per_bar
        in_bar = within_seg % ticks_per_bar
        in_bar = within_seg % ticks_per_bar
        beat = in_bar // self.ppq
        cell = (in_bar % self.ppq) * subdivisions // self.ppq
        return bar_no, beat + 1, cell + 1

    def beat_fraction(self, tick: int) -> float:
        """以四分音符为 1 拍的浮点拍位置，例如 3.5 = 第 4 拍的反拍。"""
        return tick / self.ppq


@dataclass(frozen=True)
class GridPoint:
    tick: int
    beat: float            # 浮点拍（四分音符 = 1）
    cell_index: int        # 全文件统一格序号


@dataclass(frozen=True)
class NearestResult:
    chosen: GridPoint
    lower: GridPoint       # 不大于 tick 的最近落点（可能就是 chosen）
    upper: GridPoint       # 不小于 tick 的最近落点（可能就是 chosen）
    is_equidistant: bool


class SwingGrid:
    """整数 tick 上的摇摆吸附网格。"""

    def __init__(self, ppq: int, subdivisions: int = 2, swing_ratio: float = 0.5,
                 span_tick: int = 0):
        if subdivisions < 2 or subdivisions % 2:
            raise ValueError("subdivisions 必须是 >=2 的偶数（成对分格）")
        if not 0.0 < swing_ratio < 1.0:
            raise ValueError("swing_ratio 必须落在开区间 (0, 1)")
        self.ppq = ppq
        self.subdivisions = subdivisions
        self.swing_ratio = swing_ratio
        # 多预留两拍，保证文件末尾附近的音符也能找到两侧落点
        self.beat_span = max(1, span_tick // ppq + 2)
        self._points = self._build()

    def _anchor(self, beat: int) -> int:
        return beat * self.ppq

    def _offbeat(self, beat: int) -> int:
        """第 beat 拍与第 beat+1 拍之间那一个（被摇摆的）奇数格。"""
        return beat * self.ppq + round(self.ppq * self.swing_ratio)

    def _build(self) -> list[GridPoint]:
        n = self.subdivisions
        half = n // 2
        points: list[GridPoint] = []
        cell = 0
        for beat in range(self.beat_span):
            anchor = self._anchor(beat)
            off = self._offbeat(beat)
            next_anchor = self._anchor(beat + 1)
            for k in range(n):
                if k == 0:
                    tick = anchor
                elif k == half:
                    tick = off
                elif k < half:  # anchor -> off 线性插值
                    tick = anchor + round((off - anchor) * (k / half))
                else:           # off -> next anchor 线性插值
                    tick = off + round(
                        (next_anchor - off) * ((k - half) / half))
                points.append(GridPoint(tick, tick / self.ppq, cell))
                cell += 1
        return points

    @property
    def points(self) -> list[GridPoint]:
        return self._points

    def nearest(self, tick: int, tie: str = "earlier") -> NearestResult:
        """选最近网格点，等距离时按显式规则裁决。

        tie 取值：
        - earlier（默认）/ down：等距取时间靠前的落点；
        - later / up：等距取靠后的落点。
        """
        if tie == "down":
            tie = "earlier"
        elif tie == "up":
            tie = "later"
        if tie not in ("earlier", "later"):
            raise ValueError(f"未知等距规则 {tie!r}")

        pts = self._points
        lo, hi = 0, len(pts) - 1
        while lo < hi:
            mid = (lo + hi) // 2
            if pts[mid].tick < tick:
                lo = mid + 1
            else:
                hi = mid
        upper = pts[lo]
        lower = pts[max(0, lo - 1)]
        is_eq = (upper is not lower
                 and abs(upper.tick - tick) == abs(lower.tick - tick))
        if is_eq:
            chosen = lower if tie == "earlier" else upper
        elif abs(upper.tick - tick) < abs(lower.tick - tick):
            chosen = upper
        else:
            chosen = lower
        return NearestResult(chosen, lower, upper, is_eq)
