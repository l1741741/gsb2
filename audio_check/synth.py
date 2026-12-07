"""合成测试夹具。

生成 48 kHz / 8 s 的一组分轨与四个母带版本：

* ``exact``  ：按交接表重混可与母带准确抵消（24bit PCM 量化误差量级）。
* ``offset`` ：母带里音乐轨整体固定错位 240 采样 (5 ms)。
* ``invert`` ：母带里音乐轨左右声道极性取反。
* ``gap``    ：母带里音乐轨中段缺 0.4 s（分轨保留该段）。

信号全部由确定性 LCG + 正弦合成，无外部依赖；分轨写 16/24bit PCM，
母带写 24bit PCM，符合真实交付形态。
"""

from __future__ import annotations

import csv
import math
import os

from .wavio import write_pcm_wav

SR = 48000
DURATION = 8.0
N = round(SR * DURATION)
OFFSET_SAMPLES = 240          # 5 ms 固定错位
GAP_START = round(SR * 4.2)   # 缺段起点
GAP_LEN = round(SR * 0.4)     # 0.4 s 缺段


class _Lcg:
    """确定性 LCG（Numerical Recipes 参数），避免跨平台 random 差异。"""

    def __init__(self, seed: int) -> None:
        self.state = seed & 0xFFFFFFFF

    def uniform(self) -> float:
        self.state = (1664525 * self.state + 1013904223) & 0xFFFFFFFF
        return self.state / 4294967296.0

    def sample(self) -> float:
        return self.uniform() * 2.0 - 1.0


def _tone(n: int, freqs: list[tuple[float, float]],
          seed: int) -> list[float]:
    """固定频率谐波叠加 + 低幅白噪。

    刻意不用扫频：缓慢滑频会让互相关在非真滞后处出现滑移假峰，
    干扰错位诊断；固定频率加周期瞬态才能给出唯一、尖锐的滞后峰。
    """
    rng = _Lcg(seed)
    out = [0.0] * n
    for i in range(n):
        t = i / SR
        v = 0.0
        for f, amp in freqs:
            v += amp * math.sin(2.0 * math.pi * f * t)
        out[i] = v + 0.01 * rng.sample()
    return out


def _pulse_train(n: int, period: int, width: int, amp: float,
                 start: int = 0) -> list[float]:
    """周期性升余弦瞬态脉冲串：给滞后搜索提供尖锐、唯一的时间标记。"""
    out = [0.0] * n
    at = start
    while at < n:
        for k in range(width):
            if 0 <= at + k < n:
                out[at + k] += amp * 0.5 * (1.0 - math.cos(
                    2.0 * math.pi * k / width
                ))
        at += period
    return out


def make_stems(n: int = N) -> dict[str, list[list[float]]]:
    """返回三条分轨：两条立体声、一条单声道。

    瞬态脉冲只放在 music 上——它正是 offset/invert/gap 三个变体里被动手脚
    的轨，脉冲串为滞后搜索提供唯一、尖锐的时间标记；fx 与 voice 保持稳态，
    避免持续纯音在任意滞后上都产生高归一化相关的假峰。
    """
    width = round(SR * 0.002)   # 2 ms 窄脉冲，保证 ±5 ms 错位完全不重叠
    period = round(SR * 0.25)   # 每 0.25 s 一个，0.4 s 分段至少含一个整脉冲

    # 瞬态脉冲是主能量（模拟节奏/对白轨），低幅稳态音只做床底。
    # 只有瞬态主导且足够窄时，错位产生的双脉冲误差才会在真滞后处给出
    # 唯一尖峰。
    music_l = _tone(n, [(220.0, 0.015), (330.0, 0.008)], seed=101)
    music_r = _tone(n, [(223.0, 0.013), (328.0, 0.007)], seed=202)
    pulse_l = _pulse_train(n, period, width, 0.70)
    pulse_r = _pulse_train(n, period, width, 0.63, start=width // 2)
    for i in range(n):
        music_l[i] += pulse_l[i]
        music_r[i] += pulse_r[i]

    fx_l = _tone(n, [(880.0, 0.12), (1320.0, 0.06)], seed=303)
    fx_r = _tone(n, [(990.0, 0.11), (1480.0, 0.05)], seed=404)

    vo = _tone(n, [(140.0, 0.18), (210.0, 0.09)], seed=505)
    return {"music": [music_l, music_r],
            "fx": [fx_l, fx_r],
            "voice": [vo]}


# (stem, gain_l, gain_r, offset, invert_l, invert_r)
EXACT_TABLE = [
    ("music", 1.0, 0.9, 0, 0, 0),
    ("fx", 0.7, 0.7, round(SR * 0.5), 0, 0),
    # 负偏移制造头部丢弃；长 0.3 s 制造尾部丢弃；同时验证 dB 增益解析。
    ("voice", "dB:-6.0206", "dB:-6.0206", -round(SR * 0.1), 0, 0),
]
VOICE_TAIL = round(SR * 0.3)


def _shift_place(sig: list[float], offset: int, n: int) -> list[float]:
    out = [0.0] * n
    for i, v in enumerate(sig):
        j = i + offset
        if 0 <= j < n:
            out[j] = v
    return out


def build_master(stems: dict[str, list[list[float]]], variant: str,
                 n: int = N) -> list[list[float]]:
    """按变体构造母带（float，写盘时再量化 PCM）。"""
    master = [[0.0] * n for _ in range(2)]

    def add(stem_vals: list[list[float]], ch: int, gain: float,
            offset: int, invert: bool, variant_hook=None) -> None:
        src = stem_vals[ch if len(stem_vals) == 2 else 0]
        sign = -1.0 if invert else 1.0
        for i, v in enumerate(src):
            if variant_hook is not None:
                v = variant_hook(i, v)
            j = i + offset
            if 0 <= j < n:
                master[ch][j] += sign * gain * v

    music = stems["music"]
    fx = stems["fx"]
    voice = stems["voice"]
    if variant == "offset":
        # 母带里 music 晚到 5ms：残差表现为固定错位。
        for ch, gain in ((0, 1.0), (1, 0.9)):
            add(music, ch, gain, OFFSET_SAMPLES, False)
    elif variant == "invert":
        for ch, gain in ((0, 1.0), (1, 0.9)):
            add(music, ch, gain, 0, True)
    elif variant == "gap":
        def hook(i: int, v: float) -> float:
            return 0.0 if GAP_START <= i < GAP_START + GAP_LEN else v

        for ch, gain in ((0, 1.0), (1, 0.9)):
            add(music, ch, gain, 0, False, variant_hook=hook)
    else:
        if variant != "exact":
            raise ValueError(f"未知夹具变体: {variant}")
        for ch, gain in ((0, 1.0), (1, 0.9)):
            add(music, ch, gain, 0, False)

    add(fx, 0, 0.7, round(SR * 0.5), False)
    add(fx, 1, 0.7, round(SR * 0.5), False)
    voice_offset = -round(SR * 0.1)
    voice_gain = 10.0 ** (-6.0206 / 20.0)
    for ch in range(2):
        add(voice, ch, voice_gain, voice_offset, False)
    return master


def _write_manifest(path: str) -> None:
    with open(path, "w", encoding="utf-8", newline="") as fh:
        writer = csv.writer(fh)
        writer.writerow(["stem", "path", "gain_l", "gain_r",
                         "offset", "invert_l", "invert_r"])
        for name, gl, gr, off, il, ir in EXACT_TABLE:
            stem_file = "stems/voice_mono.wav" if name == "voice" \
                else f"stems/{name}.wav"
            writer.writerow([name, stem_file, gl, gr, off, il, ir])


def generate_fixtures(out_dir: str) -> dict[str, str]:
    """在 ``out_dir`` 下生成全部夹具，返回变体 -> 母带路径映射。"""
    stems_dir = os.path.join(out_dir, "stems")
    os.makedirs(stems_dir, exist_ok=True)
    stems = make_stems()

    write_pcm_wav(os.path.join(stems_dir, "music.wav"), SR,
                  stems["music"], bits=16)
    write_pcm_wav(os.path.join(stems_dir, "fx.wav"), SR,
                  stems["fx"], bits=24)
    # 单声道分轨，且比母带长 0.3 s（尾部丢弃用例）。
    long_voice = stems["voice"][0] + [0.0] * VOICE_TAIL
    write_pcm_wav(os.path.join(stems_dir, "voice_mono.wav"), SR,
                  [long_voice], bits=16)

    _write_manifest(os.path.join(out_dir, "manifest.csv"))

    masters: dict[str, str] = {}
    for variant in ("exact", "offset", "invert", "gap"):
        vdir = os.path.join(out_dir, variant)
        os.makedirs(vdir, exist_ok=True)
        master = build_master(stems, variant)
        path = os.path.join(vdir, "master_24bit.wav")
        write_pcm_wav(path, SR, master, bits=24)
        masters[variant] = path
    return masters
