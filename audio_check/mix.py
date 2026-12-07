"""按交接表把分轨放置到母带时间轴上，生成重混音与逐采样差值。

关键约定：

* 全程 ``float64`` 累加，**不做整数限幅**。重混与差值均以 32 bit float WAV
  落盘，超过 1.0 的越界重混和极小的残差都按真实浮点结果保留。
* 每轨每声道的实际贡献单独留存（``array('f')``），供诊断阶段与残差做相关性
  分析；放置区间外为 0。
* 分轨落在母带时间轴之外的头尾样本计入 ``dropped``，含丢弃采样数与峰值，
  用来发现“少了片尾/片头”这类问题。
"""

from __future__ import annotations

import array
from dataclasses import dataclass, field

from .errors import CheckerError
from .manifest import StemSpec
from .wavio import WaveData, read_wav


@dataclass(frozen=True)
class DroppedPart:
    """分轨落在母带区间外的一段。"""

    stem: str
    where: str  # "head" | "tail"
    samples: int
    source_peak: float
    """丢弃段在源分轨里的峰值（增益前）。"""
    output_peak: float
    """若不丢弃本会送到母带的峰值（增益/反相后）。"""


@dataclass
class StemContribution:
    """一条分轨在校验区间内的实际贡献与放置信息。"""

    spec: StemSpec
    n_frames: int
    channels: list[array.array]
    """长度等于母带帧数的 per-channel 贡献（array('f')），区间外为 0。"""
    dropped: list[DroppedPart] = field(default_factory=list)


@dataclass
class RemixResult:
    sample_rate: int
    n_frames: int
    mix: list[list[float]]
    """float64 重混音，双声道。"""
    diff: list[list[float]]
    """逐采样差值 mix - master，双声道，float64。"""
    master: list[list[float]]
    contributions: list[StemContribution]
    dropped: list[DroppedPart]


def _peak(values: list[float]) -> float:
    p = 0.0
    for v in values:
        a = abs(v)
        if a > p:
            p = a
    return p


def _place_one(spec: StemSpec, wav: WaveData, n_frames: int,
               mix: list[list[float]]) -> StemContribution:
    """把一条分轨按增益/偏移/反相放置进 mix，并留存贡献与越界信息。"""
    src_n = wav.n_frames
    # 源采样 i 落到母带位置 i + offset；先求母带区间内的交集。
    first = max(0, spec.offset)
    last = min(n_frames, src_n + spec.offset)  # 排他上界

    contrib_channels = [
        array.array("f", [0.0]) * n_frames for _ in range(2)
    ]
    dropped: list[DroppedPart] = []

    # 源分轨声道 -> 目标声道。单声道源同时送左右；双声道源各自独立。
    routing = (
        ((0, 0), (0, 1))
        if wav.n_channels == 1
        else ((0, 0), (1, 1))
    )
    gains = (
        (-spec.gain_l if spec.invert_l else spec.gain_l),
        (-spec.gain_r if spec.invert_r else spec.gain_r),
    )

    for src_ch, out_ch in routing:
        gain = gains[out_ch]
        src = wav.channels[src_ch]
        bucket = contrib_channels[out_ch]
        target = mix[out_ch]
        if first < last:
            src_lo = first - spec.offset
            src_hi = last - spec.offset
            for n, idx in enumerate(range(first, last)):
                v = src[src_lo + n] * gain
                bucket[idx] = v
                target[idx] += v

    # 越界部分按分轨统计一次（单声道源会同时送左右，峰值取两路最大口径）。
    head_n = max(0, -spec.offset)  # 源 [0, head_n) 落在母带起点之前
    tail_lo = max(0, n_frames - spec.offset)
    tail_n = max(0, src_n - tail_lo)
    if head_n:
        src_peak = max(_peak(wav.channels[c][:head_n])
                       for c in range(wav.n_channels))
        out_peak = src_peak * max(abs(g) for g in gains)
        dropped.append(DroppedPart(
            spec.name, "head", head_n, src_peak, out_peak
        ))
    if tail_n:
        src_peak = max(_peak(wav.channels[c][tail_lo:])
                       for c in range(wav.n_channels))
        out_peak = src_peak * max(abs(g) for g in gains)
        dropped.append(DroppedPart(
            spec.name, "tail", tail_n, src_peak, out_peak
        ))

    return StemContribution(spec, n_frames, contrib_channels, dropped)


def build_remix(master_path: str, specs: list[StemSpec]) -> RemixResult:
    """读母带与全部部分轨，完成放置、重混与逐采样差值。"""
    master_wav = read_wav(master_path)
    if master_wav.n_channels != 2:
        raise CheckerError(
            f"母带 {master_path} 必须是立体声，实际 {master_wav.n_channels} 声道"
        )
    n_frames = master_wav.n_frames
    sr = master_wav.sample_rate

    mix = [[0.0] * n_frames for _ in range(2)]
    contributions: list[StemContribution] = []
    dropped: list[DroppedPart] = []

    for spec in specs:
        wav = read_wav(spec.path)
        if wav.sample_rate != sr:
            raise CheckerError(
                f"分轨 {spec.name} ({spec.path}) 采样率 {wav.sample_rate} "
                f"与母带 {sr} 不一致；本工具只处理同采样率 PCM"
            )
        if wav.n_channels not in (1, 2):
            raise CheckerError(
                f"分轨 {spec.name} 必须是单/双声道，实际 {wav.n_channels} 声道"
            )
        placed = _place_one(spec, wav, n_frames, mix)
        contributions.append(placed)
        dropped.extend(placed.dropped)

    master = master_wav.channels
    diff = [
        [mix[ch][i] - master[ch][i] for i in range(n_frames)]
        for ch in range(2)
    ]
    return RemixResult(
        sample_rate=sr,
        n_frames=n_frames,
        mix=mix,
        diff=diff,
        master=master,
        contributions=contributions,
        dropped=dropped,
    )
