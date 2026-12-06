"""对照试听切片与样本级对照。

切片直接从整段输出的同一位置取样本（下标完全对应，不重采样、
不重新补齐），因此首段/尾段缺样、两侧素材极少时也有明确结果。
"""

from __future__ import annotations

from dataclasses import dataclass

from .strategies import max_step


@dataclass(frozen=True)
class Segment:
    """一次对照试听切片。"""

    start: int
    """切片在整段输出中的起始下标（经夹取后的实际值）。"""
    end: int
    """切片在整段输出中的结束下标（不含）。"""
    original: list[int]
    silence: list[int]
    continuity: list[int]
    warnings: tuple[str, ...]

    @property
    def length(self) -> int:
        return self.end - self.start

    def __len__(self) -> int:
        return self.length


def extract_segment(
    source: list[int],
    silence: list[int],
    continuity: list[int],
    start: int,
    end: int,
) -> Segment:
    """从三份等长信号的同一区间取对照切片。

    请求区间超出文件范围时夹到 ``[0, n]`` 并给出诊断信息；
    夹取后为空也返回空切片结果，绝不把缺口外未声明的采样补进来。
    """
    n = len(source)
    if not (len(silence) == n and len(continuity) == n):
        raise ValueError("三份信号长度必须一致")
    if start > end:
        raise ValueError(f"区间起点 {start} 大于终点 {end}")

    warnings: list[str] = []
    if start < 0:
        warnings.append(f"起点 {start} 小于 0，已夹取到 0")
        start = 0
    if end > n:
        warnings.append(f"终点 {end} 超出文件长度 {n}，已夹取到 {n}")
        end = n

    return Segment(
        start=start,
        end=end,
        original=source[start:end],
        silence=silence[start:end],
        continuity=continuity[start:end],
        warnings=tuple(warnings),
    )


def segment_stats(segment: Segment) -> dict:
    """切片级统计：长度、最大跳变与脉冲式单点幅值。"""
    return {
        "start": segment.start,
        "end": segment.end,
        "length": segment.length,
        "max_abs": {
            "original": _max_abs(segment.original),
            "silence": _max_abs(segment.silence),
            "continuity": _max_abs(segment.continuity),
        },
        "max_step": {
            "original": max_step(segment.original),
            "silence": max_step(segment.silence),
            "continuity": max_step(segment.continuity),
        },
    }


def render_sample_table(segment: Segment, gap_ranges: list[tuple[int, int]]) -> str:
    """逐样本对照表，标记每个位置是否处于缺口内。

    用于比较过渡处与远离缺口位置的实际采样值。
    """
    lines = [
        f"切片区间 [{segment.start}, {segment.end})，共 {segment.length} 样本",
        "位置      全局下标  状态   原始        静音补齐    连续补齐",
    ]
    for offset in range(segment.length):
        global_index = segment.start + offset
        in_gap = any(lo <= global_index < hi for lo, hi in gap_ranges)
        mark = "缺口" if in_gap else "有效"
        lines.append(
            f"{offset:<8d} {global_index:<9d} {mark:<5s} "
            f"{segment.original[offset]:<11d} "
            f"{segment.silence[offset]:<11d} "
            f"{segment.continuity[offset]:<11d}"
        )
    lines.append("")
    stats = segment_stats(segment)
    lines.append(
        "最大跳变(LSB) 原始={original} 静音={silence} 连续={continuity}".format(
            **stats["max_step"]
        )
    )
    lines.append(
        "最大幅值(LSB) 原始={original} 静音={silence} 连续={continuity}".format(
            **stats["max_abs"]
        )
    )
    if segment.warnings:
        lines.append("区间夹取提示: " + "; ".join(segment.warnings))
    return "\n".join(lines)


def _max_abs(samples: list[int]) -> int:
    return max((abs(x) for x in samples), default=0)
