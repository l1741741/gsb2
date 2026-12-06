"""前后对照 CSV 报告。

所有计时列同时给出可复算的 MIDI tick、浮点拍（四分音符=1）与秒；
踏板列写明每个音移动前后与踏板松开时刻的区间关系。
"""

from __future__ import annotations

import csv

from .grid import TempoMap
from .quantize import NoteReport, PEDAL_CC

CSV_HEADER = [
    "note_id", "track", "channel", "pitch", "velocity", "selected",
    "old_on_tick", "old_on_beat", "old_on_seconds",
    "old_off_tick", "old_off_beat", "old_off_seconds", "old_length_ticks",
    "new_on_tick", "new_on_beat", "new_on_seconds",
    "new_off_tick", "new_off_beat", "new_off_seconds", "new_length_ticks",
    "delta_ticks", "target_tick", "target_beat", "grid_cell",
    "moved", "within_keep_range", "beyond_max_distance",
    "is_equidistant", "tie_resolution", "min_length_extended",
    "overlap_before", "overlap_after",
    "pedal_cc64_release_tick", "pedal_relation_before", "pedal_relation_after",
]


def _beat(tempo: TempoMap, tick: int) -> str:
    return f"{tempo.beat_fraction(tick):.6f}"


def write_csv(path: str, reports: list[NoteReport], tempo: TempoMap,
              ppq: int) -> None:
    with open(path, "w", newline="", encoding="utf-8") as fh:
        writer = csv.writer(fh)
        writer.writerow(CSV_HEADER)
        for r in sorted(reports, key=lambda x: (
                x.note.track_index, x.note.old_on, x.note.note_id)):
            n = r.note
            row = [
                f"N{n.note_id}", n.track_index, n.channel + 1, n.pitch,
                n.on_event.data2, int(r.selected),
                n.old_on, _beat(tempo, n.old_on),
                f"{tempo.tick_to_seconds(n.old_on):.6f}",
                n.old_off, _beat(tempo, n.old_off),
                f"{tempo.tick_to_seconds(n.old_off):.6f}", n.old_length,
                n.new_on, _beat(tempo, n.new_on),
                f"{tempo.tick_to_seconds(n.new_on):.6f}",
                n.new_off, _beat(tempo, n.new_off),
                f"{tempo.tick_to_seconds(n.new_off):.6f}", n.new_length,
                r.delta_ticks,
                r.target_tick if r.target_tick is not None else "",
                f"{r.target_beat:.6f}" if r.target_beat is not None else "",
                r.grid_cell if r.grid_cell is not None else "",
                int(r.moved), int(r.within_keep_range),
                int(r.beyond_max_distance), int(r.is_tie),
                r.tie_resolution, int(r.min_length_extended),
                "|".join(r.overlap_before), "|".join(r.overlap_after),
                r.pedal_release_tick if r.pedal_release_tick is not None else "",
                r.pedal_before, r.pedal_after,
            ]
            writer.writerow(row)
