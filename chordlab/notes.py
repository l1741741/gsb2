"""音名、MIDI 编号与调音参考。

约定科学音高记法：MIDI 69 = A4 = 440 Hz（默认），MIDI 60 = C4。
整体调音偏移以「音分」(cents) 给出：有效 A4 = a4 * 2**(cents/1200)。
"""

from __future__ import annotations

import math
from dataclasses import dataclass

# 升号音名（与黑键一致，报告里不使用降号）
PITCH_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]

# 24 个三和弦标签的内部键：(根音音级 0..11, 性质 'maj'|'min')
QUALITY_INTERVALS = {
    "maj": (0, 4, 7),   # 大三和弦：根音、大三度、纯五度
    "min": (0, 3, 7),   # 小三和弦：根音、小三度、纯五度
}

NO_CHORD = "N"  # 无和弦（静音/单音/证据不足等非三和弦稳定段）


@dataclass(frozen=True)
class Tuning:
    """调音参考。"""

    a4: float = 440.0          # A4 频率（Hz），统一参考
    tune_cents: float = 0.0    # 整体调音偏移（音分）

    @property
    def a4_effective(self) -> float:
        return self.a4 * (2.0 ** (self.tune_cents / 1200.0))

    def midi_to_freq(self, midi: float) -> float:
        """MIDI 编号（可为小数）-> 频率 Hz。"""
        return self.a4_effective * (2.0 ** ((midi - 69.0) / 12.0))

    def freq_to_midi(self, freq: float) -> float:
        """频率 -> 小数 MIDI 编号。"""
        return 69.0 + 12.0 * math.log2(freq / self.a4_effective)

    def nearest_midi(self, freq: float) -> int:
        return int(round(self.freq_to_midi(freq)))


def midi_to_name(midi: int) -> str:
    """整数 MIDI -> 科学音高名，例如 60 -> 'C4'，48 -> 'C3'。"""
    midi = int(round(midi))
    pc = midi % 12
    octave = midi // 12 - 1
    return f"{PITCH_NAMES[pc]}{octave}"


def pitch_class_name(pc: int) -> str:
    return PITCH_NAMES[int(pc) % 12]


def label_key(root_pc: int, quality: str) -> str:
    return f"{PITCH_NAMES[root_pc % 12]}:{quality}"


def label_display(key: str) -> str:
    """内部标签 -> 中文展示名，例如 'C:maj' -> 'C 大三'。"""
    if key == NO_CHORD:
        return "无和弦"
    pc_name, quality = key.split(":")
    return f"{pc_name} {'大三' if quality == 'maj' else '小三'}"


def label_short(key: str) -> str:
    """紧凑标签，例如 'Cmaj' / 'Cmin' / 'N'。"""
    if key == NO_CHORD:
        return "N"
    pc_name, quality = key.split(":")
    return f"{pc_name}{'maj' if quality == 'maj' else 'min'}"


def parse_note_name(text: str) -> int:
    """解析 'C4'、'A#3'、'Bb4' 之类音名为 MIDI（供合成小样参数使用）。"""
    text = text.strip()
    if len(text) < 2:
        raise ValueError(f"无法解析音名: {text!r}")
    # 处理降号
    if text[1] in ("b", "B") and text[0] in PITCH_NAMES:
        pc = PITCH_NAMES.index(text[0]) - 1
        octave_part = text[2:]
    elif text[1] == "#":
        pc = PITCH_NAMES.index(text[:2])
        octave_part = text[2:]
    else:
        pc = PITCH_NAMES.index(text[0])
        octave_part = text[1:]
    octave = int(octave_part)
    return (octave + 1) * 12 + pc
