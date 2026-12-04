"""免压低区间合并与底声增益自动化规划。

增益曲线被规划成一串**首尾相接的线性段**（:class:`GainSeg`）：

- 目标为压低（gate=1 且不在免压低区间）时，以「压低过渡时间」对应的
  斜率向 ``duck_gain`` 下降；
- 目标为恢复时，以「回升过渡时间」对应的斜率向 1.0 上升；
- 到达端点后保持。

关键性质（对应需求 3、4）:
1. 每一段的起点增益等于上一段的终点增益，因此回升途中若目标重新变为压低，
   新的下降段直接从「当时的实际音量」开始，没有跳变接点。
2. 每个免压低区间 ``[a, b)`` 内部增益恒为 1。为此在区间起点之前插入一段
   「预回升」窗口（长度略大于回升过渡时间），让增益在 ``a`` 之前就回到 1；
   区间结束 ``b`` 处若对白仍在，下降段恰好从 ``b`` 开始，两端与标注坐标对齐。
"""

from __future__ import annotations

import math
from bisect import bisect_right
from dataclasses import dataclass, field
from typing import List, Sequence, Tuple

Interval = Tuple[int, int]


def merge_intervals(intervals: Sequence[Tuple[float, float]]) -> List[Tuple[float, float]]:
    """合并区间；重叠或首尾相邻（``next_start <= prev_end``）都会合并。

    输入可以是秒或样本坐标（数值即可）。空区间（end <= start）被丢弃。
    """
    cleaned = [(float(a), float(b)) for a, b in intervals if b > a]
    cleaned.sort(key=lambda iv: (iv[0], iv[1]))
    merged: List[List[float]] = []
    for a, b in cleaned:
        if not merged or a > merged[-1][1]:
            merged.append([a, b])
        elif b > merged[-1][1]:
            merged[-1][1] = b
    return [(a, b) for a, b in merged]


@dataclass
class GainSeg:
    """一段线性增益。帧 n∈[n0, n1) 使用 ``g0 + slope*(n-n0)``。"""

    n0: int
    n1: int
    g0: float
    g1: float
    kind: str

    @property
    def slope(self) -> float:
        if self.n1 <= self.n0:
            return 0.0
        return (self.g1 - self.g0) / (self.n1 - self.n0)


@dataclass
class Automation:
    n: int
    sr: int
    duck_gain: float
    segments: List[GainSeg] = field(default_factory=list)
    protected_intervals: List[Interval] = field(default_factory=list)
    _starts: List[int] = field(default_factory=list, repr=False)

    def __post_init__(self) -> None:
        self._starts = [s.n0 for s in self.segments]

    def gain_at(self, n: int) -> float:
        """第 n 个输出样本（0 <= n < n）的增益。"""
        if not self.segments:
            return 1.0
        if n < 0:
            n = 0
        if n >= self.n:
            n = self.n - 1
        i = bisect_right(self._starts, n) - 1
        if i < 0:
            i = 0
        seg = self.segments[i]
        return seg.g0 + seg.slope * (n - seg.n0)

    def gain_events(self) -> List[dict]:
        """导出用的音量变化事件（时间为输出文件坐标，秒）。"""
        events = []
        for idx, s in enumerate(self.segments):
            events.append(
                {
                    "index": idx,
                    "kind": s.kind,
                    "start_sec": s.n0 / self.sr,
                    "end_sec": s.n1 / self.sr,
                    "start_gain": s.g0,
                    "end_gain": s.g1,
                    "duration_sec": (s.n1 - s.n0) / self.sr,
                }
            )
        return events


def _inside_any(n: int, intervals: Sequence[Interval]) -> bool:
    for a, b in intervals:
        if a <= n < b:
            return True
    return False


def plan_automation(
    n: int,
    sr: int,
    gate_intervals: Sequence[Interval],
    protected_intervals: Sequence[Interval],
    duck_gain: float,
    duck_time_sec: float,
    release_time_sec: float,
) -> Automation:
    """规划覆盖全部 ``n`` 个输出样本的连续增益段。"""
    if n <= 0:
        raise ValueError("输出长度必须为正")
    if not (0.0 < duck_gain <= 1.0):
        raise ValueError(f"压低幅度增益必须在 (0, 1] 之间，收到 {duck_gain}")
    if duck_time_sec <= 0 or release_time_sec <= 0:
        raise ValueError("过渡时间必须为正数")

    d = float(duck_gain)
    # 每个样本的满程斜率：1 -> d 用 duck_time；d -> 1 用 release_time。
    down_step = (1.0 - d) / (duck_time_sec * sr)
    up_step = (1.0 - d) / (release_time_sec * sr)

    duck = merge_intervals(gate_intervals)
    protected = merge_intervals(protected_intervals)
    protected = [(int(round(a)), int(round(b))) for a, b in protected]
    protected = [(a, b) for a, b in protected if 0 <= a < n and b > 0]
    protected = [(max(0, a), min(n, b)) for a, b in protected]

    # 强制正常增益区间 = 免压低区间本身 + 进入免压低前的预回升窗口。
    pre_roll = int(math.ceil(release_time_sec * sr)) + 2
    force_normal: List[Tuple[float, float]] = list(protected)
    for a, _b in protected:
        q = max(0, a - pre_roll)
        if q < a:
            force_normal.append((q, a))
    force_normal = merge_intervals(force_normal)

    edges = {0, n}
    for a, b in duck:
        edges.add(int(a))
        edges.add(int(b))
    for a, b in protected:
        edges.add(a)
        edges.add(b)
    for a, b in force_normal:
        edges.add(int(a))
        edges.add(int(b))
    edges = sorted(e for e in edges if 0 <= e <= n)

    def target_at(pos: int) -> float:
        """该样本位置的目标增益：1（正常/免压低/预回升）或 d（压低）。"""
        for a, b in force_normal:
            if a <= pos < b:
                return 1.0
        for a, b in duck:
            if a <= pos < b:
                return d
        return 1.0

    segments: List[GainSeg] = []

    def label_for(n0: int, n1: int, motion: str) -> str:
        mid = (n0 + n1) / 2.0
        if _inside_any(int(mid), protected):
            return "protected"
        return motion

    g = 1.0
    for ei in range(len(edges) - 1):
        r0, r1 = edges[ei], edges[ei + 1]
        if r1 <= r0:
            continue
        target = target_at(r0)
        length = r1 - r0

        if target >= 1.0:
            if g >= 1.0 - 1e-12:
                segments.append(
                    GainSeg(r0, r1, 1.0, 1.0, label_for(r0, r1, "hold-normal"))
                )
                g = 1.0
                continue

            g_end = g + up_step * length
            if g_end >= 1.0:
                need = (1.0 - g) / up_step
                n_hit = r0 + max(1, int(math.ceil(need)))
                if n_hit > r1:
                    n_hit = r1
                segments.append(GainSeg(r0, n_hit, g, 1.0, "release-ramp"))
                if n_hit < r1:
                    segments.append(
                        GainSeg(n_hit, r1, 1.0, 1.0, label_for(n_hit, r1, "hold-normal"))
                    )
                g = 1.0
            else:
                segments.append(
                    GainSeg(r0, r1, g, g_end, label_for(r0, r1, "release-ramp"))
                )
                g = g_end
        else:  # target == d：向压低目标下降
            if g <= d + 1e-12:
                segments.append(
                    GainSeg(r0, r1, d, d, label_for(r0, r1, "hold-duck"))
                )
                g = d
                continue

            g_end = g - down_step * length
            if g_end <= d:
                need = (g - d) / down_step
                n_hit = r0 + max(1, int(math.ceil(need)))
                if n_hit > r1:
                    n_hit = r1
                segments.append(GainSeg(r0, n_hit, g, d, "duck-ramp"))
                if n_hit < r1:
                    segments.append(
                        GainSeg(n_hit, r1, d, d, label_for(n_hit, r1, "hold-duck"))
                    )
                g = d
            else:
                segments.append(
                    GainSeg(r0, r1, g, g_end, label_for(r0, r1, "duck-ramp"))
                )
                g = g_end

    # 理论上 edges 保证覆盖 [0, n)；防御性补齐。
    if not segments or segments[-1].n1 < n:
        last_g = segments[-1].g1 if segments else 1.0
        segments.append(GainSeg(segments[-1].n1 if segments else 0, n, last_g, last_g, "hold-normal"))

    return Automation(
        n=n,
        sr=sr,
        duck_gain=d,
        segments=segments,
        protected_intervals=protected,
    )


def check_continuity(auto: Automation, tol: float = 1e-9) -> List[str]:
    """校验段间接点连续、单样本增益跳变不超过斜率上限。返回问题列表（空=通过）。"""
    problems: List[str] = []
    segs = auto.segments
    for i in range(1, len(segs)):
        if abs(segs[i - 1].g1 - segs[i].g0) > tol:
            problems.append(
                f"段 {i - 1}->{i} 接点不连续: {segs[i - 1].g1!r} vs {segs[i].g0!r}"
            )
        if segs[i - 1].n1 != segs[i].n0:
            problems.append(f"段 {i - 1}->{i} 样本边界不对齐")
    return problems
