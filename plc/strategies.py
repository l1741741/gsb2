"""两种补音策略与逐缺口分析。

两种导出共用同一份合并后的缺口表，输出长度与原始 WAV 完全一致：

- 静音补齐（silence）：缺口内全部置 0，过渡区做线性淡入淡出；
- 连续性补齐（continuity）：只使用缺口两侧仍然有效的样本，
  * 短缺口：左右有效样本间线性插值；
  * 较长连丢：向两侧线性衰减到静音（梯形包络，中段为 0）；
  * 首/尾缺口只有单侧素材时，从静音斜坡接入，绝不引用文件外
    或其它缺口里的样本。

过渡区允许叠到相邻的有效采样上；两个缺口共享的有效段按
``r // 2`` / ``r - r // 2`` 划分，保证不同缺口的改动区间互不重叠，
区间之外的有效采样逐个原样保留。
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .losses import Gap, LossItem

STRATEGY_ALL_SILENT = "all_silent"
"""整段文件都在缺口内，无任何可用邻域样本。"""
STRATEGY_HEAD_RAMP = "head_ramp"
"""从首样本开始丢包，仅有右侧素材，由静音斜坡接入。"""
STRATEGY_TAIL_RAMP = "tail_ramp"
"""缺口直达文件末尾，仅有左侧素材，斜坡衰减到静音。"""
STRATEGY_SHORT_INTERP = "short_linear_interpolation"
"""短缺口：左右有效样本线性插值。"""
STRATEGY_LONG_DECAY = "long_decay_to_silence"
"""较长连丢：双侧衰减，中段静音。"""


def ms_to_samples(frame_rate: int, milliseconds: float) -> int:
    """毫秒按当前采样率换算为整数样本数（四舍五入，非负）。"""
    if milliseconds < 0:
        raise ValueError("时长不能为负")
    return int(round(frame_rate * milliseconds / 1000.0))


def quantize(value: float) -> int:
    """浮点样本四舍五入并夹到有符号 16 位范围。"""
    rounded = int(value + 0.5) if value >= 0 else int(value - 0.5)
    if rounded > 32767:
        return 32767
    if rounded < -32768:
        return -32768
    return rounded


@dataclass
class EdgeMetrics:
    """缺口边缘的跳变量统计（整数样本域，单位为 16 位 LSB）。"""

    edge_delta_left: int | None
    """缺口左边界两侧样本差；首样本缺口为 None。"""
    edge_delta_right: int | None
    """缺口右边界两侧样本差；尾样本缺口为 None。"""
    window_max_left: int | None
    """左侧过渡窗（含边界）内的最大相邻跳变；过渡长度为 0 时为 None。"""
    window_max_right: int | None
    """右侧过渡窗（含边界）内的最大相邻跳变；过渡长度为 0 时为 None。"""


@dataclass
class GapResult:
    """单个合并缺口的完整报告数据。"""

    index: int
    source_items: tuple[int, ...]
    input_ranges: list[tuple[int, int]]
    merged_start: int
    merged_end: int
    strategy: str
    transition_left: int
    transition_right: int
    modified_start: int
    modified_end: int
    left_neighbor: int | None
    right_neighbor: int | None
    silence_metrics: EdgeMetrics
    continuity_metrics: EdgeMetrics
    reference_metrics: EdgeMetrics


@dataclass
class ConcealResult:
    """一次补齐运行的全部产物。"""

    frame_rate: int
    n_samples: int
    transition_ms: float
    short_gap_ms: float
    decay_ms: float
    transition_samples_requested: int
    short_gap_samples: int
    decay_samples: int
    silence_samples: list[int]
    continuity_samples: list[int]
    gaps: list[GapResult] = field(default_factory=list)

    @property
    def modified_ranges(self) -> list[tuple[int, int]]:
        """所有缺口实际改动区间（半开），彼此不重叠。"""
        return [(g.modified_start, g.modified_end) for g in self.gaps]


def conceal(
    source: list[int],
    frame_rate: int,
    gaps: list[Gap],
    items: list[LossItem] | None = None,
    transition_ms: float = 1.0,
    short_gap_ms: float = 10.0,
    decay_ms: float = 40.0,
) -> ConcealResult:
    """对同一份缺口表执行两种补齐策略。

    参数
    ----
    source:
        原始 16 位整数样本。
    gaps:
        :func:`plc.losses.merge_gaps` 的输出。
    items:
        解析后的原始丢包项，用于在报告里给出合并前范围。
    transition_ms:
        缺口每侧过渡长度（毫秒），会叠到相邻有效采样上。
    short_gap_ms:
        短缺口上限；不超过该时长的缺口走线性插值。
    decay_ms:
        长缺口单侧衰减斜坡的目标长度（毫秒），实际不超过缺口一半。
    """
    n = len(source)
    t_req = ms_to_samples(frame_rate, transition_ms)
    short_limit = ms_to_samples(frame_rate, short_gap_ms)
    decay_target = ms_to_samples(frame_rate, decay_ms)

    windows = _allocate_windows(gaps, n, t_req)

    work_silence = [float(x) for x in source]
    work_cont = [float(x) for x in source]
    results: list[GapResult] = []

    for gap_index, (gap, (t_left, t_right)) in enumerate(zip(gaps, windows)):
        start, end, d = gap.start, gap.end, gap.length
        interior, strategy = _reconstruct(
            source, start, end, short_limit, decay_target
        )

        # 缺口内部：静音版置 0，连续性版写入重建波形
        work_silence[start:end] = [0.0] * d
        work_cont[start:end] = interior

        left_neighbor = source[start - 1] if start > 0 else None
        right_neighbor = source[end] if end < n else None

        _apply_left_window(work_silence, source, start, t_left, 0.0)
        _apply_right_window(work_silence, source, end, t_right, 0.0)
        _apply_left_window(work_cont, source, start, t_left, interior[0])
        _apply_right_window(work_cont, source, end, t_right, interior[-1])

        modified_start = start - t_left
        modified_end = end + t_right

        input_ranges = []
        if items is not None:
            input_ranges = [
                (items[i].start, items[i].end) for i in gap.source_items
            ]

        results.append(
            GapResult(
                index=gap_index,
                source_items=gap.source_items,
                input_ranges=input_ranges,
                merged_start=start,
                merged_end=end,
                strategy=strategy,
                transition_left=t_left,
                transition_right=t_right,
                modified_start=modified_start,
                modified_end=modified_end,
                left_neighbor=left_neighbor,
                right_neighbor=right_neighbor,
                silence_metrics=EdgeMetrics(None, None, None, None),
                continuity_metrics=EdgeMetrics(None, None, None, None),
                reference_metrics=EdgeMetrics(None, None, None, None),
            )
        )

    silence_out = [quantize(x) for x in work_silence]
    cont_out = [quantize(x) for x in work_cont]

    for gap_index, (gap, (t_left, t_right)) in enumerate(zip(gaps, windows)):
        results[gap_index].silence_metrics = _edge_metrics(
            silence_out, gap.start, gap.end, t_left, t_right
        )
        results[gap_index].continuity_metrics = _edge_metrics(
            cont_out, gap.start, gap.end, t_left, t_right
        )
        results[gap_index].reference_metrics = _edge_metrics(
            source, gap.start, gap.end, t_left, t_right
        )

    return ConcealResult(
        frame_rate=frame_rate,
        n_samples=n,
        transition_ms=transition_ms,
        short_gap_ms=short_gap_ms,
        decay_ms=decay_ms,
        transition_samples_requested=t_req,
        short_gap_samples=short_limit,
        decay_samples=decay_target,
        silence_samples=silence_out,
        continuity_samples=cont_out,
        gaps=results,
    )


def _allocate_windows(
    gaps: list[Gap], n_samples: int, transition: int
) -> list[tuple[int, int]]:
    """为每个缺口分配左右过渡长度。

    相邻缺口之间的有效段是共享资源：两段过渡之和超过段长时，
    左缺口取 ``r // 2``、右缺口取其余部分，保证改动区间不重叠。
    """
    alloc: list[tuple[int, int]] = []
    for index, gap in enumerate(gaps):
        prev_end = gaps[index - 1].end if index > 0 else 0
        next_start = gaps[index + 1].start if index + 1 < len(gaps) else n_samples
        left_run = gap.start - prev_end
        right_run = next_start - gap.end
        alloc.append((min(transition, left_run), min(transition, right_run)))

    for index in range(len(gaps) - 1):
        shared_run = gaps[index + 1].start - gaps[index].end
        left_t, _ = alloc[index]
        _, right_t = alloc[index + 1]
        if left_t + right_t > shared_run:
            give_left = shared_run // 2
            give_right = shared_run - give_left
            alloc[index] = (alloc[index][0], give_left)
            alloc[index + 1] = (give_right, alloc[index + 1][1])
    return alloc


def _reconstruct(
    source: list[int],
    start: int,
    end: int,
    short_limit: int,
    decay_target: int,
) -> tuple[list[float], str]:
    """只用缺口外的有效样本重建缺口内部波形。"""
    n = len(source)
    d = end - start
    left = float(source[start - 1]) if start > 0 else None
    right = float(source[end]) if end < n else None

    if left is None and right is None:
        return [0.0] * d, STRATEGY_ALL_SILENT

    if left is None:
        # 首样本即丢包：没有声明之外的历史。首样本必须为 0，
        # 之后线性斜坡，到缺口最后一个样本接上右侧首个有效样本。
        interior = [right * i / d for i in range(d)]
        return interior, STRATEGY_HEAD_RAMP

    if right is None:
        # 直达文件末尾：从左侧最后一个有效样本线性衰减，末样本为 0。
        interior = [left * (d - 1 - i) / d for i in range(d)]
        return interior, STRATEGY_TAIL_RAMP

    # 注意：单侧素材的判定先于短缺口判定——首尾缺口即使很短，
    # 也不能假设文件外存在另一侧样本而走双侧插值。
    if d <= short_limit:
        interior = [
            left + (right - left) * (i + 1) / (d + 1) for i in range(d)
        ]
        return interior, STRATEGY_SHORT_INTERP

    # 较长连丢：梯形包络，两端斜坡、中段静音。
    # 斜坡只取缺口长度的严格一半以下，保证中间至少留一个静音样本，
    # 避免 d 为奇数时两个斜坡在中点相接、永远衰减不到静音。
    ramp = max(1, min(decay_target, (d - 1) // 2))
    interior = [0.0] * d
    for i in range(ramp):
        # 左斜坡：首点等于左侧有效样本，逐点衰减到 0
        interior[i] = left * (ramp - i) / ramp
        # 右斜坡（左斜坡的镜像）：末点等于右侧有效样本
        interior[d - 1 - i] = right * (ramp - i) / ramp
    return interior, STRATEGY_LONG_DECAY


def _apply_left_window(
    out: list[float],
    source: list[int],
    start: int,
    t_left: int,
    gap_first: float,
) -> None:
    """左过渡窗：有效样本线性淡入缺口首值。"""
    for j in range(t_left):
        index = start - t_left + j
        alpha = (j + 1) / t_left
        out[index] = (1.0 - alpha) * source[index] + alpha * gap_first


def _apply_right_window(
    out: list[float],
    source: list[int],
    end: int,
    t_right: int,
    gap_last: float,
) -> None:
    """右过渡窗：缺口末值线性淡出回有效样本。"""
    for j in range(t_right):
        index = end + j
        alpha = (j + 1) / t_right
        out[index] = (1.0 - alpha) * gap_last + alpha * source[index]


def _edge_metrics(
    samples: list[int], start: int, end: int, t_left: int, t_right: int
) -> EdgeMetrics:
    """计算边缘两侧最大跳变，用于判断间断处是否冒出很响的短声。"""
    n = len(samples)

    edge_left = abs(samples[start] - samples[start - 1]) if start > 0 else None
    edge_right = abs(samples[end] - samples[end - 1]) if end < n else None

    window_left = None
    if t_left > 0:
        window_left = max(
            abs(samples[k + 1] - samples[k])
            for k in range(start - t_left, start)
        )

    window_right = None
    if t_right > 0:
        window_right = max(
            abs(samples[k + 1] - samples[k])
            for k in range(end - 1, end + t_right - 1)
        )

    return EdgeMetrics(
        edge_delta_left=edge_left,
        edge_delta_right=edge_right,
        window_max_left=window_left,
        window_max_right=window_right,
    )


def max_step(samples: list[int]) -> int:
    """整段信号的最大相邻样本跳变（响度突变/脉冲的总量指标）。"""
    if len(samples) < 2:
        return 0
    return max(abs(b - a) for a, b in zip(samples, samples[1:]))


def verify_preservation(
    source: list[int],
    output: list[int],
    modified_ranges: list[tuple[int, int]],
) -> dict[str, object]:
    """核对未声明改动的采样是否逐个保持原样。

    返回改动样本数与首个不一致位置（若有）。
    """
    changed = [
        i
        for i, (a, b) in enumerate(zip(source, output))
        if a != b and not any(lo <= i < hi for lo, hi in modified_ranges)
    ]
    return {
        "length_equal": len(source) == len(output),
        "unexpected_changes": len(changed),
        "first_unexpected": changed[0] if changed else None,
    }
