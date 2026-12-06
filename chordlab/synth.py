"""自带合成键盘小样：确定性的加性合成「电钢琴」音色。

时间线覆盖任务要求的全部情形（默认 44.1 kHz、A4=440、无调音偏移）：

- A1/A2/A3：同一个 C 大三和弦的三种低音位置
  （C3 根音位置 / E3 第一转位 / G3 第二转位），
  每个和弦的三个键按先后错开约 220 ms 起奏，节拍末尾一起释放；
- B：C 大三 -> G 大三 的两个和弦交接，起奏与前和弦释放有 ~200 ms 短重叠；
- C：交接后只剩一个 A4 单音。

同时写出 manifest（合成参数 + 期望区段），供 ``chordlab verify``
从合成参数与原波形双向复核稳定段、转位低音和试听边界。
"""

from __future__ import annotations

import json
import math
import os
from dataclasses import asdict, dataclass, field
from typing import Dict, List, Optional

from .notes import Tuning, midi_to_name, parse_note_name
from .wavio import write_wav

DEFAULT_SR = 44100
DEFAULT_TOTAL_S = 23.6
INHARMONICITY_B = 0.00008   # 轻微钢琴式不谐和
HARMONICS = 7
HARM_AMP_DECAY = 1.25
ATTACK_S = 0.012
DECAY_TAU_S = 2.4           # 持音期间指数衰减时间常数
RELEASE_TAU_DIV = 3.0        # 释放段在 rel 时长内衰减到约 5%


@dataclass
class NoteEvent:
    id: str
    name: str
    midi: int
    start_s: float       # 起奏时刻
    release_s: float     # 开始释放时刻（节拍末尾）
    release_tail_s: float  # 释放尾部时长
    velocity: float = 0.9
    role: str = "chord"  # bass | chord | single
    section: str = ""

    @property
    def end_s(self) -> float:
        return self.release_s + self.release_tail_s


@dataclass
class SectionExpectation:
    id: str
    title: str
    kind: str                 # inversion | handoff | single | silence
    label_key: Optional[str]   # 期望推断和弦（单音为 N）
    bass_midi: Optional[int]   # 期望听到的最低有效音
    bass_name: Optional[str]
    window_start_s: float      # 稳定证据应覆盖的核对窗口
    window_end_s: float
    attack_span_s: tuple       # 该组键音起奏跨度
    notes: List[str] = field(default_factory=list)


def _note(nid: str, name: str, start: float, release: float,
          role: str, section: str, tail: float = 0.30, vel: float = 0.9) -> NoteEvent:
    return NoteEvent(
        id=nid, name=name, midi=parse_note_name(name),
        start_s=start, release_s=release, release_tail_s=tail,
        velocity=vel, role=role, section=section,
    )


def build_plan(tune_cents: float = 0.0, a4: float = 440.0,
               total_s: float = DEFAULT_TOTAL_S) -> Dict[str, object]:
    """构造小样的完整演奏计划（时间均为秒）。"""
    notes: List[NoteEvent] = []

    # ---- A1：C 大三，根音位置 C3-E3-G3，错开起奏，3.55 一起释放 ----
    sec = "A1_c_root"
    notes += [
        _note("A1-bass-C3", "C3", 1.00, 3.55, "bass", sec),
        _note("A1-mid-E3", "E3", 1.22, 3.55, "chord", sec),
        _note("A1-top-G3", "G3", 1.44, 3.55, "chord", sec),
    ]

    # ---- A2：C 大三第一转位，最低音 E3（E3-G3-C4）----
    sec = "A2_c_first_inv"
    notes += [
        _note("A2-bass-E3", "E3", 4.50, 7.05, "bass", sec),
        _note("A2-mid-G3", "G3", 4.72, 7.05, "chord", sec),
        _note("A2-top-C4", "C4", 4.94, 7.05, "chord", sec),
    ]

    # ---- A3：C 大三第二转位，最低音 G3（G3-C4-E4）----
    sec = "A3_c_second_inv"
    notes += [
        _note("A3-bass-G3", "G3", 8.00, 10.55, "bass", sec),
        _note("A3-mid-C4", "C4", 8.22, 10.55, "chord", sec),
        _note("A3-top-E4", "E4", 8.44, 10.55, "chord", sec),
    ]

    # ---- B：C 大三 -> G 大三交接；G 的首音 15.10 早于 C 释放 15.30 ----
    sec = "B_handoff_C_G"
    notes += [
        _note("B-C-C4", "C4", 12.50, 15.30, "chord", sec),
        _note("B-C-E4", "E4", 12.72, 15.30, "chord", sec),
        _note("B-C-G4", "G4", 12.94, 15.30, "chord", sec, tail=0.35),
        _note("B-G-bass-G3", "G3", 15.10, 17.90, "bass", sec),
        _note("B-G-B3", "B3", 15.32, 17.90, "chord", sec),
        _note("B-G-D4", "D4", 15.54, 17.90, "chord", sec, tail=0.35),
    ]

    # ---- C：交接后只剩 A4 单音 ----
    sec = "C_single_A4"
    notes.append(_note("C-single-A4", "A4", 19.80, 22.00, "single", sec, tail=0.40, vel=0.95))

    sections = [
        SectionExpectation(
            id="head_silence", title="开头静音", kind="silence",
            label_key=None, bass_midi=None, bass_name=None,
            window_start_s=0.1, window_end_s=0.8, attack_span_s=(0.0, 0.0), notes=[],
        ),
        SectionExpectation(
            id="A1", title="C 大三 · 根音位置（低音 C3）", kind="inversion",
            label_key="C:maj", bass_midi=parse_note_name("C3"), bass_name="C3",
            window_start_s=1.7, window_end_s=3.4, attack_span_s=(1.00, 1.44),
            notes=["C3", "E3", "G3"],
        ),
        SectionExpectation(
            id="A2", title="C 大三 · 第一转位（低音 E3）", kind="inversion",
            label_key="C:maj", bass_midi=parse_note_name("E3"), bass_name="E3",
            window_start_s=5.2, window_end_s=6.9, attack_span_s=(4.50, 4.94),
            notes=["E3", "G3", "C4"],
        ),
        SectionExpectation(
            id="A3", title="C 大三 · 第二转位（低音 G3）", kind="inversion",
            label_key="C:maj", bass_midi=parse_note_name("G3"), bass_name="G3",
            window_start_s=8.7, window_end_s=10.4, attack_span_s=(8.00, 8.44),
            notes=["G3", "C4", "E4"],
        ),
        SectionExpectation(
            id="B_C", title="交接前 C 大三（C4 位置）", kind="handoff",
            label_key="C:maj", bass_midi=parse_note_name("C4"), bass_name="C4",
            window_start_s=13.2, window_end_s=14.9, attack_span_s=(12.50, 12.94),
            notes=["C4", "E4", "G4"],
        ),
        SectionExpectation(
            id="B_G", title="交接后 G 大三（低音 G3，与 C 短重叠）", kind="handoff",
            label_key="G:maj", bass_midi=parse_note_name("G3"), bass_name="G3",
            window_start_s=15.8, window_end_s=17.6, attack_span_s=(15.10, 15.54),
            notes=["G3", "B3", "D4"],
        ),
        SectionExpectation(
            id="C", title="剩单音 A4（无和弦）", kind="single",
            label_key="N", bass_midi=parse_note_name("A4"), bass_name="A4",
            window_start_s=20.1, window_end_s=21.7, attack_span_s=(19.80, 19.80),
            notes=["A4"],
        ),
        SectionExpectation(
            id="tail_silence", title="结尾静音（用于首尾留量夹取复核）", kind="silence",
            label_key=None, bass_midi=None, bass_name=None,
            window_start_s=22.7, window_end_s=23.4, attack_span_s=(0.0, 0.0), notes=[],
        ),
    ]

    return {
        "sample_rate": DEFAULT_SR,
        "a4": a4,
        "tune_cents": tune_cents,
        "total_s": total_s,
        "inharmonicity_b": INHARMONICITY_B,
        "harmonics": HARMONICS,
        "harm_amp_decay": HARM_AMP_DECAY,
        "attack_s": ATTACK_S,
        "decay_tau_s": DECAY_TAU_S,
        "notes": [asdict(n) for n in notes],
        "sections": [asdict(s) for s in sections],
    }


def _envelope(t: float, ev: NoteEvent) -> float:
    """单音幅度包络：起音 -> 指数衰减持音 -> 释放指数收尾。"""
    if t < ev.start_s or t > ev.end_s:
        return 0.0
    attack_end = ev.start_s + ATTACK_S
    if t < attack_end:
        return ev.velocity * max(0.0, (t - ev.start_s) / ATTACK_S)
    level = ev.velocity * math.exp(-(t - attack_end) / DECAY_TAU_S)
    if t >= ev.release_s:
        release_level = ev.velocity * math.exp(-(ev.release_s - attack_end) / DECAY_TAU_S)
        k = (t - ev.release_s) / ev.release_tail_s
        level = release_level * math.exp(-RELEASE_TAU_DIV * k)
    return level


def render(plan: Dict[str, object]) -> List[float]:
    """按计划渲染为 [-1,1] 浮点单声道波形（未归一化前的叠加结果再统一归一）。"""
    sr = int(plan["sample_rate"])
    total = float(plan["total_s"])
    n = int(round(total * sr))
    buf = [0.0] * n
    tuning = Tuning(a4=float(plan["a4"]), tune_cents=float(plan["tune_cents"]))
    b_inh = float(plan["inharmonicity_b"])
    h_count = int(plan["harmonics"])
    decay = float(plan["harm_amp_decay"])

    for nd in plan["notes"]:
        ev = NoteEvent(**nd)
        f0 = tuning.midi_to_freq(ev.midi)
        i0 = max(0, int(math.floor(ev.start_s * sr)))
        i1 = min(n, int(math.ceil(ev.end_s * sr)) + 1)
        # 预计算各次泛音频率与幅度
        partials = []
        for h in range(1, h_count + 1):
            fh = f0 * h * math.sqrt(1.0 + b_inh * h * h)
            amp = (h ** (-decay))
            partials.append((fh, amp))
        for i in range(i0, i1):
            t = i / sr
            env = _envelope(t, ev)
            if env <= 1e-6:
                continue
            s = 0.0
            for fh, amp in partials:
                s += amp * math.sin(2.0 * math.pi * fh * t)
            buf[i] += env * s
    # 统一归一到 0.85 峰值，给 16-bit 量化留余量
    peak = max((abs(x) for x in buf), default=0.0)
    if peak > 1e-9:
        g = 0.85 / peak
        buf = [x * g for x in buf]
    return buf


def generate_demo(out_wav: str, manifest_path: Optional[str] = None,
                 tune_cents: float = 0.0, a4: float = 440.0,
                 total_s: float = DEFAULT_TOTAL_S) -> Dict[str, object]:
    """生成小样 WAV 与 manifest，返回 plan（含渲染参数）。"""
    plan = build_plan(tune_cents=tune_cents, a4=a4, total_s=total_s)
    samples = render(plan)
    os.makedirs(os.path.dirname(os.path.abspath(out_wav)), exist_ok=True)
    write_wav(out_wav, samples, int(plan["sample_rate"]))
    if manifest_path is None:
        manifest_path = os.path.splitext(out_wav)[0] + ".manifest.json"
    manifest = dict(plan)
    manifest["wav"] = os.path.basename(out_wav)
    manifest["peak_target"] = 0.85
    with open(manifest_path, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=2)
    return manifest
