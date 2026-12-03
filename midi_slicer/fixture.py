"""生成用于验证切片工具的练习轨素材 (纯标准库写出)。

一份多轨 Type-1 素材 ``fixture_practice.mid`` (PPQ=480) 同时覆盖五个检查点:

1. 变速点: conductor 轨在 tick 1920 (120→80 BPM)、2880 (→100)、3840 (→120) 有速度事件;
2. 跨起点踏板: 踏板在 tick 240 踩下 (片段 01 起点 A=480 之前), C4 在 tick 360 松键
   但被踏板保持, 踏板直到 tick 1440 才抬起; 另有 D4 从 tick 120 一直按到 2160 (跨起点长音);
3. 同音重复按下: G4 在 720 按下后, 960 未松键再次按下, 1200/1560 两次结束 (FIFO 配对);
   A3 在 2520/2700 重复、2880/3060 结束 (无踏板干扰的干净重复);
4. 恰好落在片尾的松键: F4 松键恰在 tick 2400 (= 片段01 右端, 不含),
   B4 松键恰在 3360 (= 片段02 右端), 终止和弦三个音与踏板抬起恰在 3840 (= 片段03/04 右端);
5. 多轨/声道分离: conductor 轨只含节拍信息; Piano 在 MIDI 声道 1 (0-based 0),
   Bass 在 MIDI 声道 2 (0-based 1), 可按声道排除。

同时写出:
  * ``fixture_type0.mid`` —— 全部事件合并进单轨的 Type-0 版本;
  * ``segments.json`` —— 与 CLI --plan 兼容的四段切片计划 (含检查点说明);
  * ``diagnostics/bad_smpte.mid`` / ``bad_format2.mid`` / ``bad_truncated.mid``
    / ``unmatched_release.mid`` —— 用于验证明确诊断。

运行: ``python3 -m midi_slicer.fixture --outdir midi_slicer/examples``
"""

from __future__ import annotations

import argparse
import json
import os
import struct

from .midi import (
    OutEvent,
    cc_body,
    meta_body,
    midi_bytes,
    note_off_body,
    note_on_body,
    program_body,
    tempo_meta,
    track_name_meta,
    write_midi,
)

PPQ = 480

# ---- 设计刻度 (单一事实来源, verify.py 也引用) -----------------------------
T = {
    "pedal_down_cross": 240,
    "c4_on": 0, "c4_off_key": 360, "pedal_up_cross": 1440,
    "d4_on": 120, "d4_off": 2160,
    "g4_on1": 720, "g4_on2": 960, "g4_off1": 1200, "g4_off2": 1560,
    "f4_on": 1680, "f4_off_end": 2400,
    "tempo1": 1920, "tempo1_bpm": 80,
    "e4_on": 1920, "e4_off": 2160,
    "tempo2": 2880, "tempo2_bpm": 100,
    "a3_on1": 2520, "a3_on2": 2700, "a3_off1": 2880, "a3_off2": 3060,
    "b4_on": 3120, "b4_off_end": 3360,
    "chord": 3600, "chord_off_end": 3840,
    "tempo3": 3840, "tempo3_bpm": 120,
    "file_end": 3840,
}

SEGMENTS = [
    {
        "name": "01_cross_start_pedal",
        "start": 480, "end": 2400, "channels": None,
        "purpose": "跨起点踏板保持的 C4 + 跨起点长音 D4 + tick1920 变速点 + 恰在片尾 2400 的 F4 松键",
        "expect_duration_seconds": 2.25,
    },
    {
        "name": "02_repress_tempo_end",
        "start": 1680, "end": 3360, "channels": None,
        "purpose": "A3 同音重复按下(FIFO) + 2880 变速点 + 恰在片尾 3360 的 B4 松键 + 贝斯同区间事件",
        "expect_duration_seconds": 2.35,
    },
    {
        "name": "03_piano_ch1_only",
        "start": 0, "end": 3840, "channels": [1],
        "purpose": "只保留 MIDI 声道 1 (钢琴), 排除 MIDI 声道 2 (贝斯); 片尾和弦与踏板恰好落在 3840",
        "expect_duration_seconds": 4.7,
    },
    {
        "name": "04_bass_ch2_only",
        "start": 0, "end": 3840, "channels": [2],
        "purpose": "只保留 MIDI 声道 2 (贝斯), 验证声道过滤与各声道独立边界补事件",
        "expect_duration_seconds": 4.7,
    },
]


class _TrackBuilder:
    """按期望执行顺序追加事件, order 即追加序号 (同刻度保持书写次序)。"""

    def __init__(self, name: str):
        self.events: list[OutEvent] = []
        self._i = 0
        self.add(0, track_name_meta(name))

    def add(self, tick: int, body: bytes) -> None:
        self.events.append(OutEvent(tick=tick, body=body, order=self._i))
        self._i += 1

    def meta(self, tick: int, meta_type: int, data: bytes) -> None:
        self.add(tick, meta_body(meta_type, data))

    def note_on(self, tick: int, ch: int, pitch: int, vel: int) -> None:
        self.add(tick, note_on_body(ch, pitch, vel))

    def note_off(self, tick: int, ch: int, pitch: int, vel: int = 64) -> None:
        self.add(tick, note_off_body(ch, pitch, vel))

    def cc(self, tick: int, ch: int, cc: int, value: int) -> None:
        self.add(tick, cc_body(ch, cc, value))

    def program(self, tick: int, ch: int, program: int) -> None:
        self.add(tick, program_body(ch, program))


def build_conductor() -> _TrackBuilder:
    tb = _TrackBuilder("Conductor (tempo/time)")
    tb.meta(0, 0x51, (500_000).to_bytes(3, "big"))          # 120 BPM
    tb.meta(0, 0x58, bytes([4, 2, 24, 8]))                 # 4/4
    tb.meta(T["tempo1"], 0x51, int(60_000_000 / T["tempo1_bpm"]).to_bytes(3, "big"))  # 750000
    tb.meta(T["tempo2"], 0x51, int(60_000_000 / T["tempo2_bpm"]).to_bytes(3, "big"))  # 600000
    tb.meta(T["tempo3"], 0x51, int(60_000_000 / T["tempo3_bpm"]).to_bytes(3, "big"))  # 500000
    return tb


def build_piano() -> _TrackBuilder:
    ch = 0  # MIDI 声道 1
    tb = _TrackBuilder("Piano (MIDI ch1)")
    tb.program(0, ch, 0)          # Acoustic Grand Piano
    tb.cc(0, ch, 7, 100)          # Volume
    tb.cc(0, ch, 11, 112)         # Expression
    tb.cc(0, ch, 10, 64)          # Pan center

    # --- 跨起点踏板 + 跨起点长音 ---
    tb.note_on(T["c4_on"], ch, 60, 92)        # C4
    tb.note_on(T["d4_on"], ch, 62, 80)        # D4 长音 (起点 480 时仍按住)
    tb.cc(T["pedal_down_cross"], ch, 64, 127) # 踏板在切片起点前踩下
    tb.note_off(T["c4_off_key"], ch, 60, 64)  # C4 松键但踏板保持
    # --- 同音重复按下 (G4) ---
    tb.note_on(T["g4_on1"], ch, 67, 70)
    tb.note_on(T["g4_on2"], ch, 67, 100)      # 未松键再次按下
    tb.note_off(T["g4_off1"], ch, 67, 60)     # FIFO -> 闭合第一次
    tb.cc(T["pedal_up_cross"], ch, 64, 0)     # 踏板抬起: 释放 C4 与被踏板保持的 G4#1
    tb.note_off(T["g4_off2"], ch, 67, 64)     # 闭合第二次
    # --- 片段01 片尾精确松键 F4 ---
    tb.note_on(T["f4_on"], ch, 65, 88)
    # --- 变速点同刻的 E4 ---
    tb.note_on(T["e4_on"], ch, 64, 95)
    tb.note_off(T["d4_off"], ch, 62, 66)      # D4 长音结束
    tb.note_off(T["e4_off"], ch, 64, 64)
    tb.note_off(T["f4_off_end"], ch, 65, 72)  # 恰在 2400 (= 片段01 右端)
    # --- 干净的同音重复 (A3) ---
    tb.note_on(T["a3_on1"], ch, 57, 75)
    tb.note_on(T["a3_on2"], ch, 57, 95)
    tb.note_off(T["a3_off1"], ch, 57, 60)
    tb.note_off(T["a3_off2"], ch, 57, 64)
    # --- 片段02 片尾精确松键 B4 ---
    tb.note_on(T["b4_on"], ch, 71, 85)
    tb.note_off(T["b4_off_end"], ch, 71, 70)  # 恰在 3360
    # --- 终止和弦 + 踏板, 全部结束事件恰在 3840 ---
    tb.cc(T["chord"], ch, 64, 127)
    tb.note_on(T["chord"], ch, 72, 90)        # C5
    tb.note_on(T["chord"], ch, 76, 85)        # E5
    tb.note_on(T["chord"], ch, 79, 80)       # G5
    tb.note_off(T["chord_off_end"], ch, 72, 68)
    tb.note_off(T["chord_off_end"], ch, 76, 66)
    tb.note_off(T["chord_off_end"], ch, 79, 64)
    tb.cc(T["chord_off_end"], ch, 64, 0)
    return tb


def build_bass() -> _TrackBuilder:
    ch = 1  # MIDI 声道 2
    tb = _TrackBuilder("Bass (MIDI ch2)")
    tb.program(0, ch, 32)         # Acoustic Bass (0-based 32)
    tb.cc(0, ch, 7, 90)
    tb.note_on(0, ch, 33, 100)    # A1
    tb.note_off(480, ch, 33, 64)
    tb.note_on(960, ch, 40, 95)   # E2
    tb.note_off(1440, ch, 40, 64)
    tb.note_on(1920, ch, 33, 100) # A1
    tb.note_off(2400, ch, 33, 64)
    tb.note_on(2880, ch, 41, 95)  # F2
    tb.note_off(3360, ch, 41, 64)
    tb.note_on(3600, ch, 43, 90)  # G2
    tb.note_off(T["chord_off_end"], ch, 43, 64)
    return tb


def build_type1_bytes() -> bytes:
    tracks = [build_conductor().events, build_piano().events, build_bass().events]
    return midi_bytes(PPQ, tracks, fmt=1, end_ticks=[T["file_end"]] * 3)


def build_type0_bytes() -> bytes:
    """把三条轨的事件按 (tick, 源轨序, 轨内序) 合并成单轨 Type-0。"""
    raw: list[tuple[int, bytes, int, int]] = []
    for ti, builder in enumerate([build_conductor(), build_piano(), build_bass()]):
        for si, ev in enumerate(builder.events):
            raw.append((ev.tick, ev.body, ti, si))
    raw.sort(key=lambda x: (x[0], x[2], x[3]))
    events = [OutEvent(tick=t, body=b, order=i) for i, (t, b, _, _) in enumerate(raw)]
    return midi_bytes(PPQ, [events], fmt=0, end_ticks=[T["file_end"]])


def _write_raw_chunk_file(path: str, header: bytes, track_bodies: list[bytes]) -> None:
    data = bytearray(header)
    for body in track_bodies:
        data += b"MTrk" + struct.pack(">I", len(body)) + body
    with open(path, "wb") as f:
        f.write(bytes(data))


def build_diagnostic_files(dirpath: str) -> list[str]:
    os.makedirs(dirpath, exist_ok=True)
    written: list[str] = []

    # 1) SMPTE 计时 (division 高位置 1; 高字节作为有符号数 = -24 => 24fps; 低字节 80 ticks/frame)
    smpte_header = b"MThd" + struct.pack(">IHHH", 6, 1, 1, 0xE850)
    smpte_track = b"\x00\xff\x2f\x00"
    p = os.path.join(dirpath, "bad_smpte.mid")
    _write_raw_chunk_file(p, smpte_header, [smpte_track])
    written.append(p)

    # 2) 不支持的格式 2
    fmt2_header = b"MThd" + struct.pack(">IHHH", 6, 2, 1, PPQ)
    fmt2_track = b"\x00\xff\x2f\x00"
    p = os.path.join(dirpath, "bad_format2.mid")
    _write_raw_chunk_file(p, fmt2_header, [fmt2_track])
    written.append(p)

    # 3) 截断的事件: delta=0 + Note On 状态 + 只有一个数据字节
    trunc_header = b"MThd" + struct.pack(">IHHH", 6, 1, 1, PPQ)
    trunc_track = b"\x00\x90\x3c"   # 缺第二数据字节
    p = os.path.join(dirpath, "bad_truncated.mid")
    _write_raw_chunk_file(p, trunc_header, [trunc_track])
    written.append(p)

    # 4) 语义不完整: 一个没有前置 Note On 的 Note Off (工具应给 warning 并继续)
    tb = _TrackBuilder("unmatched-demo")
    tb.add(0, note_off_body(0, 60, 64))           # 孤立松键
    tb.note_on(0, 0, 72, 80)
    tb.note_off(480, 0, 72, 64)
    p = os.path.join(dirpath, "unmatched_release.mid")
    write_midi(p, PPQ, [tb.events], fmt=1, end_ticks=[960])
    written.append(p)
    return written


def write_all(outdir: str) -> dict:
    os.makedirs(outdir, exist_ok=True)
    diag_dir = os.path.join(outdir, "diagnostics")

    type1_path = os.path.join(outdir, "fixture_practice.mid")
    with open(type1_path, "wb") as f:
        f.write(build_type1_bytes())

    type0_path = os.path.join(outdir, "fixture_type0.mid")
    with open(type0_path, "wb") as f:
        f.write(build_type0_bytes())

    plan = {
        "description": "midi_slicer 演示切片计划; channels 使用 MIDI 1-based 声道号; null=全部",
        "ppq": PPQ,
        "source": "fixture_practice.mid",
        "scenario_ticks": T,
        "segments": SEGMENTS,
    }
    plan_path = os.path.join(outdir, "segments.json")
    with open(plan_path, "w", encoding="utf-8") as f:
        json.dump(plan, f, ensure_ascii=False, indent=2)

    diag_files = build_diagnostic_files(diag_dir)
    return {
        "type1": type1_path, "type0": type0_path,
        "plan": plan_path, "diagnostics": diag_files,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="生成 midi_slicer 测试素材与切片计划")
    ap.add_argument("--outdir", default="midi_slicer/examples",
                    help="输出目录 (相对当前工作目录, 默认 midi_slicer/examples)")
    args = ap.parse_args(argv)
    paths = write_all(args.outdir)
    print("已生成素材:")
    for k, v in paths.items():
        if isinstance(v, list):
            for p in v:
                print(f"  [{k}] {p}")
        else:
            print(f"  [{k}] {v}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
