"""纯标准库的 MIDI 0/1 型文件读写。

设计要点：
- 内部事件全部使用 *绝对刻度*（tick），写回时再转成 delta-time VLQ。
- 读取支持 running status；写回一律使用完整状态字节（更易核对，同样合法）。
- 保留每条事件在原轨中的顺序号 order，同刻度重排时作为稳定次序依据。
- 只接受 PPQ（每拍刻度数）分时，SMPTE 分时直接报错。
"""

from __future__ import annotations

import struct
from dataclasses import dataclass, field

# 通道消息状态码高四位
NOTE_OFF = 0x8
NOTE_ON = 0x9
POLY_TOUCH = 0xA
CC = 0xB
PROGRAM = 0xC
CHANNEL_TOUCH = 0xD
PITCH_BEND = 0xE

_ONE_DATA_BYTE = {PROGRAM, CHANNEL_TOUCH}

META_NAMES = {
    0x00: "sequence_number",
    0x01: "text",
    0x02: "copyright",
    0x03: "track_name",
    0x04: "instrument_name",
    0x05: "lyric",
    0x06: "marker",
    0x07: "cue_point",
    0x20: "channel_prefix",
    0x21: "midi_port",
    0x2F: "end_of_track",
    0x51: "set_tempo",
    0x54: "smpte_offset",
    0x58: "time_signature",
    0x59: "key_signature",
    0x7F: "sequencer_specific",
}


@dataclass
class ChannelEvent:
    tick: int
    status_hi: int          # 0x8 .. 0xE
    channel: int            # 0 .. 15
    data1: int
    data2: int = 0
    order: int = -1

    def as_status_byte(self) -> int:
        return (self.status_hi << 4) | self.channel

    def copy(self) -> "ChannelEvent":
        return ChannelEvent(self.tick, self.status_hi, self.channel,
                            self.data1, self.data2, self.order)


@dataclass
class MetaEvent:
    tick: int
    meta_type: int
    data: bytes
    order: int = -1

    def copy(self) -> "MetaEvent":
        return MetaEvent(self.tick, self.meta_type, self.data, self.order)


@dataclass
class SysexEvent:
    tick: int
    data: bytes             # 含结尾 0xF7 的完整载荷
    order: int = -1

    def copy(self) -> "SysexEvent":
        return SysexEvent(self.tick, self.data, self.order)


Event = ChannelEvent | MetaEvent | SysexEvent


@dataclass
class Track:
    events: list[Event] = field(default_factory=list)

    def clone(self) -> "Track":
        return Track([e.copy() for e in self.events])


@dataclass
class MidiFile:
    format_type: int
    division: int           # PPQ
    tracks: list[Track]


class MidiFormatError(ValueError):
    pass


# --------------------------------------------------------------------------
# VLQ
# --------------------------------------------------------------------------

def read_vlq(buf: bytes, pos: int) -> tuple[int, int]:
    value = 0
    start = pos
    for _ in range(4):
        byte = buf[pos]
        pos += 1
        value = (value << 7) | (byte & 0x7F)
        if not byte & 0x80:
            return value, pos
    raise MidiFormatError(f"VLQ 超过 4 字节，偏移 {start}")


def encode_vlq(value: int) -> bytes:
    if value < 0:
        raise ValueError(f"VLQ 不能为负: {value}")
    if value > 0x0FFFFFFF:
        raise ValueError(f"VLQ 超出范围: {value}")
    out = [value & 0x7F]
    value >>= 7
    while value:
        out.append((value & 0x7F) | 0x80)
        value >>= 7
    return bytes(reversed(out))


# --------------------------------------------------------------------------
# 读取
# --------------------------------------------------------------------------

def _read_track(buf: bytes, chunk_start: int, length: int) -> Track:
    end = chunk_start + length
    pos = chunk_start
    tick = 0
    order = 0
    events: list[Event] = []
    running_status = 0

    while pos < end:
        delta, pos = read_vlq(buf, pos)
        tick += delta
        status = buf[pos]

        if status < 0x80:  # running status
            if not running_status:
                raise MidiFormatError(f"偏移 {pos} 处出现无状态字节的数据")
            status = running_status
        else:
            pos += 1
            if status < 0xF0:
                running_status = status

        if status == 0xFF:
            meta_type = buf[pos]
            pos += 1
            data_len, pos = read_vlq(buf, pos)
            data = buf[pos:pos + data_len]
            pos += data_len
            events.append(MetaEvent(tick, meta_type, data, order))
        elif status in (0xF0, 0xF7):
            data_len, pos = read_vlq(buf, pos)
            data = buf[pos:pos + data_len]
            pos += data_len
            events.append(SysexEvent(tick, bytes([status]) + data, order))
        elif 0x80 <= status < 0xF0:
            hi = status >> 4
            channel = status & 0x0F
            if hi in _ONE_DATA_BYTE:
                data1 = buf[pos]
                pos += 1
                events.append(ChannelEvent(tick, hi, channel, data1, 0, order))
            else:
                data1, data2 = buf[pos], buf[pos + 1]
                pos += 2
                events.append(ChannelEvent(tick, hi, channel, data1, data2, order))
        else:
            raise MidiFormatError(f"不支持的状态字节 0x{status:02X}，偏移 {pos}")
        order += 1

    return Track(events)


def read_midi(path: str) -> MidiFile:
    with open(path, "rb") as fh:
        buf = fh.read()

    if buf[:4] != b"MThd":
        raise MidiFormatError("缺少 MThd 文件头")
    header_len, fmt, ntrks, division = struct.unpack_from(">IHHH", buf, 4)
    if header_len != 6:
        raise MidiFormatError(f"非常规 MThd 长度 {header_len}")
    if fmt not in (0, 1):
        raise MidiFormatError(f"仅支持 0 型与 1 型文件，收到 {fmt} 型")
    if division & 0x8000:
        raise MidiFormatError("SMPTE 分时不受支持，本工具只处理 PPQ（每拍刻度数）分时")
    if division == 0:
        raise MidiFormatError("PPQ 为 0")

    pos = 8 + header_len
    tracks: list[Track] = []
    while pos < len(buf):
        chunk_id = buf[pos:pos + 4]
        (chunk_len,) = struct.unpack_from(">I", buf, pos + 4)
        body = pos + 8
        if chunk_id == b"MTrk":
            tracks.append(_read_track(buf, body, chunk_len))
        # 其它 chunk 类型本工具不保留（标准 MIDI 中也极少出现）
        pos = body + chunk_len

    if len(tracks) != ntrks:
        raise MidiFormatError(
            f"文件头声明 {ntrks} 轨，实际解析到 {len(tracks)} 轨")
    if fmt == 0 and len(tracks) != 1:
        raise MidiFormatError("0 型文件必须只有一个轨道")
    return MidiFile(fmt, division, tracks)


# --------------------------------------------------------------------------
# 写回
# --------------------------------------------------------------------------

# 同刻度事件的类别次序：先关后开，通道消息先于 SysEx/meta，EOT 永远最后。
RANK_NOTE_OFF = 0
RANK_NOTE_ON = 1
RANK_OTHER_CHANNEL = 2
RANK_SYSEX = 3
RANK_META = 4
RANK_EOT = 5


def _event_rank(event: Event) -> int:
    if isinstance(event, ChannelEvent):
        if event.status_hi == NOTE_OFF:
            return RANK_NOTE_OFF
        if event.status_hi == NOTE_ON and event.data2 > 0:
            return RANK_NOTE_ON
        # 力度 0 的 note-on 等价 note-off
        if event.status_hi == NOTE_ON:
            return RANK_NOTE_OFF
        return RANK_OTHER_CHANNEL
    if isinstance(event, SysexEvent):
        return RANK_SYSEX
    if event.meta_type == 0x2F:
        return RANK_EOT
    return RANK_META


def _encode_channel(event: ChannelEvent) -> bytes:
    if event.status_hi in _ONE_DATA_BYTE:
        return bytes([event.as_status_byte(), event.data1])
    return bytes([event.as_status_byte(), event.data1, event.data2])


def _write_track(track: Track, global_end: int | None = None) -> bytes:
    # 稳定排序：先按 tick，同 tick 内按事件类别与原 order；
    # order 只在同 tick 内有意义（不同事件的 order 编号空间不连续），
    # enumerate 的序号作为最终兜底，保证新插入事件也有确定次序。
    ordered = sorted(
        enumerate(track.events),
        key=lambda pair: (pair[1].tick, _event_rank(pair[1]),
                          pair[1].order if pair[1].order >= 0 else 1 << 30,
                          pair[0]),
    )

    body = bytearray()
    last_tick = 0
    local_end = max((e.tick for e in track.events), default=0)
    # EOT 对齐全文件最大刻度，避免短轨提前结束导致播放器收尾。
    final_tick = max(local_end, global_end or 0)

    for _, event in ordered:
        if isinstance(event, MetaEvent) and event.meta_type == 0x2F:
            continue  # EOT 统一在末尾按 global_end 重建
        body += encode_vlq(event.tick - last_tick)
        last_tick = event.tick
        if isinstance(event, ChannelEvent):
            body += _encode_channel(event)
        elif isinstance(event, SysexEvent):
            raw = event.data
            tag = raw[0] if raw and raw[0] in (0xF0, 0xF7) else 0xF0
            payload = raw[1:] if raw and raw[0] in (0xF0, 0xF7) else raw
            body += bytes([tag]) + encode_vlq(len(payload)) + payload
        else:
            body += bytes([0xFF, event.meta_type]) + encode_vlq(len(event.data)) + event.data

    body += encode_vlq(final_tick - last_tick)
    body += bytes([0xFF, 0x2F, 0x00])
    return b"MTrk" + struct.pack(">I", len(body)) + bytes(body)


def write_midi(midi: MidiFile, path: str) -> None:
    global_end = max(
        (e.tick for tr in midi.tracks for e in tr.events
         if not (isinstance(e, MetaEvent) and e.meta_type == 0x2F)),
        default=0)
    out = bytearray(b"MThd")
    out += struct.pack(">IHHH", 6, midi.format_type,
                       len(midi.tracks), midi.division)
    for track in midi.tracks:
        out += _write_track(track, global_end)
    with open(path, "wb") as fh:
        fh.write(bytes(out))
