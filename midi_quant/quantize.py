"""整拍核心：音符解析、吸附量化、时长处理、重叠与踏板诊断。"""

from __future__ import annotations

from dataclasses import dataclass, field

from .grid import SwingGrid, TempoMap
from .midi_io import (
    CC, NOTE_OFF, NOTE_ON, ChannelEvent, MidiFile, Track,
)

PEDAL_CC = 64
PEDAL_THRESHOLD = 64
EXPRESSION_CC = 11
VOLUME_CC = 7


@dataclass
class Note:
    track_index: int
    channel: int
    pitch: int
    on_event: ChannelEvent
    off_event: ChannelEvent          # 可能是 NOTE_OFF，也可能是力度 0 的 NOTE_ON
    note_id: int
    # 原始时间在配对时冻结：事件 tick 会被量化改写，不能靠读事件反推原值。
    orig_on: int = 0
    orig_off: int = 0

    def __post_init__(self) -> None:
        self.orig_on = self.on_event.tick
        self.orig_off = self.off_event.tick

    # 原始时间（冻结，量化前后都不变）
    @property
    def old_on(self) -> int:
        return self.orig_on

    @property
    def old_off(self) -> int:
        return self.orig_off

    @property
    def old_length(self) -> int:
        return self.orig_off - self.orig_on

    # 新时间（读事件当前 tick，量化后被改写）
    @property
    def new_on(self) -> int:
        return self.on_event.tick

    @property
    def new_off(self) -> int:
        return self.off_event.tick

    @property
    def new_length(self) -> int:
        return self.off_event.tick - self.on_event.tick


@dataclass
class QuantSettings:
    subdivisions: int = 2
    swing_ratio: float = 0.5
    strength: float = 1.0            # 0..1，0 完全不移动，1 全吸附
    max_distance_ticks: int | None = None
    max_distance_beats: float | None = None
    tie: str = "earlier"             # earlier / later
    off_mode: str = "keep_length"    # keep_length / quantize_off
    min_length_ticks: int = 0
    keep_range_start_tick: int | None = None
    keep_range_end_tick: int | None = None
    selected_tracks: set[int] | None = None
    selected_channels: set[int] | None = None


@dataclass
class NoteReport:
    note: Note
    selected: bool
    moved: bool
    target_tick: int | None
    target_beat: float | None
    grid_cell: int | None
    delta_ticks: int
    within_keep_range: bool
    beyond_max_distance: bool
    is_tie: bool
    tie_resolution: str
    min_length_extended: bool
    overlap_before: list[str] = field(default_factory=list)   # note_id 列表
    overlap_after: list[str] = field(default_factory=list)
    pedal_before: str = ""
    pedal_after: str = ""
    pedal_release_tick: int | None = None


def _is_note_off(event: ChannelEvent) -> bool:
    return event.status_hi == NOTE_OFF or (
        event.status_hi == NOTE_ON and event.data2 == 0)


def parse_notes(midi: MidiFile) -> tuple[list[Note], list[str]]:
    """按 (轨, 声道, 音高) 配对 note-on / note-off，返回音符与告警。

    配对策略为先进先出（FIFO）：MIDI 中同高度多音的标准约定是先开先关，
    这也是键盘连奏/重叠音符在文件里的实际写法；LIFO 会把 on/off 交叉配错。
    每个音符都拿到稳定 note_id，CSV 可逐个与输出 MIDI 对上。
    """
    notes: list[Note] = []
    warnings: list[str] = []
    next_id = 0
    for ti, track in enumerate(midi.tracks):
        open_queue: dict[tuple[int, int], list[ChannelEvent]] = {}
        # 配对必须按时间顺序；内部构造的事件列表不一定已排序。
        # 只用 tick 做稳定排序：同刻度事件保留列表中的原始相对次序，
        # 不能把 order 纳入排序键——不同音符的 order 编号空间并不连续，
        # 会把 tick 较大但 order 较小的事件错误提前。
        chronological = sorted(
            (e for e in track.events if isinstance(e, ChannelEvent)),
            key=lambda e: e.tick)
        for ev in chronological:
            key = (ev.channel, ev.data1)
            if ev.status_hi == NOTE_ON and ev.data2 > 0:
                open_queue.setdefault(key, []).append(ev)
            elif _is_note_off(ev):
                queue = open_queue.get(key)
                if not queue:
                    warnings.append(
                        f"轨 {ti} 声道 {ev.channel} 音高 {ev.data1} 在 tick "
                        f"{ev.tick} 出现无法配对的 note-off，已原样保留")
                    continue
                on_ev = queue.pop(0)  # FIFO：先开先关
                notes.append(Note(ti, ev.channel, ev.data1, on_ev, ev, next_id))
                next_id += 1
        for (ch, pitch), queue in open_queue.items():
            for ev in queue:
                warnings.append(
                    f"轨 {ti} 声道 {ch} 音高 {pitch} tick {ev.tick} 的 note-on "
                    f"缺少 note-off，已原样保留")
    notes.sort(key=lambda n: (n.track_index, n.old_on, n.note_id))
    return notes, warnings


def note_selected(note: Note, settings: QuantSettings) -> bool:
    if settings.selected_tracks is not None and \
            note.track_index not in settings.selected_tracks:
        return False
    if settings.selected_channels is not None and \
            note.channel not in settings.selected_channels:
        return False
    return True


def in_keep_range(tick: int, settings: QuantSettings) -> bool:
    lo = settings.keep_range_start_tick
    hi = settings.keep_range_end_tick
    return (lo is not None and tick >= lo) and \
           (hi is None or tick <= hi)


def _max_distance_ticks(midi: MidiFile, settings: QuantSettings) -> int | None:
    candidates = []
    if settings.max_distance_ticks is not None:
        candidates.append(settings.max_distance_ticks)
    if settings.max_distance_beats is not None:
        candidates.append(round(settings.max_distance_beats * midi.division))
    return min(candidates) if candidates else None


def quantize(midi: MidiFile, settings: QuantSettings
             ) -> tuple[list[NoteReport], list[str], SwingGrid]:
    ppq = midi.division
    max_tick = max(
        (e.tick for tr in midi.tracks for e in tr.events), default=0)
    grid = SwingGrid(ppq, settings.subdivisions, settings.swing_ratio,
                     span_tick=max_tick)
    notes, warnings = parse_notes(midi)
    max_dist = _max_distance_ticks(midi, settings)
    reports: list[NoteReport] = []

    for note in notes:
        selected = note_selected(note, settings)
        kept = in_keep_range(note.old_on, settings)
        target: GridPoint | None = None
        is_tie = False
        beyond = False
        moved = False

        if selected and not kept:
            nearest = grid.nearest(note.old_on, settings.tie)
            target = nearest.chosen
            is_tie = nearest.is_equidistant
            raw_delta = target.tick - note.old_on
            if max_dist is not None and abs(raw_delta) > max_dist:
                beyond = True
            else:
                delta = round(raw_delta * settings.strength)
                if delta:
                    note.on_event.tick += delta
                    if settings.off_mode == "keep_length":
                        note.off_event.tick += delta
                    moved = True

        # 独立修正音尾：对新音头再吸附一次（受同一强度/距离约束）
        if (selected and not kept and settings.off_mode == "quantize_off"
                and not beyond):
            off_nearest = grid.nearest(note.old_off, settings.tie)
            raw = off_nearest.chosen.tick - note.old_off
            if max_dist is None or abs(raw) <= max_dist:
                note.off_event.tick = note.old_off + round(
                    raw * settings.strength)

        # 最短长度：只对参与处理的音生效，优先延长音尾
        extended = False
        if (selected and not kept and settings.min_length_ticks
                and note.new_length < settings.min_length_ticks):
            note.off_event.tick = note.new_on + settings.min_length_ticks
            extended = True

        reports.append(NoteReport(
            note=note,
            selected=selected,
            moved=moved,
            target_tick=target.tick if target else None,
            target_beat=target.beat if target else None,
            grid_cell=target.cell_index if target else None,
            delta_ticks=note.new_on - note.old_on,
            within_keep_range=kept,
            beyond_max_distance=beyond,
            is_tie=is_tie,
            tie_resolution=settings.tie if is_tie else "",
            min_length_extended=extended,
        ))

    _diagnose_overlaps(notes, reports)
    _diagnose_pedals(midi, notes, reports)
    return reports, warnings, grid


def _diagnose_overlaps(notes: list[Note], reports: list[NoteReport]) -> None:
    """同声道同音高的相叠诊断：原始与修正后各做一遍。"""
    groups: dict[tuple[int, int, int], list[Note]] = {}
    for note in notes:
        groups.setdefault(
            (note.track_index, note.channel, note.pitch), []).append(note)

    report_by_id = {r.note.note_id: r for r in reports}
    for group in groups.values():
        ordered = sorted(group, key=lambda n: (n.old_on, n.note_id))
        for a, b in zip(ordered, ordered[1:]):
            # 半开区间判重叠：首尾相接不算叠
            if a.old_off > b.old_on:
                report_by_id[a.note_id].overlap_before.append(f"N{b.note_id}")
                report_by_id[b.note_id].overlap_before.append(f"N{a.note_id}")
        ordered_new = sorted(group, key=lambda n: (n.new_on, n.note_id))
        for a, b in zip(ordered_new, ordered_new[1:]):
            if a.new_off > b.new_on:
                report_by_id[a.note_id].overlap_after.append(f"N{b.note_id}")
                report_by_id[b.note_id].overlap_after.append(f"N{a.note_id}")


def _pedal_releases(midi: MidiFile) -> dict[tuple[int, int], list[int]]:
    """每个 (轨, 声道) 的制音踏板松开时刻（CC64 值 < 64）。"""
    out: dict[tuple[int, int], list[int]] = {}
    for ti, track in enumerate(midi.tracks):
        for ev in track.events:
            if isinstance(ev, ChannelEvent) and ev.status_hi == CC \
                    and ev.data1 == PEDAL_CC and ev.data2 < PEDAL_THRESHOLD:
                out.setdefault((ti, ev.channel), []).append(ev.tick)
    for v in out.values():
        v.sort()
    return out


def _span_relation(on: int, off: int, release: int) -> str:
    """音符区间 [on, off) 与踏板松开时刻的关系。"""
    if release < on:
        return "release-before-on"
    if release >= off:
        return "release-after-off"
    return "crosses-release"      # on <= release < off：音跨过松开时刻


def _diagnose_pedals(midi: MidiFile, notes: list[Note],
                     reports: list[NoteReport]) -> None:
    """对相关音符写明移动前后与最近踏板松开时刻的区间关系。

    相关性判定（满足其一）：
    - 松开点落在音符旧区间 [old_on, old_off) 内（本就跨过松开）；
    - 松开点在音头前不超过一拍（量化可能把音头拉回并穿过松开点）。
    与踏板无关的音符留空，避免报告噪声。关系取值：
    release-before-on / crosses-release / release-after-off。
    踏板事件本身的时间在输出 MIDI 中原样保留，这里只做关系诊断。
    """
    releases = _pedal_releases(midi)
    ppq = midi.division
    report_by_id = {r.note.note_id: r for r in reports}
    for note in notes:
        ticks = releases.get((note.track_index, note.channel))
        if not ticks:
            continue
        relevant = [
            t for t in ticks
            if note.old_on - ppq <= t < note.old_off
        ]
        if not relevant:
            continue
        release = min(relevant, key=lambda t: abs(t - note.old_on))
        r = report_by_id[note.note_id]
        r.pedal_release_tick = release
        r.pedal_before = _span_relation(note.old_on, note.old_off, release)
        r.pedal_after = _span_relation(note.new_on, note.new_off, release)
