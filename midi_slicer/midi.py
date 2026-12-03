"""标准 MIDI 文件 (SMF) 的纯标准库解析与写入。

支持:
  * MIDI 文件格式 0 与 1 (格式 2 / SMPTE 刻度给出明确诊断)
  * 节拍刻度 (PPQ, ticks per quarter note)
  * 通道事件 (note on/off、CC、program、aftertouch、pitch bend)
  * running status
  * meta 事件 (tempo 0x51、time signature 0x58、track name 0x03、EOT 0x2F ...)
  * sysex / 系统公共事件的原样保留

所有解析错误都抛出 :class:`MidiParseError` (中文诊断, 带文件/音轨/位置信息);
不支持的计时方式抛出 :class:`UnsupportedTimingError`。
"""

from __future__ import annotations

import dataclasses
import struct
from typing import Optional


# ---------------------------------------------------------------------------
# 诊断与异常
# ---------------------------------------------------------------------------


class MidiError(Exception):
    """MIDI 工具的基础异常。"""

    code = "MIDI-ERROR"


class MidiParseError(MidiError):
    """文件结构损坏或事件不完整, 无法安全解析。"""

    code = "MIDI-PARSE"


class UnsupportedTimingError(MidiError):
    """使用了本工具不支持的计时方式 (如 SMPTE) 或文件格式。"""

    code = "MIDI-TIMING"


# ---------------------------------------------------------------------------
# 数据模型
# ---------------------------------------------------------------------------


@dataclasses.dataclass
class Event:
    """一条已解析的 MIDI 事件, tick 为相对于所属音轨起点的绝对刻度。"""

    tick: int
    seq: int                 # 在所属 MTrk 内的顺序号 (从 0 开始)
    track: int               # 所属 MTrk 的序号 (从 0 开始)
    etype: str               # 'channel' | 'meta' | 'sysex' | 'syscommon'
    status: int = 0          # 完整状态字节 (通道事件为 0x80..0xEF; sysex 为 F0/F7)
    d1: int = 0              # 通道事件第一数据字节
    d2: int = 0              # 通道事件第二数据字节 (单字节事件为 0)
    meta_type: int = 0       # meta 事件类型 (etype == 'meta')
    data: bytes = b""        # meta / sysex 的载荷

    # -- 便捷属性 ---------------------------------------------------------
    @property
    def channel(self) -> Optional[int]:
        if self.etype == "channel":
            return self.status & 0x0F
        return None

    @property
    def high_nibble(self) -> int:
        return self.status >> 4

    @property
    def is_note_on(self) -> bool:
        return self.etype == "channel" and self.high_nibble == 0x9 and self.d2 > 0

    @property
    def is_note_off(self) -> bool:
        """真正的松键: 0x80, 或 velocity=0 的 0x9 (MIDI 惯例)。"""
        if self.etype != "channel":
            return False
        if self.high_nibble == 0x8:
            return True
        if self.high_nibble == 0x9 and self.d2 == 0:
            return True
        return False

    @property
    def pitch(self) -> Optional[int]:
        if self.etype == "channel" and self.high_nibble in (0x8, 0x9, 0xA):
            return self.d1
        return None

    @property
    def velocity(self) -> int:
        return self.d2 if self.high_nibble in (0x8, 0x9) else 0

    @property
    def cc_number(self) -> Optional[int]:
        if self.etype == "channel" and self.high_nibble == 0xB:
            return self.d1
        return None

    @property
    def tempo_us(self) -> Optional[int]:
        if self.etype == "meta" and self.meta_type == 0x51 and len(self.data) == 3:
            return int.from_bytes(self.data, "big")
        return None

    def event_id(self) -> str:
        return f"t{self.track}#{self.seq}"


@dataclasses.dataclass
class Track:
    index: int
    name: Optional[str]
    events: list[Event]
    chunk_length: int


@dataclasses.dataclass
class MidiFile:
    source: str
    fmt: int
    ppq: Optional[int]          # 节拍刻度: 每四分音符 tick 数; SMPTE 时为 None
    smpte: Optional[tuple[int, int]]  # (帧率标称值 24/25/29/30, 每帧 tick 数)
    tracks: list[Track]
    warnings: list[str] = dataclasses.field(default_factory=list)

    def all_events(self) -> list[Event]:
        out: list[Event] = []
        for tr in self.tracks:
            out.extend(tr.events)
        return out

    def merged_events(self) -> list[Event]:
        """跨轨合并后的全局执行顺序: (tick, 音轨序号, 轨内序号)。

        SMF 没有规定跨轨同刻度事件的先后, 这里采用可解释的固定 tie-break:
        先按刻度, 同刻度按 MTrk 在文件中的先后, 再按轨内顺序。
        """
        return sorted(self.all_events(), key=lambda e: (e.tick, e.track, e.seq))


@dataclasses.dataclass
class OutEvent:
    """写入输出文件时的事件: tick + 已编码的事件体 (不含 delta) + 同刻排序号。"""

    tick: int
    body: bytes
    order: int = 0


# ---------------------------------------------------------------------------
# VLQ
# ---------------------------------------------------------------------------


def encode_vlq(value: int) -> bytes:
    if value < 0:
        raise MidiError(f"VLQ 不能为负数: {value}")
    if value == 0:
        return b"\x00"
    chunks: list[int] = []
    while value > 0:
        chunks.append(value & 0x7F)
        value >>= 7
    chunks.reverse()
    out = bytearray()
    for i, b in enumerate(chunks):
        if i < len(chunks) - 1:
            out.append(b | 0x80)
        else:
            out.append(b)
    return bytes(out)


def read_vlq(buf: bytes, pos: int, end: int, where: str = "") -> tuple[int, int]:
    value = 0
    count = 0
    start = pos
    while True:
        if pos >= end:
            raise MidiParseError(
                f"可变长度量 (VLQ) 被截断 {where}: 起始偏移 {start}, 已读到文件/音轨末尾"
            )
        b = buf[pos]
        pos += 1
        count += 1
        if count > 4:
            raise MidiParseError(f"VLQ 超过 4 字节 {where}: 偏移 {start}")
        value = (value << 7) | (b & 0x7F)
        if not (b & 0x80):
            return value, pos


# ---------------------------------------------------------------------------
# 事件体编码辅助
# ---------------------------------------------------------------------------


def channel_body(status_high: int, channel: int, d1: int, d2: Optional[int] = None) -> bytes:
    """构造通道事件体。status_high 取 0x8..0xE (高 nibble)。"""
    if not 0 <= channel <= 15:
        raise MidiError(f"MIDI 声道号越界: {channel}")
    if not 0 <= d1 <= 127:
        raise MidiError(f"通道数据字节越界: {d1}")
    status = (status_high << 4) | channel
    if d2 is None:
        if status_high not in (0xC, 0xD):
            raise MidiError(f"状态 0x{status_high:02X} 需要两个数据字节")
        return bytes([status, d1])
    if not 0 <= d2 <= 127:
        raise MidiError(f"通道数据字节越界: {d2}")
    return bytes([status, d1, d2])


def note_on_body(channel: int, pitch: int, velocity: int) -> bytes:
    return channel_body(0x9, channel, pitch, velocity)


def note_off_body(channel: int, pitch: int, velocity: int = 64) -> bytes:
    return channel_body(0x8, channel, pitch, velocity)


def cc_body(channel: int, cc: int, value: int) -> bytes:
    return channel_body(0xB, channel, cc, value)


def program_body(channel: int, program: int) -> bytes:
    return channel_body(0xC, channel, program)


def meta_body(meta_type: int, data: bytes) -> bytes:
    return b"\xff" + bytes([meta_type]) + encode_vlq(len(data)) + data


def tempo_meta(us_per_quarter: int) -> bytes:
    if not 1 <= us_per_quarter <= 0xFFFFFF:
        raise MidiError(f"tempo 微秒/四分音符越界: {us_per_quarter}")
    return meta_body(0x51, int(us_per_quarter).to_bytes(3, "big"))


def track_name_meta(name: str) -> bytes:
    return meta_body(0x03, name.encode("utf-8", errors="replace"))


def eot_meta() -> bytes:
    return b"\xff\x2f\x00"


# ---------------------------------------------------------------------------
# 解析
# ---------------------------------------------------------------------------

# 各通道状态高 nibble 对应的数据字节数
_CHANNEL_DATA_LEN = {
    0x8: 2,  # Note Off
    0x9: 2,  # Note On
    0xA: 2,  # Polyphonic Key Pressure
    0xB: 2,  # Control Change
    0xC: 1,  # Program Change
    0xD: 1,  # Channel Pressure
    0xE: 2,  # Pitch Bend
}

# 系统公共/实时事件 (0xF1..0xFE) 的固定数据长度
_SYSCOMMON_LEN = {
    0xF1: 1,  # MTC Quarter Frame
    0xF2: 2,  # Song Position Pointer
    0xF3: 1,  # Song Select
    0xF6: 0,  # Tune Request
    0xF8: 0,  # Timing Clock
    0xF9: 0,
    0xFA: 0,  # Start
    0xFB: 0,  # Continue
    0xFC: 0,  # Stop
    0xFD: 0,
    0xFE: 0,  # Active Sensing
}


def parse_midi_bytes(data: bytes, source: str = "<bytes>") -> MidiFile:
    if len(data) < 14 or data[:4] != b"MThd":
        raise MidiParseError(
            f"{source}: 不是标准 MIDI 文件 (缺少 'MThd' 头, 实际开头 {data[:4]!r})"
        )

    header_len = struct.unpack(">I", data[4:8])[0]
    if header_len < 6 or 8 + header_len > len(data):
        raise MidiParseError(
            f"{source}: MThd 头长度异常 ({header_len}), 文件可能被截断"
        )
    fmt, ntrks, division = struct.unpack(">HHH", data[8:14])

    if fmt not in (0, 1):
        raise UnsupportedTimingError(
            f"{source}: 不支持的 MIDI 文件格式 {fmt} (本工具仅支持格式 0/1)"
        )

    ppq: Optional[int] = None
    smpte: Optional[tuple[int, int]] = None
    if division & 0x8000:
        high_signed = division >> 8
        if high_signed & 0x80:
            high_signed -= 0x100
        fps = -high_signed
        tpf = division & 0xFF
        smpte = (fps, tpf)
        fps_label = {24: "24 fps", 25: "25 fps", 29: "29.97 fps (drop)", 30: "30 fps"}.get(
            fps, f"{fps} fps"
        )
        raise UnsupportedTimingError(
            f"{source}: 使用 SMPTE 时间码刻度 ({fps_label}, {tpf} ticks/帧), "
            f"本工具只支持节拍刻度 (PPQ); 请先用 DAW/转换工具改为 PPQ 刻度后再切片"
        )
    ppq = division
    if ppq == 0:
        raise UnsupportedTimingError(f"{source}: 节拍刻度 PPQ=0, 非法")

    pos = 8 + header_len
    tracks: list[Track] = []
    warnings: list[str] = []
    chunk_index = 0

    while pos + 8 <= len(data):
        chunk_id = data[pos : pos + 4]
        chunk_len = struct.unpack(">I", data[pos + 4 : pos + 8])[0]
        body_start = pos + 8
        body_end = body_start + chunk_len
        if body_end > len(data):
            raise MidiParseError(
                f"{source}: 块 {chunk_id!r} (偏移 {pos}) 声明长度 {chunk_len} "
                f"超出文件剩余 {len(data) - body_start} 字节, 文件不完整"
            )
        body = data[body_start:body_end]

        if chunk_id == b"MTrk":
            track = _parse_track(body, len(tracks), source)
            tracks.append(track)
        else:
            warnings.append(
                f"{source}: 跳过未知块 {chunk_id.decode('latin1', 'replace')!r} "
                f"(长度 {chunk_len}, 偏移 {pos})"
            )
        pos = body_end
        chunk_index += 1

    if not tracks:
        raise MidiParseError(f"{source}: 文件中没有任何 MTrk 音轨块")
    if fmt == 0 and len(tracks) != 1:
        warnings.append(
            f"{source}: 格式 0 按规范应只有 1 条 MTrk, 实际有 {len(tracks)} 条; 仍按多轨处理"
        )
    if ntrks != len(tracks):
        warnings.append(
            f"{source}: 头声明音轨数 {ntrks} 与实际 MTrk 数 {len(tracks)} 不一致"
        )

    return MidiFile(source=source, fmt=fmt, ppq=ppq, smpte=smpte, tracks=tracks, warnings=warnings)


def load_midi(path: str) -> MidiFile:
    try:
        with open(path, "rb") as f:
            data = f.read()
    except OSError as e:
        raise MidiError(f"无法读取源文件 {path}: {e}") from e
    return parse_midi_bytes(data, source=path)


def _parse_track(body: bytes, track_index: int, source: str) -> Track:
    events: list[Event] = []
    name: Optional[str] = None
    tick = 0
    seq = 0
    p = 0
    running_status: Optional[int] = None
    n = len(body)

    def err(msg: str) -> MidiParseError:
        return MidiParseError(
            f"{source} 音轨 {track_index} (MTrk#{track_index}) 偏移 {p}: {msg}"
        )

    while p < n:
        delta, p = read_vlq(body, p, n, where=f"音轨{track_index} seq{seq}")
        tick += delta
        if p >= n:
            raise err("delta 之后缺少状态字节, 事件不完整")

        b0 = body[p]
        if b0 & 0x80:
            # 显式状态字节
            status = b0
            p += 1
            if status == 0xFF:
                if p >= n:
                    raise err("meta 事件缺少类型字节")
                meta_type = body[p]
                p += 1
                mlen, p = read_vlq(body, p, n, where=f"meta 0x{meta_type:02X}")
                if p + mlen > n:
                    raise err(f"meta 0x{meta_type:02X} 载荷声明 {mlen} 字节但音轨已结束")
                payload = body[p : p + mlen]
                p += mlen
                ev = Event(tick=tick, seq=seq, track=track_index, etype="meta",
                           status=0xFF, meta_type=meta_type, data=payload)
                if meta_type == 0x03:
                    name = payload.decode("utf-8", errors="replace")
                events.append(ev)
                # meta 不改变通道 running status
            elif status in (0xF0, 0xF7):
                slen, p = read_vlq(body, p, n, where="sysex")
                if p + slen > n:
                    raise err(f"sysex 载荷声明 {slen} 字节但音轨已结束")
                payload = body[p : p + slen]
                p += slen
                events.append(Event(tick=tick, seq=seq, track=track_index,
                                    etype="sysex", status=status, data=payload))
            elif status in _SYSCOMMON_LEN:
                dlen = _SYSCOMMON_LEN[status]
                d1 = d2 = 0
                if dlen >= 1:
                    if p >= n or body[p] & 0x80:
                        raise err(f"系统事件 0x{status:02X} 数据字节不完整")
                    d1 = body[p]
                    p += 1
                if dlen == 2:
                    if p >= n or body[p] & 0x80:
                        raise err(f"系统事件 0x{status:02X} 第二数据字节不完整")
                    d2 = body[p]
                    p += 1
                events.append(Event(tick=tick, seq=seq, track=track_index,
                                    etype="syscommon", status=status, d1=d1, d2=d2))
            elif 0x80 <= status <= 0xEF:
                high = status >> 4
                dlen = _CHANNEL_DATA_LEN.get(high)
                if dlen is None:
                    raise err(f"未知通道状态字节 0x{status:02X}")
                d1, p = _read_data_byte(body, p, n, err, "第一数据字节")
                d2 = 0
                if dlen == 2:
                    d2, p = _read_data_byte(body, p, n, err, "第二数据字节")
                running_status = status
                events.append(Event(tick=tick, seq=seq, track=track_index,
                                    etype="channel", status=status, d1=d1, d2=d2))
            else:
                raise err(f"无法识别的状态字节 0x{status:02X}")
        else:
            # running status: b0 本身就是第一个数据字节
            if running_status is None:
                raise err("遇到数据字节但此前没有通道状态 (running status 无来源)")
            status = running_status
            high = status >> 4
            dlen = _CHANNEL_DATA_LEN.get(high)
            if dlen is None:
                raise err(f"running status 0x{status:02X} 未知")
            d1 = b0
            p += 1
            if d1 & 0x80:
                raise err("数据字节带有最高位, 事件结构损坏")
            d2 = 0
            if dlen == 2:
                if p >= n or body[p] & 0x80:
                    raise err("running status 第二数据字节不完整或非法")
                d2 = body[p]
                p += 1
            events.append(Event(tick=tick, seq=seq, track=track_index,
                                etype="channel", status=status, d1=d1, d2=d2))
        seq += 1

    if not any(e.etype == "meta" and e.meta_type == 0x2F for e in events):
        # 不致命: 有些工具不写 EOT, 但给出可诊断信息
        pass
    return Track(index=track_index, name=name, events=events, chunk_length=len(body))


def _read_data_byte(body: bytes, p: int, n: int, err, what: str) -> tuple[int, int]:
    if p >= n:
        raise err(f"{what}缺失, 事件不完整")
    b = body[p]
    if b & 0x80:
        raise err(f"{what} 0x{b:02X} 带有状态位, 事件结构损坏")
    return b, p + 1


# ---------------------------------------------------------------------------
# 写入
# ---------------------------------------------------------------------------


def encode_track(events: list[OutEvent], end_tick: Optional[int] = None) -> bytes:
    """把 OutEvent 列表编码成一个 MTrk 块的内容 (不含块头)。

    事件按 (tick, order) 排序; 若提供 end_tick, 自动在该刻度追加 EOT。
    """
    evs = sorted(events, key=lambda e: (e.tick, e.order))
    if end_tick is not None and not any(
        e.body == eot_meta() and e.tick >= end_tick for e in evs
    ):
        evs.append(OutEvent(tick=end_tick, body=eot_meta(), order=10**9))
        evs.sort(key=lambda e: (e.tick, e.order))

    out = bytearray()
    prev_tick = 0
    for ev in evs:
        if ev.tick < prev_tick:
            raise MidiError(f"音轨事件刻度倒退: {ev.tick} < {prev_tick}")
        out += encode_vlq(ev.tick - prev_tick)
        out += ev.body
        prev_tick = ev.tick
    return bytes(out)


def midi_bytes(ppq: int, tracks: list[list[OutEvent]], fmt: int = 1,
               end_ticks: Optional[list[Optional[int]]] = None) -> bytes:
    """组装完整 SMF 字节。tracks 为每条音轨的 OutEvent 列表。"""
    if not ppq or ppq < 1 or ppq > 0x7FFF:
        raise MidiError(f"PPQ 非法: {ppq}")
    if fmt not in (0, 1):
        raise MidiError(f"写出仅支持格式 0/1, 得到 {fmt}")
    if fmt == 0 and len(tracks) != 1:
        raise MidiError("格式 0 只能有一条音轨")
    if end_ticks is None:
        end_ticks = [None] * len(tracks)

    header = b"MThd" + struct.pack(">IHHH", 6, fmt, len(tracks), ppq)
    chunks = bytearray(header)
    for evs, end_tick in zip(tracks, end_ticks):
        body = encode_track(evs, end_tick=end_tick)
        chunks += b"MTrk" + struct.pack(">I", len(body)) + body
    return bytes(chunks)


def write_midi(path: str, ppq: int, tracks: list[list[OutEvent]], fmt: int = 1,
               end_ticks: Optional[list[Optional[int]]] = None) -> None:
    data = midi_bytes(ppq, tracks, fmt=fmt, end_ticks=end_ticks)
    with open(path, "wb") as f:
        f.write(data)
