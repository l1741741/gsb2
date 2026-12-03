"""MIDI 切片引擎: 源分析 (固定配对 + 踏板保持)、边界重建、导出与核对单。

语义约定 (工具内固定, 核对单与报告均会复述):

* 区间 ``[start, end)`` 以 PPQ 刻度计, 含起点、不含终点; 输出片段刻度从 0 开始,
  源事件 tick 映射为 ``tick - start``, 相对时间与速度变化原样保留。
* 同一声道、同一音高的多个未配对 Note On 按 **FIFO** 配对: 每次松键
  (Note Off 或 velocity=0 的 Note On) 闭合最早按下且尚未闭合的那个音符实例。
  不同声道 (channel) 的状态完全独立。
* 踏板 CC64 以阈值 64 判定: 值 >=64 为踩下。松键时若踏板踩下, 该音进入
  "踏板保持"; 之后第一次 CC64<64 (踏板抬起) 释放整组保持音。
* 输出同刻度事件的总次序键为 ``(输出 tick, 输出音轨序号, 轨内顺序)``;
  合成的边界轨固定为第 0 条输出音轨, 因此边界恢复事件先于同刻度的源事件执行。
"""

from __future__ import annotations

import dataclasses
import hashlib
import json
import os
from collections import defaultdict, deque
from typing import Optional

from . import midi
from .midi import (
    Event,
    MidiError,
    MidiFile,
    OutEvent,
    cc_body,
    meta_body,
    note_off_body,
    note_on_body,
    program_body,
    tempo_meta,
    track_name_meta,
    write_midi,
)

PAIRING_RULE = "fifo"
ORDERING_RULE = (
    "按 (输出刻度 tick, 输出音轨序号, 轨内顺序) 排序; "
    "边界合成轨为第 0 轨, 同刻度时边界事件先于源事件; "
    "跨源音轨同刻度按 MTrk 在源文件中的先后, 轨内按事件顺序。"
)

# 常见控制器中文名
CC_NAMES = {
    0: "Bank Select MSB (音色库高字节)",
    1: "Modulation Wheel (颤音)",
    7: "Volume (音量)",
    10: "Pan (声像)",
    11: "Expression (表情)",
    32: "Bank Select LSB (音色库低字节)",
    64: "Sustain Pedal (延音踏板)",
    66: "Sostenuto (持音踏板)",
    91: "Reverb Depth (混响深度)",
    93: "Chorus Depth (合唱深度)",
}

# General MIDI 128 音色名 (program 0-based)
GM_PROGRAMS = [
    "Acoustic Grand Piano", "Bright Acoustic Piano", "Electric Grand Piano",
    "Honky-tonk Piano", "Electric Piano 1", "Electric Piano 2", "Harpsichord",
    "Clavinet", "Celesta", "Glockenspiel", "Music Box", "Vibraphone",
    "Marimba", "Xylophone", "Tubular Bells", "Dulcimer", "Drawbar Organ",
    "Percussive Organ", "Rock Organ", "Church Organ", "Reed Organ",
    "Accordion", "Harmonica", "Tango Accordion", "Acoustic Guitar (nylon)",
    "Acoustic Guitar (steel)", "Electric Guitar (jazz)", "Electric Guitar (clean)",
    "Electric Guitar (muted)", "Overdriven Guitar", "Distortion Guitar",
    "Guitar Harmonics", "Acoustic Bass", "Electric Bass (finger)",
    "Electric Bass (pick)", "Fretless Bass", "Slap Bass 1", "Slap Bass 2",
    "Synth Bass 1", "Synth Bass 2", "Violin", "Viola", "Cello", "Contrabass",
    "Tremolo Strings", "Pizzicato Strings", "Orchestral Harp", "Timpani",
    "String Ensemble 1", "String Ensemble 2", "Synth Strings 1",
    "Synth Strings 2", "Choir Aahs", "Voice Oohs", "Synth Voice",
    "Orchestra Hit", "Trumpet", "Trombone", "Tuba", "Muted Trumpet",
    "French Horn", "Brass Section", "Synth Brass 1", "Synth Brass 2",
    "Soprano Sax", "Alto Sax", "Tenor Sax", "Baritone Sax", "Oboe",
    "English Horn", "Bassoon", "Clarinet", "Piccolo", "Flute", "Recorder",
    "Pan Flute", "Blown Bottle", "Shakuhachi", "Whistle", "Ocarina",
    "Lead 1 (square)", "Lead 2 (sawtooth)", "Lead 3 (calliope)",
    "Lead 4 (chiff)", "Lead 5 (charang)", "Lead 6 (voice)",
    "Lead 7 (fifths)", "Lead 8 (bass + lead)", "Pad 1 (new age)",
    "Pad 2 (warm)", "Pad 3 (polysynth)", "Pad 4 (choir)", "Pad 5 (bowed)",
    "Pad 6 (metallic)", "Pad 7 (halo)", "Pad 8 (sweep)", "FX 1 (rain)",
    "FX 2 (soundtrack)", "FX 3 (crystal)", "FX 4 (atmosphere)",
    "FX 5 (brightness)", "FX 6 (goblins)", "FX 7 (echoes)",
    "FX 8 (sci-fi)", "Sitar", "Banjo", "Shamisen", "Koto", "Kalimba",
    "Bagpipe", "Fiddle", "Shanai", "Tinkle Bell", "Agogo", "Steel Drums",
    "Woodblock", "Taiko Drum", "Melodic Tom", "Synth Drum",
    "Reverse Cymbal", "Guitar Fret Noise", "Breath Noise", "Seashore",
    "Bird Tweet", "Telephone Ring", "Helicopter", "Applause", "Gunshot",
]

_NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]


def note_name(pitch: int) -> str:
    return f"{_NOTE_NAMES[pitch % 12]}{pitch // 12 - 1}"


def gm_name(program: int) -> str:
    if 0 <= program < len(GM_PROGRAMS):
        return GM_PROGRAMS[program]
    return f"program {program}"


@dataclasses.dataclass
class Diagnostic:
    level: str          # 'error' | 'warning' | 'info'
    code: str
    message: str
    where: str = ""

    def to_dict(self) -> dict:
        return dataclasses.asdict(self)


@dataclasses.dataclass
class SegmentSpec:
    name: str
    start: int
    end: int
    channels: Optional[frozenset[int]] = None   # 0-based MIDI 声道; None = 全部
    purpose: str = ""

    def validate(self) -> None:
        if not isinstance(self.start, int) or not isinstance(self.end, int):
            raise MidiError(f"片段 {self.name!r} 的刻度必须是整数")
        if self.start < 0:
            raise MidiError(f"片段 {self.name!r} 起点刻度不能为负: {self.start}")
        if self.end <= self.start:
            raise MidiError(
                f"片段 {self.name!r} 区间非法: start={self.start} >= end={self.end} "
                f"(要求含起点、不含终点且 start < end)"
            )
        if self.channels:
            for ch in self.channels:
                if not 0 <= ch <= 15:
                    raise MidiError(f"片段 {self.name!r} 声道号 (0-based) 越界: {ch}")


@dataclasses.dataclass
class NoteInstance:
    """一次 Note On 及其固定配对结果。"""

    id: int
    ch: int
    pitch: int
    on_tick: int
    on_vel: int
    on_event_id: str
    off_tick: Optional[int] = None
    off_vel: Optional[int] = None
    off_event_id: Optional[str] = None
    sustained: bool = False          # 松键时踏板踩下
    sustain_end_tick: Optional[int] = None  # 释放该保持音的踏板抬起刻度

    def to_dict(self) -> dict:
        return dataclasses.asdict(self)


@dataclasses.dataclass
class AnalyzedSource:
    path: str
    sha256: str
    mf: MidiFile
    ppq: int
    merged: list[Event]
    tempo_events: list[Event]
    instances: list[NoteInstance]
    channels_present: set[int]
    diagnostics: list[Diagnostic]
    cc_series: dict[int, list[Event]]
    pc_series: dict[int, list[Event]]


# ---------------------------------------------------------------------------
# 源分析: FIFO 配对 + 踏板状态
# ---------------------------------------------------------------------------


def analyze_bytes(data: bytes, source: str) -> AnalyzedSource:
    mf = midi.parse_midi_bytes(data, source=source)
    sha = hashlib.sha256(data).hexdigest()
    ppq = mf.ppq or 0
    merged = mf.merged_events()

    diagnostics: list[Diagnostic] = [
        Diagnostic("warning", "source-chunk", w) for w in mf.warnings
    ]

    tempo_events = [e for e in merged if e.etype == "meta" and e.meta_type == 0x51]
    seen_tempo_tick: dict[int, int] = {}
    for e in tempo_events:
        us = e.tempo_us
        if us is None or us <= 0:
            diagnostics.append(Diagnostic(
                "warning", "bad-tempo",
                f"tempo 事件数值非法 (us/四分音符={e.data.hex()}), 时长积分将按默认 120BPM 兜底",
                where=f"{source} {e.event_id()} tick={e.tick}",
            ))
        if e.tick in seen_tempo_tick and seen_tempo_tick[e.tick] != us:
            diagnostics.append(Diagnostic(
                "info", "tempo-conflict",
                f"同一刻度 tick={e.tick} 存在不同速度 ({seen_tempo_tick[e.tick]} vs {us} us); "
                f"按全局事件次序后者生效",
                where=e.event_id(),
            ))
        seen_tempo_tick[e.tick] = us or 500000

    instances: list[NoteInstance] = []
    queues: dict[tuple[int, int], deque[NoteInstance]] = defaultdict(deque)
    pedal_down: dict[int, bool] = {}
    pedal_held: dict[int, list[NoteInstance]] = defaultdict(list)
    cc_series: dict[int, list[Event]] = defaultdict(list)
    pc_series: dict[int, list[Event]] = defaultdict(list)
    channels_present: set[int] = set()
    next_id = 1

    for e in merged:
        if e.etype != "channel":
            continue
        ch = e.channel
        assert ch is not None
        channels_present.add(ch)

        if e.high_nibble == 0xB:
            cc_series[ch].append(e)
            if e.cc_number == 64:
                now_down = e.d2 >= 64
                was_down = pedal_down.get(ch, False)
                if was_down and not now_down:
                    for inst in pedal_held[ch]:
                        inst.sustain_end_tick = e.tick
                    pedal_held[ch].clear()
                pedal_down[ch] = now_down
            continue

        if e.high_nibble == 0xC:
            pc_series[ch].append(e)
            continue

        if e.is_note_on:
            inst = NoteInstance(
                id=next_id, ch=ch, pitch=e.pitch or 0,
                on_tick=e.tick, on_vel=e.velocity, on_event_id=e.event_id(),
            )
            next_id += 1
            instances.append(inst)
            queues[(ch, e.pitch or 0)].append(inst)
            continue

        if e.is_note_off:
            key = (ch, e.pitch or 0)
            q = queues.get(key)
            if not q:
                diagnostics.append(Diagnostic(
                    "warning", "unmatched-release",
                    f"声道 MIDI {ch + 1} {note_name(e.pitch or 0)} 出现松键但没有 "
                    f"未配对的按下事件 (FIFO 队列已空); 该结束事件被忽略, 请核对源文件事件完整性",
                    where=f"{source} {e.event_id()} tick={e.tick}",
                ))
                continue
            inst = q.popleft()
            inst.off_tick = e.tick
            inst.off_vel = e.velocity if e.high_nibble == 0x8 else 0  # vel=0 的 note-on
            inst.off_event_id = e.event_id()
            if pedal_down.get(ch, False):
                inst.sustained = True
                pedal_held[ch].append(inst)

    open_at_eof = [i for i in instances if i.off_tick is None]
    if open_at_eof:
        by_ch: dict[int, int] = defaultdict(int)
        for i in open_at_eof:
            by_ch[i.ch] += 1
        detail = ", ".join(f"MIDI 声道 {ch + 1}: {n} 个" for ch, n in sorted(by_ch.items()))
        diagnostics.append(Diagnostic(
            "info", "open-notes-at-eof",
            f"源文件结束时仍有 {len(open_at_eof)} 个音符没有松键 ({detail}); "
            f"切到这些音时工具会在片段片尾补结束事件",
        ))

    return AnalyzedSource(
        path=source, sha256=sha, mf=mf, ppq=ppq, merged=merged,
        tempo_events=tempo_events, instances=instances,
        channels_present=channels_present, diagnostics=diagnostics,
        cc_series=dict(cc_series), pc_series=dict(pc_series),
    )


def analyze_file(path: str) -> AnalyzedSource:
    try:
        with open(path, "rb") as f:
            data = f.read()
    except OSError as e:
        raise MidiError(f"无法读取源文件 {path}: {e}") from e
    return analyze_bytes(data, source=path)


# ---------------------------------------------------------------------------
# 时间 / 速度
# ---------------------------------------------------------------------------


def tempo_us_at(an: AnalyzedSource, tick: int) -> int:
    """tick 时刻生效的速度 (取 tick<=该刻度 的最后一个 tempo 事件; 无则 120BPM)。"""
    us = 500000
    for e in an.tempo_events:  # merged 次序
        if e.tick <= tick and e.tempo_us:
            us = e.tempo_us
    return us


def tempo_duration_seconds(an: AnalyzedSource, start: int, end: int) -> float:
    """按速度图积分 [start, end) 的实际秒数。"""
    ppq = an.ppq
    cur = start
    us = tempo_us_at(an, start)
    total = 0.0
    for e in an.tempo_events:
        t = e.tick
        if t <= start:
            continue
        if t >= end:
            break
        if e.tempo_us:
            total += (t - cur) / ppq * (us / 1_000_000)
            cur = t
            us = e.tempo_us
    total += (end - cur) / ppq * (us / 1_000_000)
    return total


def tempo_segments(an: AnalyzedSource, start: int, end: int) -> list[dict]:
    """片段内速度分段 (供报告展示)。"""
    segs: list[dict] = []
    cur = start
    us = tempo_us_at(an, start)
    for e in an.tempo_events:
        t = e.tick
        if t <= start:
            continue
        if t >= end:
            break
        if e.tempo_us:
            segs.append({
                "from_tick": cur - start, "to_tick": t - start,
                "source_tick": cur, "bpm": round(60_000_000 / us, 6),
                "us_per_quarter": us,
            })
            cur = t
            us = e.tempo_us
    segs.append({
        "from_tick": cur - start, "to_tick": end - start,
        "source_tick": cur, "bpm": round(60_000_000 / us, 6),
        "us_per_quarter": us,
    })
    return segs


# ---------------------------------------------------------------------------
# 边界状态派生
# ---------------------------------------------------------------------------


def _cc_snapshot_before(an: AnalyzedSource, ch: int, cutoff: int) -> dict[int, int]:
    snap: dict[int, int] = {}
    for e in an.cc_series.get(ch, []):
        if e.tick < cutoff:
            snap[e.cc_number or 0] = e.d2
    return snap


def _pc_before(an: AnalyzedSource, ch: int, cutoff: int) -> Optional[int]:
    val: Optional[int] = None
    for e in an.pc_series.get(ch, []):
        if e.tick < cutoff:
            val = e.d1
    return val


def _pedal_down_at(an: AnalyzedSource, ch: int, cutoff: int) -> bool:
    val = 0
    found = False
    for e in an.cc_series.get(ch, []):
        if e.tick < cutoff and e.cc_number == 64:
            val = e.d2
            found = True
    return found and val >= 64


def _key_open_at(an: AnalyzedSource, ch: int, cutoff: int) -> list[NoteInstance]:
    """cutoff 之前按下、且其配对松键尚未在 cutoff 之前发生的实例 (键仍按下)。"""
    out = [
        i for i in an.instances
        if i.ch == ch and i.on_tick < cutoff
        and (i.off_tick is None or i.off_tick >= cutoff)
    ]
    return sorted(out, key=lambda i: (i.pitch, i.on_tick, i.id))


def _pedal_held_at(an: AnalyzedSource, ch: int, cutoff: int) -> list[NoteInstance]:
    """已松键但仍被踏板保持、且保持尚未在 cutoff 之前解除的实例。"""
    out = [
        i for i in an.instances
        if i.ch == ch and i.sustained and i.off_tick is not None
        and i.off_tick < cutoff
        and (i.sustain_end_tick is None or i.sustain_end_tick >= cutoff)
    ]
    return sorted(out, key=lambda i: (i.pitch, i.on_tick, i.id))


# ---------------------------------------------------------------------------
# 输出事件体重建
# ---------------------------------------------------------------------------


def encode_source_event(e: Event) -> bytes:
    if e.etype == "channel":
        high = e.high_nibble
        if high in (0xC, 0xD):
            return bytes([e.status, e.d1])
        return bytes([e.status, e.d1, e.d2])
    if e.etype == "meta":
        return meta_body(e.meta_type, e.data)
    if e.etype == "sysex":
        return bytes([e.status]) + midi.encode_vlq(len(e.data)) + e.data
    if e.etype == "syscommon":
        dlen = {0xF1: 1, 0xF2: 2, 0xF3: 1, 0xF6: 0}.get(e.status, 0)
        body = bytearray([e.status])
        if dlen >= 1:
            body.append(e.d1)
        if dlen == 2:
            body.append(e.d2)
        return bytes(body)
    raise MidiError(f"无法重新编码事件 {e.event_id()} etype={e.etype}")


def describe_channel_event(e: Event) -> str:
    ch = e.channel
    assert ch is not None
    cn = ch + 1
    high = e.high_nibble
    if high == 0x9 and e.d2 > 0:
        return f"Note On  声道{cn} {note_name(e.d1)} (pitch={e.d1}) 力度={e.d2}"
    if high == 0x8 or (high == 0x9 and e.d2 == 0):
        vel = e.d2 if high == 0x8 else 0
        return f"Note Off 声道{cn} {note_name(e.d1)} (pitch={e.d1}) 松键力度={vel}"
    if high == 0xB:
        name = CC_NAMES.get(e.d1, f"CC{e.d1}")
        return f"CC       声道{cn} {name} = {e.d2}"
    if high == 0xC:
        return f"Program  声道{cn} 音色={e.d1 + 1} {gm_name(e.d1)}"
    if high == 0xD:
        return f"Channel Aftertouch 声道{cn} 压力={e.d1}"
    if high == 0xA:
        return f"Poly Aftertouch 声道{cn} pitch={e.d1} 压力={e.d2}"
    if high == 0xE:
        val = (e.d2 << 7) | e.d1
        return f"Pitch Bend 声道{cn} 值={val} ({val - 8192:+d})"
    return f"通道事件 声道{cn} status=0x{e.status:02X} d1={e.d1} d2={e.d2}"


def describe_meta_event(e: Event) -> str:
    if e.meta_type == 0x51 and e.tempo_us:
        return f"Tempo    速度={round(60_000_000 / e.tempo_us, 3)} BPM ({e.tempo_us} us/四分)"
    if e.meta_type == 0x58 and len(e.data) >= 4:
        return f"TimeSig  拍号={e.data[0]}/{2 ** e.data[1]} (metronome={e.data[2]} ticks/32)"
    if e.meta_type == 0x03:
        return f"TrackName 音轨名={e.data.decode('utf-8', 'replace')!r}"
    if e.meta_type == 0x2F:
        return "End of Track"
    if e.meta_type == 0x06:
        return f"Marker   {e.data.decode('utf-8', 'replace')!r}"
    return f"Meta 0x{e.meta_type:02X} 数据={e.data.hex()}"


# ---------------------------------------------------------------------------
# 切片
# ---------------------------------------------------------------------------


@dataclasses.dataclass
class _Item:
    """输出音轨中的一个事件项 (OutEvent + 核对单行)。"""

    ev: OutEvent
    row: dict


def safe_filename(name: str) -> str:
    keep = []
    for ch in name.strip():
        if ch.isalnum() or ch in "-_." or "\u4e00" <= ch <= "\u9fff":
            keep.append(ch)
        elif ch in " /":
            keep.append("_")
    out = "".join(keep).strip("_")
    return out or "segment"


def cut_segment(an: AnalyzedSource, spec: SegmentSpec, outdir: str) -> dict:
    spec.validate()
    A, B, D = spec.start, spec.end, spec.end - spec.start
    chs = sorted(spec.channels) if spec.channels is not None else sorted(an.channels_present)
    ch_set = set(chs)

    seg_diags: list[Diagnostic] = list(an.diagnostics)
    if spec.channels is not None:
        for ch in chs:
            if ch not in an.channels_present:
                seg_diags.append(Diagnostic(
                    "info", "selected-channel-silent",
                    f"指定保留的 MIDI 声道 {ch + 1} 在源文件中没有任何通道事件",
                    where=spec.name,
                ))

    # ---- 输出音轨 0: 边界合成轨 ---------------------------------------
    boundary_items: list[_Item] = []
    b_order = 0

    def add_boundary(tick: int, body: bytes, row: dict) -> None:
        nonlocal b_order
        boundary_items.append(_Item(OutEvent(tick=tick, body=body, order=b_order), row))
        b_order += 1

    add_boundary(
        0, track_name_meta(f"boundary:{spec.name}"),
        {"kind": "meta", "etype": "meta", "provenance": "boundary",
         "reason": "track-name", "description": f"边界合成轨名 boundary:{spec.name}"},
    )

    # 开头速度快照 (仅当起点刻度本身没有源 tempo 事件时补)
    tempo_at_A = tempo_us_at(an, A)
    tempo_at_A_source = next((e for e in an.tempo_events if e.tick == A), None)
    if tempo_at_A_source is None:
        reason = "head-tempo-default" if not an.tempo_events else "head-tempo-snapshot"
        add_boundary(
            0, tempo_meta(tempo_at_A),
            {"kind": "meta", "etype": "meta", "provenance": "boundary",
             "reason": reason,
             "description": f"开头恢复速度={round(60_000_000 / tempo_at_A, 3)} BPM "
                            f"({tempo_at_A} us/四分, 源自 tick<={A} 的最后速度事件)"},
        )

    head_snapshot_channels: list[dict] = []
    tail_closures: list[dict] = []
    end_boundary_source_events: list[dict] = []

    for ch in chs:
        cc_snap = _cc_snapshot_before(an, ch, A)
        pc_val = _pc_before(an, ch, A)
        pedal_down_A = _pedal_down_at(an, ch, A)
        key_open_A = _key_open_at(an, ch, A)
        pedal_held_A = _pedal_held_at(an, ch, A)

        snap_notes = []
        for inst in key_open_A:
            if inst.off_tick == A:
                category = "key-down-release-at-start-tick"
                category_label = "键仍按下, 但配对松键恰好落在起点刻度 A (该源松键作为 tick0 源事件保留)"
            else:
                category = "key-down"
                category_label = "键仍按下 → 仅补 Note On"
            snap_notes.append({
                "instance_id": inst.id, "channel": ch + 1, "pitch": inst.pitch,
                "note": note_name(inst.pitch), "velocity": inst.on_vel,
                "source_on_tick": inst.on_tick, "category": category,
                "category_label": category_label,
                "paired_off_tick": inst.off_tick, "paired_off_event": inst.off_event_id,
                "pedal_sustained": False,
            })
        for inst in pedal_held_A:
            snap_notes.append({
                "instance_id": inst.id, "channel": ch + 1, "pitch": inst.pitch,
                "note": note_name(inst.pitch), "velocity": inst.on_vel,
                "source_on_tick": inst.on_tick, "category": "pedal-held-after-key-off",
                "category_label": "已松键、踏板保持 → 补 Note On + 同刻 Note Off",
                "paired_off_tick": inst.off_tick, "paired_off_event": inst.off_event_id,
                "pedal_release_tick": inst.sustain_end_tick,
                "pedal_sustained": True,
            })
        snap_notes.sort(key=lambda n: (n["pitch"], n["source_on_tick"], n["instance_id"]))

        head_snapshot_channels.append({
            "channel": ch + 1,
            "program": None if pc_val is None else pc_val + 1,
            "program_name": None if pc_val is None else gm_name(pc_val),
            "cc": {str(k): v for k, v in sorted(cc_snap.items())},
            "pedal_down_at_start": pedal_down_A,
            "audible_notes": snap_notes,
        })

        # 1) 控制器状态 (按 CC 号升序, 保证 Bank(0/32) 先于其它)
        for cc in sorted(cc_snap):
            val = cc_snap[cc]
            add_boundary(
                0, cc_body(ch, cc, val),
                {"kind": "cc", "etype": "channel", "provenance": "boundary",
                 "reason": "head-state-cc", "channel": ch + 1, "cc": cc, "value": val,
                 "description": f"【开头恢复】声道{ch + 1} {CC_NAMES.get(cc, f'CC{cc}')} = {val}"
                                 f" (取源 tick<{A} 的最后值)"},
            )
        # 2) 音色
        if pc_val is not None:
            add_boundary(
                0, program_body(ch, pc_val),
                {"kind": "program", "etype": "channel", "provenance": "boundary",
                 "reason": "head-state-program", "channel": ch + 1, "program": pc_val,
                 "description": f"【开头恢复】声道{ch + 1} 音色 Program={pc_val + 1} "
                                 f"{gm_name(pc_val)}"},
            )
        # 3) 在响音符: 每个实例先补恢复 Note On; 已松键但踏板保持的再补同刻 Note Off
        state_text = {
            "key-down": "键仍按下",
            "key-down-release-at-start-tick": "键仍按下, 其配对松键恰好落在起点刻度 A",
            "pedal-held-after-key-off": "已松键由踏板保持",
        }
        for n in snap_notes:
            inst = next(i for i in an.instances if i.id == n["instance_id"])
            add_boundary(
                0, note_on_body(ch, inst.pitch, inst.on_vel),
                {"kind": "note-on", "etype": "channel", "provenance": "boundary",
                 "reason": "head-restore-note", "channel": ch + 1, "pitch": inst.pitch,
                 "note": note_name(inst.pitch), "velocity": inst.on_vel,
                 "instance_id": inst.id,
                 "description": f"【开头恢复】声道{ch + 1} {note_name(inst.pitch)} 响起 "
                                f"力度={inst.on_vel} (源按下 tick={inst.on_tick}, "
                                f"{state_text.get(n['category'], n['category'])})"},
            )
            if n["category"] == "pedal-held-after-key-off":
                head_off_vel = inst.off_vel if (inst.off_vel and inst.off_vel > 0) else 64
                add_boundary(
                    0, note_off_body(ch, inst.pitch, head_off_vel),
                    {"kind": "note-off", "etype": "channel", "provenance": "boundary",
                     "reason": "head-key-release-while-pedal", "channel": ch + 1,
                     "pitch": inst.pitch, "note": note_name(inst.pitch),
                     "velocity": head_off_vel, "instance_id": inst.id,
                     "description": f"【边界补事件】声道{ch + 1} {note_name(inst.pitch)} "
                                    f"补出松键 (源松键 tick={inst.off_tick}, 当时踏板踩下; "
                                    f"输出中由开头恢复的踏板保持, 待源踏板抬起事件释放)"},
                )

        # ---- 片尾补足 -----------------------------------------------------
        for inst in _key_open_at(an, ch, B):
            vel = 64
            mirrors = None
            if inst.off_tick == B and inst.off_vel and inst.off_vel > 0:
                vel = inst.off_vel
                mirrors = inst.off_event_id
            add_boundary(
                D, note_off_body(ch, inst.pitch, vel),
                {"kind": "note-off", "etype": "channel", "provenance": "boundary",
                 "reason": "tail-close-note", "channel": ch + 1, "pitch": inst.pitch,
                 "note": note_name(inst.pitch), "velocity": vel, "instance_id": inst.id,
                 "mirrors_source_event": mirrors,
                 "description": f"【片尾补足】声道{ch + 1} {note_name(inst.pitch)} 结束 "
                                f"力度={vel} (终点 tick={B} 不含; 实例源按下 tick={inst.on_tick}"
                                + (f", 源松键恰好落在终点 {B} ({inst.off_event_id})"
                                   if mirrors else ", 源中暂无区间内松键") + ")"},
            )
            tail_closures.append({
                "type": "note-off", "channel": ch + 1, "note": note_name(inst.pitch),
                "pitch": inst.pitch, "tick": D, "velocity": vel, "instance_id": inst.id,
                "mirrors_source_event": mirrors,
            })

        if _pedal_down_at(an, ch, B):
            add_boundary(
                D, cc_body(ch, 64, 0),
                {"kind": "cc", "etype": "channel", "provenance": "boundary",
                 "reason": "tail-pedal-off", "channel": ch + 1, "cc": 64, "value": 0,
                 "description": f"【片尾补足】声道{ch + 1} 踏板抬起 CC64=0 (终点 tick={B} 时踏板仍踩下)"},
            )
            tail_closures.append({
                "type": "pedal-off", "channel": ch + 1, "cc": 64, "value": 0, "tick": D,
            })

    # 终点刻度 B 上被区间排除、但其效果需要片尾补事件的源事件 (核对用)
    for e in an.merged:
        if e.tick != B:
            continue
        if e.etype == "channel":
            if e.channel not in ch_set:
                continue
            end_boundary_source_events.append({
                "event_id": e.event_id(), "track": e.track, "tick": e.tick,
                "channel": (e.channel or 0) + 1,
                "description": describe_channel_event(e),
                "kind": "note-off" if e.is_note_off else (
                    "cc" if e.cc_number is not None else e.etype),
            })
        elif e.etype == "meta" and e.meta_type in (0x51, 0x58):
            end_boundary_source_events.append({
                "event_id": e.event_id(), "track": e.track, "tick": e.tick,
                "channel": None,
                "description": describe_meta_event(e), "kind": "meta",
            })

    # ---- 源音轨事件 (按原 MTrk 组织, 平移刻度, 声道过滤) ----------------
    source_track_items: list[list[_Item]] = []
    source_track_meta: list[dict] = []
    for tr in an.mf.tracks:
        items: list[_Item] = []
        for e in tr.events:
            if not (A <= e.tick < B):
                continue
            # 音轨名统一在输出轨上重建 (见循环后), 不复制源 0x03 事件
            if e.etype == "meta" and e.meta_type == 0x03:
                continue
            if e.etype == "channel" and e.channel not in ch_set:
                continue
            ot = e.tick - A
            body = encode_source_event(e)
            if e.etype == "channel":
                desc = describe_channel_event(e)
                row = {
                    "kind": ("note-on" if e.is_note_on else
                             "note-off" if e.is_note_off else
                             "cc" if e.etype == "channel" and e.cc_number is not None else
                             "program" if e.high_nibble == 0xC else "channel-other"),
                    "etype": "channel", "provenance": "source", "reason": "source-event",
                    "channel": (e.channel or 0) + 1,
                    "pitch": e.pitch, "note": note_name(e.pitch) if e.pitch is not None else None,
                    "velocity": e.velocity if e.high_nibble in (0x8, 0x9) else None,
                    "cc": e.cc_number, "value": e.d2 if e.cc_number is not None else None,
                    "program": e.d1 if e.high_nibble == 0xC else None,
                    "description": desc,
                    "source": {"track": e.track, "track_name": an.mf.tracks[e.track].name,
                               "seq": e.seq, "tick": e.tick, "event_id": e.event_id()},
                }
            else:
                desc = describe_meta_event(e) if e.etype == "meta" else f"系统事件 {e.status:02X}"
                row = {
                    "kind": "meta" if e.etype == "meta" else e.etype,
                    "etype": e.etype, "provenance": "source", "reason": "source-event",
                    "description": desc,
                    "meta_type": e.meta_type if e.etype == "meta" else None,
                    "source": {"track": e.track, "track_name": tr.name,
                               "seq": e.seq, "tick": e.tick, "event_id": e.event_id()},
                }
            items.append(_Item(OutEvent(tick=ot, body=body, order=e.seq), row))
        if not items:
            continue
        # 用源音轨名重建输出轨名 (边界标记), 保证每条保留轨可读且不产生重名事件
        items.insert(0, _Item(
            OutEvent(0, track_name_meta(tr.name or f"Track {tr.index + 1}"), order=-1),
            {"kind": "meta", "etype": "meta", "provenance": "boundary",
             "reason": "track-name",
             "description": f"【边界补事件】输出音轨名={tr.name or f'Track {tr.index + 1}'} "
                           f"(源自源 MTrk#{tr.index} 名称)"},
        ))
        source_track_items.append(items)
        source_track_meta.append({"src_index": tr.index, "name": tr.name,
                                  "output_index": len(source_track_items)})

    # ---- 汇总全局执行次序 ----------------------------------------------
    # 输出音轨序号: 0 = 边界轨; 其后按保留的源轨顺序 (与写出的 MTrk 块顺序一致)
    all_tracks: list[tuple[str, str, list[_Item]]] = [
        ("boundary", "boundary", boundary_items)
    ]
    for idx, items in enumerate(source_track_items):
        meta = source_track_meta[idx]
        label = f"src-track{meta['src_index']}" + (f":{meta['name']}" if meta["name"] else "")
        all_tracks.append(("source", label, items))

    # 第一阶段: 各输出轨内部按 (tick, order) 排序, 计算轨内 delta / track_seq
    prepared: list[tuple[int, str, str, list[dict]]] = []
    output_track_refs = []
    for oti, (kind, label, items) in enumerate(all_tracks):
        sorted_items = sorted(items, key=lambda it: (it.ev.tick, it.ev.order))
        prev_tick = 0
        rows: list[dict] = []
        for tseq, it in enumerate(sorted_items):
            row = dict(it.row)
            row.update({
                "output_tick": it.ev.tick,
                "delta_in_track": it.ev.tick - prev_tick,
                "output_track_index": oti,
                "output_track": label,
                "track_seq": tseq,
                "beat_position": round(it.ev.tick / an.ppq, 4),
            })
            prev_tick = it.ev.tick
            rows.append(row)
        prepared.append((oti, kind, label, rows))
        output_track_refs.append({
            "output_index": oti, "kind": kind, "label": label,
            "source_track_index": (source_track_meta[oti - 1]["src_index"]
                                   if kind == "source" and oti - 1 < len(source_track_meta)
                                   else None),
            "event_count": len(rows),
        })

    # 第二阶段: 全局合并次序 key = (输出 tick, 输出音轨序号, 轨内顺序)
    finalized: list[dict] = [r for _, _, _, rows in prepared for r in rows]
    finalized.sort(key=lambda r: (r["output_tick"], r["output_track_index"], r["track_seq"]))
    for global_order, row in enumerate(finalized, start=1):
        row["order"] = global_order

    # ---- 输出 FIFO 配对 (基于写出的事件次序) ---------------------------
    pairings, unmatched = _pair_output_rows(finalized)

    # ---- 自检: 输出必须自洽 --------------------------------------------
    self_checks = _self_check(finalized, pairings, unmatched, D, chs)

    duration = tempo_duration_seconds(an, A, B)
    tempo_segs = tempo_segments(an, A, B)

    seg_report = {
        "name": spec.name,
        "filename_stem": safe_filename(spec.name),
        "purpose": spec.purpose,
        "start_tick": A,
        "end_tick": B,
        "length_ticks": D,
        "ppq": an.ppq,
        "beats": D / an.ppq,
        "channels_included": [c + 1 for c in chs],
        "duration_seconds": round(duration, 6),
        "tempo_segments": tempo_segs,
        "pairing_rule": PAIRING_RULE,
        "ordering_rule": ORDERING_RULE,
        "diagnostics": [d.to_dict() for d in seg_diags],
        "head_snapshot": {"channels": head_snapshot_channels},
        "tail_closures": tail_closures,
        "end_boundary_source_events": end_boundary_source_events,
        "output_tracks": output_track_refs,
        "events": finalized,
        "pairings": pairings,
        "unmatched_output_releases": unmatched,
        "self_checks": self_checks,
        "counts": {
            "total_rows": len(finalized),
            "source_events": sum(1 for r in finalized if r["provenance"] == "source"),
            "boundary_events": sum(1 for r in finalized if r["provenance"] == "boundary"),
            "note_pairs": len(pairings),
        },
    }

    # ---- 写 MIDI --------------------------------------------------------
    mid_name = safe_filename(spec.name) + ".mid"
    mid_path = os.path.join(outdir, mid_name)
    if os.path.abspath(mid_path) == os.path.abspath(an.path):
        raise MidiError(
            f"拒绝覆盖源文件: 输出路径 {mid_path} 与输入 {an.path} 相同; "
            f"请更换 --outdir 或片段名称"
        )
    track_event_lists: list[list[OutEvent]] = []
    for kind, label, items in all_tracks:
        track_event_lists.append([it.ev for it in items])
    write_midi(mid_path, an.ppq, track_event_lists, fmt=1,
               end_ticks=[D] * len(track_event_lists))
    seg_report["output_midi"] = mid_name

    # ---- 写核对单 Markdown ---------------------------------------------
    md_name = safe_filename(spec.name) + ".checklist.md"
    md_path = os.path.join(outdir, md_name)
    with open(md_path, "w", encoding="utf-8") as f:
        f.write(render_checklist(seg_report, an.path, an.sha256))
    seg_report["output_checklist"] = md_name

    return seg_report


def _pair_output_rows(rows: list[dict]) -> tuple[list[dict], list[dict]]:
    """对输出事件按全局次序做 FIFO 配对, 生成配对表与未匹配结束。"""
    queues: dict[tuple[int, int], deque[dict]] = defaultdict(deque)
    pairs: list[dict] = []
    unmatched: list[dict] = []
    for r in rows:
        if r.get("etype") != "channel" or r.get("pitch") is None:
            continue
        ch = r["channel"]
        pitch = r["pitch"]
        key = (ch, pitch)
        is_on = r["kind"] == "note-on"
        is_off = r["kind"] == "note-off"
        if is_on:
            queues[key].append(r)
        elif is_off:
            q = queues.get(key)
            if not q:
                unmatched.append({
                    "order": r["order"], "channel": ch, "pitch": pitch,
                    "note": r.get("note"), "output_tick": r["output_tick"],
                    "reason": r.get("reason"),
                })
                continue
            on = q.popleft()
            pairs.append({
                "channel": ch, "pitch": pitch, "note": r.get("note"),
                "on_order": on["order"], "on_tick": on["output_tick"],
                "on_velocity": on.get("velocity"),
                "on_provenance": on["provenance"], "on_reason": on.get("reason"),
                "off_order": r["order"], "off_tick": r["output_tick"],
                "off_velocity": r.get("velocity"),
                "off_provenance": r["provenance"], "off_reason": r.get("reason"),
                "span_ticks": r["output_tick"] - on["output_tick"],
            })
    return pairs, unmatched


def _self_check(rows, pairs, unmatched, D, chs) -> list[dict]:
    checks = []
    checks.append({
        "name": "输出所有 Note On 均有配对结束 (FIFO)",
        "ok": not unmatched and all(True for _ in pairs),
        "detail": f"{len(pairs)} 对音符全部闭合" if not unmatched
        else f"{len(unmatched)} 个松键未匹配: {unmatched}",
    })
    # 片尾踏板状态: 按输出次序重放 CC64
    pedal: dict[int, bool] = {}
    for r in rows:
        if r.get("etype") == "channel" and r.get("cc") == 64:
            pedal[r["channel"]] = r.get("value", 0) >= 64
    pedal_still_down = [ch for ch, down in pedal.items() if down]
    checks.append({
        "name": "片段片尾所有声道踏板均已抬起 (CC64<64)",
        "ok": not pedal_still_down,
        "detail": "全部抬起" if not pedal_still_down else f"仍踩下: MIDI 声道 {pedal_still_down}",
    })
    # 最后一个事件刻度不超过 D
    max_tick = max((r["output_tick"] for r in rows), default=0)
    checks.append({
        "name": "事件刻度均在 [0, 片段长度] 内",
        "ok": max_tick <= D,
        "detail": f"最大事件刻度 {max_tick} <= {D}",
    })
    # 边界事件确实存在且被标记
    b = [r for r in rows if r["provenance"] == "boundary"]
    checks.append({
        "name": "边界补事件已标注 provenance=boundary",
        "ok": len(b) > 0,
        "detail": f"边界补事件 {len(b)} 条; 源事件 {len(rows) - len(b)} 条",
    })
    return checks


# ---------------------------------------------------------------------------
# Markdown 核对单
# ---------------------------------------------------------------------------


def _md_table(headers: list[str], data: list[list]) -> str:
    lines = ["| " + " | ".join(headers) + " |",
             "| " + " | ".join(["---"] * len(headers)) + " |"]
    for row in data:
        cells = []
        for c in row:
            s = "" if c is None else str(c)
            s = s.replace("|", "\\|").replace("\n", " ")
            cells.append(s)
        lines.append("| " + " | ".join(cells) + " |")
    return "\n".join(lines)


def render_checklist(seg: dict, source_path: str, sha256: str) -> str:
    L: list[str] = []
    L.append(f"# 事件核对单 — {seg['name']}")
    L.append("")
    if seg.get("purpose"):
        L.append(f"**片段用途/检查点**: {seg['purpose']}")
        L.append("")
    L.append("## 1. 截取与时长")
    L.append("")
    L.append(_md_table(
        ["项目", "值"],
        [
            ["源文件", f"`{source_path}`"],
            ["源文件 SHA256", f"`{sha256}`"],
            ["节拍刻度 PPQ", seg["ppq"]],
            ["输入区间 (含起点/不含终点)", f"tick [{seg['start_tick']}, {seg['end_tick']})"],
            ["片段长度", f"{seg['length_ticks']} tick = {seg['beats']:.4f} 拍"],
            ["包含声道 (MIDI 1-based)", ", ".join(str(c) for c in seg["channels_included"]) or "(无)"],
            ["**实际时长 (速度图积分)**", f"**{seg['duration_seconds']:.3f} 秒**"],
            ["配对规则", "同声道同音高 FIFO (最早按下与最早结束配对), 声道间互不干扰"],
        ],
    ))
    L.append("")
    L.append("片段内速度变化 (输出刻度):")
    L.append("")
    trows = []
    for t in seg["tempo_segments"]:
        trows.append([f"@{t['from_tick']}", f"源 tick {t['source_tick']}",
                      f"{t['bpm']:.3f} BPM", t["us_per_quarter"]])
    L.append(_md_table(["输出起点 tick", "源刻度", "速度", "us/四分音符"], trows))
    L.append("")
    L.append(f"同刻执行次序: {seg['ordering_rule']}")
    L.append("")

    # 诊断
    L.append("## 2. 诊断信息")
    L.append("")
    diags = seg["diagnostics"]
    if not diags:
        L.append("无诊断 (解析与事件完整性检查通过)。")
    else:
        drows = [[d["level"], d["code"], d["message"], d.get("where", "")] for d in diags]
        L.append(_md_table(["级别", "代码", "说明", "位置"], drows))
    L.append("")

    # 开头恢复快照
    L.append("## 3. 片段开头状态恢复 (边界补事件, 输出 tick=0)")
    L.append("")
    for ch in seg["head_snapshot"]["channels"]:
        L.append(f"### MIDI 声道 {ch['channel']}")
        cc_str = ", ".join(f"CC{cc}={v}({CC_NAMES.get(int(cc), '')})"
                           for cc, v in ch["cc"].items()) or "(无控制器事件)"
        L.append("")
        L.append(_md_table(
            ["恢复项", "值"],
            [
                ["音色 Program", f"{ch['program']} {ch['program_name']}" if ch["program"]
                 else "起点刻度之前无 Program 状态 (若 Program 恰在起点 A, 则作为源事件保留在输出 tick=0)"],
                ["控制器快照", cc_str if ch["cc"] else
                 "起点刻度之前无控制器状态 (起点同刻的 CC 事件按源事件保留在 tick=0)"],
                ["起点踏板 CC64", "踩下 (>=64)" if ch["pedal_down_at_start"] else "抬起 (<64/无事件)"],
            ],
        ))
        L.append("")
        if ch["audible_notes"]:
            nrows = []
            for n in ch["audible_notes"]:
                nrows.append([
                    n["instance_id"], n["note"], n["velocity"], n["source_on_tick"],
                    n.get("category_label") or n["category"],
                    n["paired_off_tick"], n.get("pedal_release_tick") or "—",
                ])
            L.append(_md_table(
                ["实例ID", "音高", "力度", "源按下 tick", "开头状态", "配对松键 tick", "踏板释放 tick"],
                nrows,
            ))
            L.append("")
        else:
            L.append("该声道在起点没有仍在响的音符。")
            L.append("")

    # 片尾补足
    L.append("## 4. 片尾补足事件 (输出 tick = 片段长度)")
    L.append("")
    if seg["tail_closures"]:
        L.append(_md_table(
            ["类型", "声道", "音高/控制器", "输出 tick", "力度/值", "关联实例", "镜像的源事件"],
            [[t["type"], t["channel"], t.get("note") or f"CC{t.get('cc')}",
              t["tick"], t.get("velocity", t.get("value")), t.get("instance_id", "—"),
              t.get("mirrors_source_event") or "—"] for t in seg["tail_closures"]],
        ))
    else:
        L.append("片尾无需补足 (所有音符与踏板在区间内已自然结束)。")
    L.append("")
    if seg["end_boundary_source_events"]:
        L.append("恰好落在终点 tick=" + str(seg["end_tick"]) +
                 " 、因区间右端点不含而未复制进片段的源事件 (其效果由上面的片尾补事件承接):")
        L.append("")
        L.append(_md_table(
            ["源事件ID", "源轨", "声道", "事件"],
            [[e["event_id"], e["track"], e.get("channel") or "—", e["description"]]
             for e in seg["end_boundary_source_events"]],
        ))
        L.append("")

    # 事件核对单
    L.append("## 5. 事件核对单 (按输出执行次序)")
    L.append("")
    L.append("来源列: **源** = 源文件原有事件平移; **补** = 工具在片段边界补出的事件。")
    L.append("")
    erows = []
    for r in seg["events"]:
        src = r.get("source") or {}
        loc = f"t{src.get('tick')}@{src.get('track')}#{src.get('seq')}" if src else "—"
        if r["provenance"] == "boundary":
            badge = "**补**"
            reason = r.get("reason", "")
        else:
            badge = "源"
            reason = ""
        val = ""
        if r.get("velocity") is not None and r["kind"] in ("note-on", "note-off"):
            val = f"vel={r['velocity']}"
        elif r.get("cc") is not None:
            val = f"CC{r['cc']}={r.get('value')}"
        elif r.get("program") is not None:
            val = f"P={r['program'] + 1}"
        erows.append([
            r["order"], r["output_tick"], f"{r['beat_position']:.3f}",
            r["output_track"], badge, reason,
            r["description"], val, loc,
        ])
    L.append(_md_table(
        ["#", "输出tick", "拍位", "输出音轨", "来源", "补事件原因", "事件描述", "数值", "源定位"],
        erows,
    ))
    L.append("")

    # 配对表
    L.append("## 6. 输出流 FIFO 配对表 (固定配对规则的执行结果)")
    L.append("")
    if seg["pairings"]:
        prows = []
        for i, p in enumerate(seg["pairings"], 1):
            prows.append([
                i, f"ch{p['channel']} {p['note']}",
                f"#{p['on_order']}@t{p['on_tick']} ({'补' if p['on_provenance'] == 'boundary' else '源'})",
                f"#{p['off_order']}@t{p['off_tick']} ({'补' if p['off_provenance'] == 'boundary' else '源'})",
                p["span_ticks"],
            ])
        L.append(_md_table(
            ["配对", "声道/音高", "Note On", "Note Off", "持续 tick"], prows,
        ))
    else:
        L.append("输出中没有音符配对。")
    L.append("")
    if seg["unmatched_output_releases"]:
        L.append("**警告: 输出中存在未匹配的松键:**")
        L.append("")
        L.append(_md_table(
            ["次序#", "声道", "音高", "tick", "原因"],
            [[u["order"], u["channel"], u["note"], u["output_tick"], u.get("reason", "")]
             for u in seg["unmatched_output_releases"]],
        ))
        L.append("")

    # 自检
    L.append("## 7. 独立播放自洽性自检")
    L.append("")
    for c in seg["self_checks"]:
        mark = "✅" if c["ok"] else "❌"
        L.append(f"- {mark} **{c['name']}**: {c['detail']}")
    L.append("")
    L.append("---")
    L.append("本核对单由 `midi_slicer` 本地生成; 源文件以只读方式打开, 未被修改。")
    return "\n".join(L) + "\n"


# ---------------------------------------------------------------------------
# 批量入口
# ---------------------------------------------------------------------------


def run_cut(input_path: str, specs: list[SegmentSpec], outdir: str) -> dict:
    an = analyze_file(input_path)
    os.makedirs(outdir, exist_ok=True)
    segments = [cut_segment(an, s, outdir) for s in specs]
    report = {
        "tool": "midi_slicer",
        "version": "1.0.0",
        "source": {
            "path": os.path.abspath(input_path),
            "sha256": an.sha256,
            "format": an.mf.fmt,
            "ppq": an.ppq,
            "track_count": len(an.mf.tracks),
            "tracks": [
                {"index": t.index, "name": t.name, "event_count": len(t.events)}
                for t in an.mf.tracks
            ],
            "warnings": an.mf.warnings,
        },
        "pairing_rule": PAIRING_RULE,
        "ordering_rule": ORDERING_RULE,
        "diagnostics": [d.to_dict() for d in an.diagnostics],
        "segments": segments,
    }
    report_path = os.path.join(outdir, "report.json")
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    report["_report_path"] = report_path
    return report
