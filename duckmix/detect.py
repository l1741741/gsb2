"""对白活动检测：分块 RMS 电平 + 双阈值迟滞 + 进入确认 + 短停顿保持。

时间网格为 ``block_ms``（默认 10ms）。状态机在网格刻度上运行，
输出的触发区间再映射回输出文件的样本坐标，供增益规划与报告使用。

语义（对应需求 2）:
- 未压低状态下，任一声道的块 RMS 持续 ``enter_confirm`` 秒达到进入阈值，
  才进入压低状态（避免瞬态误触发）。
- 压低状态下，电平跌到退出阈值以下才开始 ``hold_sec`` 的短停顿倒计时；
  倒计时期间电平一旦回到退出阈值以上（即进入两个阈值之间的迟滞带），
  倒计时取消，底声保持压低。
- 倒计时走完才真正解除压低目标；此后若再次说话，需要重新通过进入确认。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import List, Sequence, Tuple

from .wavio import WavData


@dataclass
class GateResult:
    """检测结果。

    gate_intervals: 已合并的压低目标区间，单位为**输出样本**半开区间 [start, end)。
    levels: 每个时间网格刻度上的最大声道 RMS（线性幅度）。
    dt: 网格刻度对应的秒数（= block_samples / sr）。
    block_samples: 每个网格块的样本数。
    speech_onsets: 每个触发区间对应的「进入阈值连续达标段」起点（样本坐标）。
    """

    gate_intervals: List[Tuple[int, int]]
    levels: List[float]
    dt: float
    block_samples: int
    speech_onsets: List[int]


def db_to_linear(db: float) -> float:
    return 10.0 ** (db / 20.0)


def analyze_dialogue(
    dialogue: WavData,
    out_frames: int,
    offset_samples: int,
    sr: int,
    *,
    block_ms: float = 10.0,
    enter_db: float = -24.0,
    exit_db: float = -36.0,
    enter_confirm_sec: float = 0.10,
    hold_sec: float = 0.35,
) -> GateResult:
    """把对白按偏移放到输出时间轴上做电平检测并跑状态机。

    映射约定：对白第 ``j`` 个样本对应输出第 ``j + offset_samples`` 个样本。
    负偏移会裁掉对白头部，正偏移在头部补静音；越界部分视为静音。
    """
    if enter_db <= exit_db:
        raise ValueError(
            f"进入阈值必须比退出阈值更严格（电平更高）: enter_db={enter_db}, exit_db={exit_db}"
        )

    block = max(1, int(round(sr * block_ms / 1000.0)))
    dt = block / sr
    n_ticks = (out_frames + block - 1) // block

    enter_lin = db_to_linear(enter_db)
    exit_lin = db_to_linear(exit_db)

    dlg_ch = dialogue.channels
    dlg_frames = dialogue.frames
    n_dch = len(dlg_ch)

    levels: List[float] = []
    for k in range(n_ticks):
        i0 = k * block
        i1 = min(out_frames, i0 + block)
        energy = [0.0] * n_dch
        count = 0
        for i in range(i0, i1):
            j = i - offset_samples
            if 0 <= j < dlg_frames:
                count += 1
                for c in range(n_dch):
                    v = dlg_ch[c][j]
                    energy[c] += v * v
        if count == 0:
            levels.append(0.0)
            continue
        best = 0.0
        for c in range(n_dch):
            rms = (energy[c] / count) ** 0.5
            if rms > best:
                best = rms
        levels.append(best)

    intervals_tick, onsets_tick = _fsm(
        levels,
        dt=dt,
        enter_lin=enter_lin,
        exit_lin=exit_lin,
        confirm_ticks=max(1, int(round(enter_confirm_sec / dt))),
        hold_ticks=max(1, int(round(hold_sec / dt))),
    )

    gate_intervals: List[Tuple[int, int]] = []
    onsets: List[int] = []
    for (a_tick, b_tick), onset_tick in zip(intervals_tick, onsets_tick):
        a_sample = min(a_tick * block, out_frames)
        b_sample = min(b_tick * block, out_frames)
        if b_sample > a_sample:
            gate_intervals.append((a_sample, b_sample))
            onsets.append(min(onset_tick * block, out_frames))

    return GateResult(
        gate_intervals=gate_intervals,
        levels=levels,
        dt=dt,
        block_samples=block,
        speech_onsets=onsets,
    )


def _fsm(
    levels: Sequence[float],
    *,
    dt: float,
    enter_lin: float,
    exit_lin: float,
    confirm_ticks: int,
    hold_ticks: int,
) -> Tuple[List[Tuple[int, int]], List[int]]:
    """迟滞状态机，返回 (gate 区间的刻度坐标列表, 每个区间的达标段起点刻度)。"""
    active = False
    enter_run = 0          # 未激活时连续达到进入阈值的刻度数
    below_run = 0          # 激活后连续低于退出阈值的刻度数
    start_tick = 0         # gate 激活刻度
    onset_tick = 0         # 本次达标段的起点刻度
    intervals: List[Tuple[int, int]] = []
    onsets: List[int] = []

    for k, level in enumerate(levels):
        if not active:
            if level >= enter_lin:
                if enter_run == 0:
                    onset_tick = k
                enter_run += 1
                if enter_run >= confirm_ticks:
                    active = True
                    start_tick = k  # 确认完成的这一刻起压低目标生效
                    onsets.append(onset_tick)
            else:
                enter_run = 0
        else:
            if level < exit_lin:
                below_run += 1
                if below_run >= hold_ticks:
                    intervals.append((start_tick, k))
                    active = False
                    enter_run = 0
                    below_run = 0
            else:
                # 回到退出阈值以上（含迟滞带与进入带）：取消停顿倒计时
                below_run = 0

    if active:
        intervals.append((start_tick, len(levels)))

    return intervals, onsets
