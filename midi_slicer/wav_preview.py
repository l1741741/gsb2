"""把切片 MIDI 渲染成简单的 16-bit 单声道 WAV, 方便不装 DAW 时直接回放核对。

这是一个极简加法合成器 (非高保真钢琴音色), 但完整实现了:
  * PPQ + tempo 事件 → 秒 的时间换算 (含片段开头恢复的速度);
  * Note On/Off、力度、CC7 音量;
  * CC64 延音踏板: 松键时踏板踩下的音保持到踏板抬起, 与切片工具的边界编码一致。

用法:
    python3 -m midi_slicer.wav_preview midi_slicer/examples/output/*.mid \
        --outdir midi_slicer/examples/wav
    (不带路径时默认渲染 midi_slicer/examples/output 下全部 .mid)
"""

from __future__ import annotations

import argparse
import array
import glob
import math
import os
import wave
from collections import defaultdict, deque

from .midi import load_midi

SR = 44100
TAIL_SECONDS = 1.0
RELEASE_SECONDS = 0.45


class TempoMap:
    def __init__(self, mf):
        pts = []
        for e in mf.merged_events():
            if e.etype == "meta" and e.meta_type == 0x51 and e.tempo_us:
                pts.append((e.tick, e.tempo_us))
        self.points = pts
        self.ppq = mf.ppq

    def t2s(self, tick: int) -> float:
        secs = 0.0
        cur_tick = 0
        us = 500_000
        for t, u in self.points:
            if t >= tick:
                break
            secs += (t - cur_tick) / self.ppq * (us / 1_000_000)
            cur_tick = t
            us = u
        secs += (tick - cur_tick) / self.ppq * (us / 1_000_000)
        return secs


def render_wav(mid_path: str, wav_path: str) -> float:
    mf = load_midi(mid_path)
    tmap = TempoMap(mf)

    # --- 第一遍: 收集音符生命周期 (FIFO 找当前仍在响的同键声) -------------
    pedal_down: dict[int, bool] = defaultdict(bool)
    volume: dict[int, int] = defaultdict(lambda: 100)
    pending: dict[tuple[int, int], deque[dict]] = defaultdict(deque)
    voices: list[dict] = []

    for e in mf.merged_events():
        if e.etype != "channel":
            continue
        ch = e.channel
        if e.high_nibble == 0xB:
            if e.cc_number == 7:
                volume[ch] = e.d2
            elif e.cc_number == 64:
                was = pedal_down[ch]
                now = e.d2 >= 64
                pedal_down[ch] = now
                if was and not now:
                    # 踏板抬起: 释放所有该声道踏板保持的声
                    for v in voices:
                        if v["ch"] == ch and v["pedal_held"] and not v["released"]:
                            v["released"] = True
                            v["end_s"] = tmap.t2s(e.tick)
                            v["pedal_held"] = False
            continue
        if e.is_note_on:
            v = {
                "ch": ch, "pitch": e.pitch, "vel": e.velocity,
                "start_s": tmap.t2s(e.tick), "end_s": None,
                "pedal_held": False, "released": False,
            }
            voices.append(v)
            pending[(ch, e.pitch)].append(v)
            continue
        if e.is_note_off:
            q = pending.get((ch, e.pitch))
            v = q.popleft() if q else None
            if v is None:
                continue
            v["released"] = True
            if pedal_down[ch]:
                v["pedal_held"] = True
                # end_s 等踏板抬起时再定
            else:
                v["end_s"] = tmap.t2s(e.tick)

    max_tick = max((e.tick for e in mf.all_events()), default=0)
    total_s = tmap.t2s(max_tick) + TAIL_SECONDS + RELEASE_SECONDS
    n_samples = int(total_s * SR)
    buf = [0.0] * n_samples

    partials = [(1.0, 1.0), (2.0, 0.42), (3.0, 0.20), (4.0, 0.09), (5.0, 0.04)]

    for v in voices:
        if v["end_s"] is None:
            v["end_s"] = tmap.t2s(max_tick)
        start = v["start_s"]
        held = max(0.0, v["end_s"] - start)
        gain = (v["vel"] / 127.0) ** 1.2 * (volume[v["ch"]] / 127.0) * 0.14
        freq = 440.0 * 2 ** ((v["pitch"] - 69) / 12.0)
        i0 = int(start * SR)
        length = int((held + RELEASE_SECONDS) * SR)
        # 每个分音独立累积相位, 形成真正的周期波形
        phases = [0.0 for _ in partials]
        steps = [2.0 * math.pi * freq * mult / SR for mult, _ in partials]
        for i in range(length):
            idx = i0 + i
            if idx >= n_samples:
                break
            age = i / SR
            if age < 0.006:
                env = age / 0.006
            else:
                env = math.exp(-age * 1.05)
            if age > held:
                env *= math.exp(-(age - held) * 7.0)
            if env <= 0.0001:
                continue
            sample = 0.0
            for k, (_, amp) in enumerate(partials):
                phases[k] += steps[k]
                sample += amp * math.sin(phases[k])
            buf[idx] += sample * env * gain

    # 软限幅 + 写 16-bit PCM
    pcm = array.array("h")
    for x in buf:
        y = math.tanh(x * 1.1) / math.tanh(1.1)
        pcm.append(int(max(-1.0, min(1.0, y)) * 32767))

    os.makedirs(os.path.dirname(os.path.abspath(wav_path)), exist_ok=True)
    with wave.open(wav_path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(pcm.tobytes())
    return total_s


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="MIDI 片段 -> WAV 预览 (纯标准库合成)")
    ap.add_argument("midi", nargs="*", help="要渲染的 .mid; 缺省渲染 output 目录全部")
    ap.add_argument("--outdir", default="midi_slicer/examples/wav")
    args = ap.parse_args(argv)

    paths = args.midi or sorted(glob.glob("midi_slicer/examples/output/*.mid"))
    if not paths:
        print("没有找到可渲染的 MIDI", file=__import__("sys").stderr)
        return 2
    os.makedirs(args.outdir, exist_ok=True)
    for p in paths:
        stem = os.path.splitext(os.path.basename(p))[0]
        out = os.path.join(args.outdir, stem + ".wav")
        dur = render_wav(p, out)
        print(f"WAV: {out}  (约 {dur:.2f}s)")
    print("可用 `afplay <wav>` 或任意播放器回放核对。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
