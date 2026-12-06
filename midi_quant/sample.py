"""脚本生成的小样 MIDI，覆盖需求中的全部边界情形。

文件（PPQ=480，1 型）内容：
- 轨 0：节拍信息。120 BPM 起步，第 4 拍切到 96 BPM（两种速度）；4/4 拍号。
- 轨 1：键盘（声道 1）。半拍摇摆目标、故意没弹齐的音头、
  同声道同音高重叠、过短音、制音踏板 CC64 与渐强 CC11。
- 轨 2：鼓（声道 10）。整拍底鼓/军鼓，默认不选它做量化，验证原样保留。

另写出合并后的 0 型版本，验证 0 型读取与处理。
"""

from __future__ import annotations

from .midi_io import (
    CC, NOTE_OFF, NOTE_ON, ChannelEvent, MetaEvent, MidiFile, Track,
)

PPQ = 480


def _tempo_meta(tick: int, bpm: float) -> MetaEvent:
    us = round(60_000_000 / bpm)
    return MetaEvent(tick, 0x51, us.to_bytes(3, "big"))


def _time_sig(tick: int, numerator: int, denominator: int) -> MetaEvent:
    return MetaEvent(tick, 0x58,
                     bytes([numerator, denominator.bit_length() - 1, 24, 8]))


def _note(tick: int, ch: int, pitch: int, length: int, vel: int = 90,
          order_start: int = 0) -> tuple[ChannelEvent, ChannelEvent]:
    on = ChannelEvent(tick, NOTE_ON, ch, pitch, vel, order_start)
    off = ChannelEvent(tick + length, NOTE_OFF, ch, pitch, 0, order_start + 1)
    return on, off


def _cc(tick: int, ch: int, cc: int, value: int, order: int) -> ChannelEvent:
    return ChannelEvent(tick, CC, ch, cc, value, order)


def build_sample() -> MidiFile:
    conductor = Track()
    keyboard = Track()
    drums = Track()

    # ---- 轨 0：拍速 / 拍号 -------------------------------------------------
    conductor.events += [
        MetaEvent(0, 0x03, "conductor".encode()),
        _time_sig(0, 4, 4),
        _tempo_meta(0, 120.0),
        _tempo_meta(4 * PPQ, 96.0),       # 第 5 拍起两种速度
    ]

    # ---- 轨 1：键盘，声道 0（显示为声道 1） --------------------------------
    kb: list = []
    order = 0

    def add_note(beat: float, pitch: int, beats: float, vel: int = 90):
        nonlocal order
        on, off = _note(round(beat * PPQ), 0, pitch, round(beats * PPQ),
                        vel, order)
        kb.extend((on, off))
        order += 2

    # 整拍上的音（基本不动）
    add_note(0.0, 60, 0.9)
    # 反拍“没弹齐”：0.5 拍位置偏前 35 tick，0.62 摇摆网格应把它往后拉
    add_note(0.5 - 35 / PPQ, 64, 0.45)
    # 下一整拍同样偏后 30 tick
    add_note(1.0 + 30 / PPQ, 67, 0.9)
    # 第二个反拍偏前 40 tick（swing 落点 = 0.62 拍 ≈ tick 298）
    add_note(1.5 - 40 / PPQ, 65, 0.4)
    # 同音高重叠：62 在 tick 960 起，前一个 62 还没松手
    add_note(2.0, 62, 1.0)
    add_note(2.4, 62, 0.8)
    # 过短音（仅 40 tick），用于最短长度诊断
    add_note(3.0, 72, 40 / PPQ)
    # 跨越踏板松开的长音：踏板在 tick 1680 松开，该音区间覆盖它
    add_note(3.2, 69, 1.4)
    # 速度切换后（96 BPM 区域）的摇摆反拍
    add_note(4.5 - 25 / PPQ, 64, 0.45)
    add_note(5.0 + 20 / PPQ, 67, 0.9)
    # 等距离落点测试音：swing=0.62 时第 8 拍反拍在 tick 3658，
    # 下一整拍在 3840，中点 3749 距两侧等距，验证 earlier/later 裁决
    add_note(3749 / PPQ, 71, 0.4)

    # 踏板 CC64：tick 1560 踩下，tick 1680 松开（69 号音跨过该时刻）
    kb.append(_cc(1560, 0, 64, 127, order)); order += 1
    kb.append(_cc(1680, 0, 64, 0, order)); order += 1
    # 渐强 CC11 与音量 CC7，必须原样保留时间
    kb.append(_cc(0, 0, 11, 70, order)); order += 1
    kb.append(_cc(2 * PPQ, 0, 11, 100, order)); order += 1
    kb.append(_cc(0, 0, 7, 100, order)); order += 1
    kb.append(MetaEvent(0, 0x03, "keyboard".encode()))
    keyboard.events = sorted(kb, key=lambda e: (e.tick, e.order))

    # ---- 轨 2：鼓，声道 9（显示为声道 10），默认不选中 ---------------------
    d: list = []
    order = 0
    for beat in range(8):
        on, off = _note(beat * PPQ, 9, 36, 20, 110, order)  # 底鼓
        d.extend((on, off)); order += 2
    for beat in (1, 3, 5, 7):
        on, off = _note(beat * PPQ, 9, 38, 20, 100, order)  # 军鼓
        d.extend((on, off)); order += 2
    d.append(MetaEvent(0, 0x03, "drums".encode()))
    drums.events = sorted(d, key=lambda e: (e.tick, e.order))

    return MidiFile(1, PPQ, [conductor, keyboard, drums])


def to_type_zero(midi: MidiFile) -> MidiFile:
    """把 1 型样例合并成 0 型单轨，事件按刻度稳定排序。"""
    merged: list = []
    for track in midi.tracks:
        merged.extend(e.copy() for e in track.events)
    merged.sort(key=lambda e: (e.tick, e.order))
    return MidiFile(0, midi.division, [Track(merged)])
